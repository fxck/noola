import { createHash } from "node:crypto";
import {
  handleInboundEmail,
  parseInboundAddress,
  ORIGIN_HEADER,
  type InboundEmail,
  type InboundHeaders,
} from "./email.js";
import { parseAddress } from "./resend-inbound.js";
import type { IngestResult } from "./ingest.js";

// SendGrid Inbound Parse integration. Unlike Resend (metadata-only + Svix signature), SendGrid POSTs
// the FULL parsed email as multipart/form-data — body inline, attachment bytes inline — so there's no
// fetch-back and no signature: the unguessable per-tenant :handle in the URL IS the shared secret. We
// normalize the form fields (+ files) and hand off to the SAME handleInboundEmail() spine every other
// inbound path uses, so routing (per-ticket reply tokens, contact threading, idempotency by
// Message-ID) is identical.
//
// SendGrid form fields we read: envelope (JSON {to:[],from}), to/from/cc (header values), subject,
// text, html, charsets, headers (raw header blob - Message-ID + the X-Noola-Origin echo guard + forwarding
// Delivered-To/X-Original-To), attachments (count) + attachmentN files.

const INBOUND_ATTACH_MAX_BYTES = 10 * 1024 * 1024;
const INBOUND_ATTACH_MAX_FILES = 10;

export interface SendgridPart {
  filename?: string;
  contentType?: string;
  data: Buffer;
}

// SendGrid posts these fields in the sender's charset and names it in the `charsets` field, so they are read as bytes.
const CHARSET_FIELDS = new Set(["text", "html", "subject", "from", "to", "cc"]);

// A charset field is cut at 1 MB, the size that busboy allows a plain field.
const CHARSET_FIELD_MAX_BYTES = 1024 * 1024;

/**
 * Multipart limits for the inbound webhook, which is the only multipart route.
 * Attachments past the cap are skipped, so `files` only bounds a hostile form.
 */
export const MULTIPART_LIMITS = { fileSize: INBOUND_ATTACH_MAX_BYTES, files: 50, fields: 40 };

interface MultipartPart {
  type: "file" | "field";
  fieldname: string;
  filename?: string;
  mimetype?: string;
  value?: unknown;
  file?: AsyncIterable<unknown> & { truncated?: boolean };
  toBuffer?: () => Promise<Buffer>;
}

export type PartsReader = (opts: {
  isPartAFile: (field: string, contentType: string, filename: string | undefined) => boolean;
  throwFileSizeLimit: boolean;
}) => AsyncIterable<MultipartPart>;

/** Drains a SendGrid Inbound Parse form into text fields, decoded with the charsets it names, and attachment files. */
export async function readSendgridForm(parts: PartsReader): Promise<{ fields: Record<string, string>; files: SendgridPart[] }> {
  const fields: Record<string, string> = {};
  const raw = new Map<string, Buffer>();
  const files: SendgridPart[] = [];
  const isPartAFile = (field: string, contentType: string, filename: string | undefined) =>
    filename !== undefined || contentType === "application/octet-stream" || CHARSET_FIELDS.has(field);
  // A part over the size limit is cut rather than failing the whole email.
  for await (const part of parts({ isPartAFile, throwFileSizeLimit: false })) {
    if (part.type !== "file") {
      fields[part.fieldname] = String(part.value ?? "");
      continue;
    }
    const isField = part.filename === undefined && CHARSET_FIELDS.has(part.fieldname);
    if (!isField && files.length >= INBOUND_ATTACH_MAX_FILES) {
      for await (const _chunk of part.file ?? []) { /* skipped */ }
      continue;
    }
    const data = await part.toBuffer!();
    if (isField) raw.set(part.fieldname, data.subarray(0, CHARSET_FIELD_MAX_BYTES));
    else if (!part.file?.truncated) files.push({ filename: part.filename || "file", contentType: part.mimetype || "application/octet-stream", data });
  }
  const charsets = parseCharsets(fields.charsets);
  for (const [name, data] of raw) fields[name] = decodeCharset(data, charsets[name]);
  return { fields, files };
}

function parseCharsets(json: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(json ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

/** `data` decoded as `charset`, or as UTF-8 when the charset is missing or unknown. */
function decodeCharset(data: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset || "utf-8").decode(data);
  } catch {
    return new TextDecoder("utf-8").decode(data);
  }
}

export interface SendgridInboundResult {
  status: number;
  ingested: boolean;
  ticketId?: string | null;
  reason?: string;
  // diagnostics for the route's structured log — so a future drop is a one-line read, not a debug loop
  from?: string;
  recipient?: string | null;
  candidates?: string[];
  rawMime?: boolean;
}

/** Read a header value out of SendGrid's raw `headers` blob (case-insensitive), with its folded lines joined. */
function headerFromBlob(blob: string | undefined, name: string): string | undefined {
  if (!blob) return undefined;
  const m = new RegExp(`^${name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}:[ \\t]*(.*)$`, "im").exec(blob.replace(/\r?\n[ \t]+/g, " "));
  return m ? m[1].trim() : undefined;
}

/** Split a header address list ("A" <a@x>, b@y) into parsed addresses. */
function parseAddressList(v: string | undefined): { address: string; name?: string }[] {
  if (!v) return [];
  return v.split(",").map((s) => parseAddress(s)).filter((a) => a.address);
}

/**
 * Normalize a SendGrid Inbound Parse payload (already parsed into fields + files by the multipart
 * route) and ingest via the shared inbound spine.
 *
 * The tenant is NOT derived from the recipient — the caller already resolved it from the per-tenant
 * inbound :handle in the URL (the handle IS the routing key, like Intercom's connected inbox), and
 * passes it in `opts.tenantId`. So a first-time sender to a workspace's address always lands as a new
 * lead + ticket, even if that exact recipient address was never pre-registered as a route. The
 * recipient is used only to (a) carry a +ticket reply token for exact-ticket threading and (b) fill
 * the stored `to` — we prefer a candidate matching the workspace's support address, else any
 * candidate, else the support address itself.
 */
export async function ingestSendgridInbound(
  fields: Record<string, string>,
  files: SendgridPart[],
  opts: { tenantId: string; supportAddress: string | null },
): Promise<SendgridInboundResult> {
  const headers = fields.headers;
  // Echo guard: our own outbound carries X-Noola-Origin — never re-ingest it if it ever loops back.
  if (headerFromBlob(headers, ORIGIN_HEADER)) return { status: 200, ingested: false, reason: "own-outbound" };

  // Recipient candidates, best-routing first: SMTP envelope RCPT TO, then the To header, then the
  // forwarding original (Delivered-To / X-Original-To) so a forwarded support@ still resolves.
  let envTo: string[] = [];
  try {
    const env = JSON.parse(fields.envelope ?? "{}") as { to?: unknown };
    if (Array.isArray(env.to)) envTo = env.to.map((x) => String(x));
  } catch { /* no/!json envelope */ }
  const candidates = [
    ...envTo,
    ...parseAddressList(fields.to).map((a) => a.address),
    headerFromBlob(headers, "delivered-to") ?? "",
    headerFromBlob(headers, "x-original-to") ?? "",
  ].map((a) => parseAddress(a).address).filter(Boolean);

  const from = parseAddress(fields.from);

  // Raw-MIME guard: if "POST the raw, full MIME message" is ticked in Inbound Parse, SendGrid sends a
  // single `email` field of raw RFC822 instead of parsed fields — so there's no from/to/text to work
  // with. Detect it explicitly and surface an actionable reason rather than a silent empty ingest.
  const rawMime = !fields.envelope && !fields.to && !fields.from && !fields.text && !fields.html && !!fields.email;
  if (rawMime || !from.address) {
    return { status: 202, ingested: false, reason: rawMime ? "raw-mime-unsupported" : "empty-sender", from: from.address, candidates, rawMime };
  }

  // Pick the recipient to store / thread on. The tenant is already fixed by the handle, so this only
  // steers reply-token threading and the displayed `to` — never whether we ingest.
  const supportBase = opts.supportAddress ? parseInboundAddress(opts.supportAddress).base.toLowerCase() : null;
  const toAddr =
    candidates.find((c) => supportBase && parseInboundAddress(c).base.toLowerCase() === supportBase) ??
    candidates.find((c) => parseInboundAddress(c).ticketId) ??
    candidates[0] ??
    opts.supportAddress ??
    from.address; // last resort: something non-empty so parseInboundAddress downstream is safe
  const body = fields.text ?? "";
  const html = fields.html ?? null; // spine strips the quote, preferring text, HTML as fallback
  const sgHeaders: InboundHeaders = {
    from: headerFromBlob(headers, "from") ?? fields.from, to: headerFromBlob(headers, "to"),
    cc: headerFromBlob(headers, "cc"), replyTo: headerFromBlob(headers, "reply-to"),
    subject: headerFromBlob(headers, "subject") ?? fields.subject, date: headerFromBlob(headers, "date"),
    messageId: headerFromBlob(headers, "message-id"), inReplyTo: headerFromBlob(headers, "in-reply-to"),
    references: headerFromBlob(headers, "references"),
    authResults: headerFromBlob(headers, "authentication-results"), returnPath: headerFromBlob(headers, "return-path"),
    contentType: headerFromBlob(headers, "content-type"), autoSubmitted: headerFromBlob(headers, "auto-submitted"),
    autoReply: headerFromBlob(headers, "x-autoreply") ?? headerFromBlob(headers, "x-autorespond"),
    precedence: headerFromBlob(headers, "precedence"),
  };
  const cc = [...parseAddressList(fields.cc), ...parseAddressList(fields.to)]
    .map((a) => a.address)
    .filter((a) => a && a !== toAddr && a !== from.address);

  // Message-ID is the idempotency key; SendGrid includes it in the raw headers. Fall back to a stable
  // hash of the salient fields so a header-less message still dedupes deterministically.
  const midHeader = headerFromBlob(headers, "message-id")?.replace(/^<|>$/g, "");
  const messageId =
    midHeader ||
    `sg:${createHash("sha256").update(`${from.address}\n${fields.subject ?? ""}\n${body}`).digest("hex").slice(0, 32)}`;

  const attachments: NonNullable<InboundEmail["attachments"]> = files
    .filter((f) => f.data?.byteLength && f.data.byteLength <= INBOUND_ATTACH_MAX_BYTES)
    .slice(0, INBOUND_ATTACH_MAX_FILES)
    .map((f) => ({
      filename: f.filename || "file",
      contentType: f.contentType || "application/octet-stream",
      data: f.data,
    }));

  const result: IngestResult | null = await handleInboundEmail(
    {
      messageId,
      from: from.address,
      fromName: from.name,
      to: toAddr,
      subject: fields.subject ?? "",
      body,
      html,
      headers: sgHeaders,
      ...(cc.length ? { cc: [...new Set(cc)] } : {}),
      ...(attachments.length ? { attachments } : {}),
    },
    { tenantId: opts.tenantId },
  );
  return {
    status: result ? 201 : 202,
    ingested: !!result,
    ticketId: result?.ticketId ?? null,
    from: from.address,
    recipient: toAddr,
    candidates,
    ...(result ? {} : { reason: "ingest-null" }),
  };
}
