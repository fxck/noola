import { withTenant } from "@repo/db";
import type { InboundEmail } from "./email.js";
import { emitTicketUpdated } from "./ticket-events.js";

// Delivery reports (RFC 3464), read receipts (RFC 8098) and auto-replies (RFC 3834) are recognised by their standard headers.
// Each shows as a one-line event on the conversation it answers, never as a customer message.

/** `unknown` is a delivery report that says neither whether nor when the message was delivered. */
export type MailReportKind = "delivered" | "delayed" | "failed" | "unknown" | "read" | "auto_reply";

export interface AutomatedEmail {
  kind: MailReportKind;
  /** The address that the report is about: the recipient of a delivery or read report, the sender of an auto-reply. */
  recipient: string | null;
  /** The mail server or the address that sent the report. */
  reporter: string;
  /** Why a delivery failed or was delayed, or the start of an auto-reply. */
  detail: string | null;
}

const DELIVERY_REPORT = /report-type\s*=\s*"?delivery-status/i;
const READ_RECEIPT = /report-type\s*=\s*"?disposition-notification/i;
// Report parts that a provider passes on as attachments, and the headers of the message that a report is about.
const REPORT_PART = /^(message\/(delivery-status|disposition-notification|rfc822-headers)|text\/rfc822-headers)/i;
const EMAIL = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/g;
const DETAIL_MAX = 300;

/** The `Name: value` fields of a report part, with folded lines joined. The first occurrence of a name wins. */
function reportFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m && !fields.has(m[1].toLowerCase())) fields.set(m[1].toLowerCase(), m[2].trim());
  }
  return fields;
}

/** The address of a `Final-Recipient: rfc822; a@b` field. */
function fieldAddress(value: string | undefined): string | null {
  return value?.match(EMAIL)?.[0]?.toLowerCase() ?? null;
}

function domainOf(address: string): string {
  return address.split("@")[1] ?? address;
}

function clip(text: string | null | undefined): string | null {
  const t = text?.replace(/\s+/g, " ").trim();
  return t ? (t.length > DETAIL_MAX ? `${t.slice(0, DETAIL_MAX - 1)}…` : t) : null;
}

/**
 * The kind of a delivery report from its Action field, then its Status code, then its text in a few common languages.
 * A report that none of them settles is `unknown`, so a localised receipt never reads as a failure.
 */
function deliveryKind(action: string | undefined, status: string | undefined, text: string): MailReportKind {
  const a = action?.toLowerCase() ?? "";
  if (a.startsWith("failed")) return "failed";
  if (a.startsWith("delayed")) return "delayed";
  if (/^(delivered|relayed|expanded)/.test(a)) return "delivered";
  const code = status?.trim()[0];
  if (code === "5") return "failed";
  if (code === "4") return "delayed";
  if (code === "2") return "delivered";
  // A delay warning also says the message "could not be delivered" yet, so delays are checked first.
  if (/delayed|still trying|will (keep|continue) trying|will be retried|warning only|verzögert|noch nicht/i.test(text)) return "delayed";
  if (/could not be delivered|undeliverable|delivery (has )?failed|failed permanently|nicht\b[^\n]{0,80}zugestellt|unzustellbar|nedoručen|nedorucen/i.test(text)) return "failed";
  if (/(has been|was|were) (successfully )?delivered|successful mail delivery|wurden?\b[^\n]{0,80}zugestellt|úspěšn|uspesn/i.test(text)) return "delivered";
  return "unknown";
}

/**
 * The automated email that `m` is, or null for an email that a person wrote.
 * Only the standard markers decide. A MAILER-DAEMON sender or a "Delivered:" subject alone is not enough.
 */
export function classifyAutomatedEmail(m: InboundEmail): AutomatedEmail | null {
  const h = m.headers ?? {};
  const contentType = h.contentType ?? "";
  // A report part counts only in a report, so a forwarded bounce with the customer's own question stays an email.
  const reportParts = !contentType || /^multipart\/report/i.test(contentType);
  const partOf = (type: RegExp) =>
    reportParts ? (m.attachments ?? []).find((a) => type.test(a.contentType))?.data.toString("utf8").slice(0, 50_000) : undefined;
  const from = m.from.toLowerCase();

  const status = partOf(/^message\/delivery-status/i);
  if (DELIVERY_REPORT.test(contentType) || status) {
    // A provider that inlines the report part leaves its fields in the text.
    const fields = reportFields(status ?? m.body);
    const kind = deliveryKind(fields.get("action"), fields.get("status"), m.body);
    const recipient =
      fieldAddress(fields.get("final-recipient")) ?? fieldAddress(fields.get("original-recipient")) ??
      (m.body.match(EMAIL) ?? []).map((a) => a.toLowerCase()).find((a) => a !== from && a !== m.to.toLowerCase()) ?? null;
    const reporter = fields.get("reporting-mta")?.replace(/^dns;\s*/i, "") || domainOf(from);
    const reason = fields.get("diagnostic-code")?.replace(/^smtp;\s*/i, "") ?? fields.get("status");
    // An unclear report shows the start of its text, so the team can read what it says.
    const detail = kind === "delivered" ? null : clip(reason ?? (kind === "unknown" ? m.body : undefined));
    return { kind, recipient, reporter, detail };
  }

  const disposition = partOf(/^message\/disposition-notification/i);
  if (READ_RECEIPT.test(contentType) || disposition) {
    const fields = reportFields(disposition ?? m.body);
    return { kind: "read", recipient: fieldAddress(fields.get("final-recipient")) ?? from, reporter: from, detail: null };
  }

  // Auto-Submitted: auto-generated is left out, as ticketing systems put it on comments that people write.
  const autoReply = (h.autoSubmitted ?? "").toLowerCase().startsWith("auto-replied") || h.autoReply !== undefined || /auto[_-]reply/i.test(h.precedence ?? "");
  if (autoReply) return { kind: "auto_reply", recipient: from, reporter: from, detail: clip(m.body) ?? clip(m.subject) };

  return null;
}

/** The Message-IDs that an automated email refers to: In-Reply-To, References and the Message-ID in a report's copy of the original headers. */
export function referencedMessageIds(m: InboundEmail): string[] {
  const ids = new Set<string>();
  const add = (text: string | undefined) => {
    for (const id of text?.match(/<[^<>\s]+>/g) ?? []) ids.add(id.slice(1, -1));
  };
  add(m.headers?.inReplyTo);
  add(m.headers?.references);
  for (const a of m.attachments ?? []) {
    if (REPORT_PART.test(a.contentType)) add(reportFields(a.data.toString("utf8").slice(0, 50_000)).get("message-id"));
  }
  return [...ids].slice(0, 50);
}

interface Match {
  ticketId: string;
  /** The reply that Noola sent and the report is about. */
  messageId: string | null;
}

/**
 * The conversation that an automated email belongs to.
 * A referenced Message-ID comes first, then the signed reply-to address, then, for an auto-reply, the sender's latest recent conversation.
 */
async function findConversation(tenantId: string, routeTicketId: string | null, m: InboundEmail, report: AutomatedEmail): Promise<Match | null> {
  const ids = referencedMessageIds(m);
  return withTenant(tenantId, async (c) => {
    if (ids.length) {
      const r = await c.query<{ id: string; ticket_id: string; ours: boolean }>(
        `SELECT id, ticket_id, provider_message_id = ANY($1) AS ours FROM messages
          WHERE (provider_message_id = ANY($1) OR idempotency_key = ANY($2)) AND deleted_at IS NULL
          ORDER BY provider_message_id = ANY($1) DESC, created_at DESC LIMIT 1`,
        [ids, ids.map((id) => `email:${id}`)],
      );
      if (r.rowCount) return { ticketId: r.rows[0].ticket_id, messageId: r.rows[0].ours ? r.rows[0].id : null };
    }
    if (routeTicketId) {
      const r = await c.query("SELECT 1 FROM tickets WHERE id = $1", [routeTicketId]);
      if (r.rowCount) return { ticketId: routeTicketId, messageId: null };
    }
    if (report.kind === "auto_reply") {
      const r = await c.query<{ id: string }>(
        `SELECT t.id FROM tickets t JOIN contacts ct ON ct.tenant_id = t.tenant_id AND ct.id = t.contact_id
          WHERE lower(ct.email) = $1 AND t.channel_type = 'email' AND t.updated_at > now() - interval '30 days'
          ORDER BY t.updated_at DESC LIMIT 1`,
        [m.from.toLowerCase()],
      );
      if (r.rowCount) return { ticketId: r.rows[0].id, messageId: null };
    }
    return null;
  });
}

/**
 * Stores an automated email as a one-line event on the conversation it belongs to.
 * Returns false when it belongs to none. A report about a reply that Noola sent also updates the reply's delivery status.
 */
export async function keepMailReport(tenantId: string, routeTicketId: string | null, m: InboundEmail, report: AutomatedEmail): Promise<boolean> {
  // A report that arrives again is already kept, even when its copy lacks the references that matched it.
  const known = await withTenant(tenantId, (c) => c.query("SELECT 1 FROM mail_reports WHERE email_message_id = $1", [m.messageId]));
  if (known.rowCount) return true;
  const match = await findConversation(tenantId, routeTicketId, m, report);
  if (!match) return false;
  const created = await withTenant(tenantId, async (c) => {
    const r = await c.query<{ id: string }>(
      `INSERT INTO mail_reports (tenant_id, ticket_id, message_id, kind, recipient, reporter, detail, email_message_id)
         VALUES (current_tenant(), $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, email_message_id) DO NOTHING RETURNING id`,
      [match.ticketId, match.messageId, report.kind, report.recipient, report.reporter, report.detail, m.messageId],
    );
    if (!r.rowCount) return null;
    if (match.messageId && report.kind === "failed") {
      await c.query(
        "UPDATE messages SET delivery_status = 'bounced', bounced_at = COALESCE(bounced_at, now()), bounce_kind = COALESCE(bounce_kind, 'hard') WHERE id = $1",
        [match.messageId],
      );
    } else if (match.messageId && report.kind === "delivered") {
      await c.query(
        `UPDATE messages SET delivery_status = 'delivered', delivered_at = COALESCE(delivered_at, now())
          WHERE id = $1 AND (delivery_status IS NULL OR delivery_status = 'sent')`,
        [match.messageId],
      );
    }
    await emitTicketUpdated(c, tenantId, match.ticketId, { change: "mail_report", kind: report.kind });
    return r.rows[0].id;
  });
  if (created && report.kind === "failed") {
    await import("./discord-mirror.js").then((d) => d.relayReportToMirror(tenantId, match.ticketId, created)).catch(() => {});
  }
  return true;
}

/** The Spam lane reason of a failed or unclear delivery report that belongs to no conversation. */
export function unmatchedReportReason(report: AutomatedEmail): string {
  const to = report.recipient ? ` to ${report.recipient}` : "";
  const what = report.kind === "failed" ? "Failed delivery report" : "Delivery report";
  return `${what}${to}${report.detail ? `: ${report.detail}` : ""}`.slice(0, 500);
}
