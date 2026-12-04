import { withTenant } from "@repo/db";
import { resolveModelDriver } from "./modelconfig.js";
import { detectLanguage, hasNamedScript, localeName, scriptLanguage, updateTicketLocale } from "./locale.js";
import { emitTicketUpdated } from "./ticket-events.js";

// Auto-translation between customers and the team, through the workspace's Translation model.
//   • inbound  - a customer message in a language the team doesn't read is translated into the workspace language,
//                stored on the message so the thread and the Discord mirror show it, with the original beside it.
//   • outbound - a reply is translated into the customer's language before it is stored and sent,
//                so every channel delivers the translation while the thread keeps the team's words.
// Without a hosted model every helper is a no-op: detection and the language analytics still run, and nothing is mistranslated.

export interface TranslationSettings {
  /** The workspace's own language (ISO 639-1). Customer messages are translated into it. */
  workspaceLocale: string;
  /** Other languages the team reads. Messages in them, and replies to customers who write in them, are not translated. */
  teamLocales: string[];
  /** Translate customer messages that the team can't read. */
  translateInbound: boolean;
  /** Translate replies into the language of a customer who writes in a language the team can't read. */
  translateOutbound: boolean;
  updatedAt: string | null;
}

/**
 * The translation stored on a message's meta.translation. `text` is the other-language version of `message.body`.
 * `agentFacing` names the version the team reads: "text" for a translated customer message, "body" for a reply whose `text` the customer got.
 */
export interface MessageTranslation {
  text: string;
  from: string;
  to: string;
  agentFacing: "body" | "text";
  /** The ticket's subject in `to`, for the customer message that opened the ticket. */
  subject?: string;
}

const DEFAULTS: TranslationSettings = { workspaceLocale: "en", teamLocales: [], translateInbound: false, translateOutbound: false, updatedAt: null };

// A shorter Latin-script message, such as "no thanks", is too short to name its language reliably, so it keeps the reply language.
const LANGUAGE_MIN_CHARS = 20;

interface SettingsRow {
  workspace_locale: string;
  team_locales: string[] | null;
  translate_inbound: boolean;
  translate_outbound: boolean;
  updated_at: Date | null;
}

function toSettings(row: SettingsRow): TranslationSettings {
  return {
    workspaceLocale: row.workspace_locale,
    teamLocales: row.team_locales ?? [],
    translateInbound: row.translate_inbound,
    translateOutbound: row.translate_outbound,
    updatedAt: row.updated_at?.toISOString() ?? null,
  };
}

export async function getTranslationSettings(tenantId: string): Promise<TranslationSettings> {
  return withTenant(tenantId, async (c) => {
    const r = await c.query(
      "SELECT workspace_locale, team_locales, translate_inbound, translate_outbound, updated_at FROM translation_settings WHERE tenant_id = current_tenant()",
    );
    return r.rowCount ? toSettings(r.rows[0] as SettingsRow) : DEFAULTS;
  });
}

export async function putTranslationSettings(
  tenantId: string,
  input: { workspaceLocale: string; teamLocales: string[]; translateInbound: boolean; translateOutbound: boolean },
): Promise<TranslationSettings> {
  const locale = input.workspaceLocale.trim().toLowerCase();
  const team = [...new Set(input.teamLocales.map((l) => l.trim().toLowerCase()).filter((l) => l && l !== locale))];
  return withTenant(tenantId, async (c) => {
    const r = await c.query(
      `INSERT INTO translation_settings (tenant_id, workspace_locale, team_locales, translate_inbound, translate_outbound, updated_at)
         VALUES (current_tenant(), $1, $2, $3, $4, now())
       ON CONFLICT (tenant_id) DO UPDATE
         SET workspace_locale = EXCLUDED.workspace_locale, team_locales = EXCLUDED.team_locales,
             translate_inbound = EXCLUDED.translate_inbound, translate_outbound = EXCLUDED.translate_outbound, updated_at = now()
       RETURNING workspace_locale, team_locales, translate_inbound, translate_outbound, updated_at`,
      [locale, team, input.translateInbound, input.translateOutbound],
    );
    return toSettings(r.rows[0] as SettingsRow);
  });
}

/** Whether the team reads `locale`: the workspace language or one of the team's other languages. */
export function teamReads(settings: TranslationSettings, locale: string): boolean {
  return locale === settings.workspaceLocale || settings.teamLocales.includes(locale);
}

// Each part is translated in its own call, so the translation fits the model's output limit.
// Czech or German output takes two to three times the tokens of English, and the smallest limit is 1500 tokens.
const PART_CHARS = 1500;

/** Split Markdown at blank lines outside code fences, packed into parts of at most `max` characters where a block allows. */
export function splitMarkdown(md: string, max = PART_CHARS): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of md.split("\n")) {
    if (line.trimStart().startsWith("```")) inFence = !inFence;
    if (!inFence && line.trim() === "") {
      if (current.length) blocks.push(current.join("\n"));
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join("\n"));

  const parts: string[] = [];
  let part = "";
  for (const block of blocks) {
    if (part && part.length + block.length + 2 > max) {
      parts.push(part);
      part = "";
    }
    part = part ? `${part}\n\n${block}` : block;
  }
  if (part) parts.push(part);
  return parts;
}

/** Drop a code fence the model wrapped its whole answer in, unless the source started with one. */
function unwrapFence(out: string, source: string): string {
  const m = out.match(/^```[\w-]*\n([\s\S]*)\n```$/);
  return m && !source.trimStart().startsWith("```") ? m[1] : out;
}

type Complete = (system: string, user: string, opts?: { rejectTruncated?: boolean }) => Promise<string>;

/**
 * Translates `text` part by part, three parts at a time, and joins the parts.
 * Throws when any part fails, so a caller never gets a half-translated text.
 */
async function translateParts(complete: Complete, system: string, text: string): Promise<string> {
  const parts = splitMarkdown(text);
  const out: string[] = new Array(parts.length);
  let failed = false;
  let next = 0;
  const one = async (part: string): Promise<string> => {
    if (!part.trim()) return part;
    try {
      const translated = (await complete(system, part, { rejectTruncated: true })).trim();
      if (!translated) throw new Error("empty translation");
      return unwrapFence(translated, part);
    } catch (e) {
      failed = true;
      throw e;
    }
  };
  // Three parts at a time keep a long text quick without bursting the provider's rate limit.
  const worker = async () => {
    while (next < parts.length && !failed) {
      const i = next++;
      out[i] = await one(parts[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, parts.length) }, worker));
  return out.join("\n\n");
}

/**
 * `text` translated into `to` through the workspace's Translation model, from `from` or from whatever language it is in.
 * Null when there is no hosted model, nothing to translate, or the translation fails, so the caller keeps the original.
 */
export async function translateText(tenantId: string, text: string, from: string | null, to: string): Promise<string | null> {
  const body = (text ?? "").trim();
  if (!body || from === to) return null;
  const driver = await resolveModelDriver(tenantId, { job: "translation" });
  if (!driver.complete) return null;
  const source = from ? `from ${localeName(from)} ` : "";
  const system =
    `You are a professional translation engine for a customer-support tool. Translate the user's message ${source}into ${localeName(to)}. ` +
    `Preserve meaning, tone, names, URLs, code and Markdown formatting. Output ONLY the translation, with no notes, quotes or preamble.`;
  try {
    return await translateParts(driver.complete.bind(driver), system, body);
  } catch {
    return null;
  }
}

/** The ISO 639-1 code of the language that `text` is written in, named by the Translation model. Null without a model or an answer. */
async function modelLanguage(tenantId: string, text: string): Promise<string | null> {
  const driver = await resolveModelDriver(tenantId, { job: "translation" });
  if (!driver.complete) return null;
  const system =
    "Name the language that the user's message is written in. Ignore code, logs, URLs and quoted text in other languages. " +
    "Reply with only its two-letter ISO 639-1 code in lower case, or `unknown`.";
  try {
    const out = (await driver.complete(system, text.slice(0, PART_CHARS), { maxTokens: 20 })).trim().toLowerCase();
    return /^[a-z]{2}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * An article's title and Markdown body translated into `to` through the workspace's hosted model.
 * Null when there is no hosted model, or when any part fails, so the editor never receives a half-translated article.
 */
export async function translateArticle(
  tenantId: string,
  input: { title: string; body: string },
  to: string,
): Promise<{ title: string; body: string } | null> {
  const driver = await resolveModelDriver(tenantId, { job: "translation" });
  if (!driver.complete) return null;
  const complete = driver.complete.bind(driver);
  const language = localeName(to);
  const system =
    `You are a professional translation engine for a help center. Translate the user's text into ${language}. ` +
    `Keep the Markdown formatting, links, URLs, code, product names and placeholders exactly as they are. ` +
    `Leave any part that is already in ${language} unchanged. Output ONLY the translation, with no notes, quotes or preamble.`;
  try {
    const [title, body] = await Promise.all([
      input.title.trim() ? translateParts(complete, system, input.title) : input.title,
      translateParts(complete, system, input.body),
    ]);
    return { title, body };
  } catch {
    return null;
  }
}

/** Merges `fields` into a message's meta (JSONB), leaving its other keys intact, and tells open threads to reload the message. */
async function mergeMessageMeta(tenantId: string, ticketId: string, messageId: string, fields: Record<string, unknown>): Promise<void> {
  await withTenant(tenantId, async (c) => {
    await c.query("UPDATE messages SET meta = COALESCE(meta, '{}'::jsonb) || $2::jsonb WHERE id = $1", [messageId, JSON.stringify(fields)]);
    await emitTicketUpdated(c, tenantId, ticketId, { messageId, change: "language" });
  });
}

/**
 * Names the language of an inbound customer message and, when the team doesn't read it, translates it for the team.
 * It stores meta.language, and meta.translation or meta.translationFailed, on the message.
 * `subject` is the subject of a ticket that the message opened, translated alongside it. Best-effort throughout.
 */
export async function processInboundLanguage(
  tenantId: string,
  ticketId: string,
  messageId: string,
  body: string,
  subject?: string | null,
): Promise<void> {
  try {
    await updateTicketLocale(tenantId, ticketId, body);
    const settings = await getTranslationSettings(tenantId);
    let language = scriptLanguage(body);
    if (!language) {
      const mixed = hasNamedScript(body);
      if (!mixed && body.trim().length < LANGUAGE_MIN_CHARS) return;
      // The rule detector names too few languages, and a Japanese sentence with an English log would read as English.
      // So the model names those, ignoring code and logs, when either direction needs it.
      language = mixed ? null : detectLanguage(body);
      if (!language && (settings.translateInbound || settings.translateOutbound)) language = await modelLanguage(tenantId, body);
    }
    if (!language) return;
    const meta: Record<string, unknown> = { language };
    if (settings.translateInbound && !teamReads(settings, language)) {
      const to = settings.workspaceLocale;
      const [text, translatedSubject] = await Promise.all([
        translateText(tenantId, body, language, to),
        subject?.trim() ? translateText(tenantId, subject, language, to) : null,
      ]);
      if (text) {
        const translation: MessageTranslation = { text, from: language, to, agentFacing: "text", ...(translatedSubject ? { subject: translatedSubject } : {}) };
        meta.translation = translation;
      } else {
        meta.translationFailed = language;
      }
    }
    await mergeMessageMeta(tenantId, ticketId, messageId, meta);
  } catch {
    /* translation is advisory - never affect ingest */
  }
}

/** The language of the customer's latest message that has one, else the ticket's language. */
async function customerLanguage(tenantId: string, ticketId: string): Promise<string | null> {
  const r = await withTenant(tenantId, (c) =>
    c.query(
      `SELECT COALESCE(
         (SELECT meta->>'language' FROM messages
           WHERE ticket_id = $1 AND author_type = 'customer' AND deleted_at IS NULL AND meta ? 'language'
           ORDER BY created_at DESC LIMIT 1),
         (SELECT locale FROM tickets WHERE id = $1)) AS language`,
      [ticketId],
    ),
  );
  return (r.rows[0]?.language as string | null) ?? null;
}

/** The language that a reply on the ticket is translated into, or null when replies go out as written. */
export async function outboundLanguage(tenantId: string, ticketId: string): Promise<string | null> {
  const settings = await getTranslationSettings(tenantId);
  if (!settings.translateOutbound) return null;
  const language = await customerLanguage(tenantId, ticketId);
  return language && !teamReads(settings, language) ? language : null;
}

export interface OutboundReply {
  /** What the customer's channel sends. */
  dispatchBody: string;
  /** Fields for the reply message's meta: the translation, or translationFailed with the language it should have gone out in. */
  meta: { translation: MessageTranslation } | { translationFailed: string } | null;
}

/**
 * Prepares a reply for the customer's channel, before the reply is stored. When the ticket's customer writes in a language
 * the team doesn't read, the reply is translated into it, unless `translate` is false. The stored body keeps the team's words.
 */
export async function translateOutboundReply(
  tenantId: string,
  ticketId: string,
  body: string,
  opts: { translate?: boolean } = {},
): Promise<OutboundReply> {
  const none = { dispatchBody: body, meta: null };
  if (opts.translate === false) return none;
  try {
    const to = await outboundLanguage(tenantId, ticketId);
    if (!to) return none;
    const from = detectLanguage(body) ?? (await getTranslationSettings(tenantId)).workspaceLocale;
    if (from === to) return none;
    const text = await translateText(tenantId, body, null, to);
    if (!text) return { dispatchBody: body, meta: { translationFailed: to } };
    return { dispatchBody: text, meta: { translation: { text, from, to, agentFacing: "body" } } };
  } catch {
    return none;
  }
}

// Re-export so callers that already import from translate.js get the naming helpers without a
// second import line.
export { detectLanguage, localeName };
