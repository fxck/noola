import { RateLimitError } from "discord.js";
import { relayPool, withTenant } from "@repo/db";
import { addNote } from "./notes.js";
import { persistInboundNoteAttachments, attachmentStorageForMessage, attachmentStorageForNote, type AttachmentStorage } from "./attachments.js";
import { getObject } from "./storage.js";
import { ingestInbound } from "./ingest.js";
import { notifyContactByEmailIfAway } from "./email.js";
import { getChannelDriver } from "./channels/registry.js";
import { localeName, translateOutboundReply, type MessageTranslation } from "./translate.js";
import { getMirrorTransport, setDiscordTransportForTests, rateLimitWaitMs, type MirrorTransport, type MirrorFile } from "./discord-gateway.js";
import { assignTicket, setTicketStatus, snoozeTicket } from "./tickets.js";
import { addParticipant } from "./participants.js";
import { canonicalEmojiName, getReactionMap } from "./classification.js";
import { resolveTeammate, discordIdForSeat, unlinkedTeammateByName } from "./discord-classify.js";
import { markConversationSpam } from "./spam.js";
import { discordTokensToText, mdToDiscord, plainThreadName } from "./channels/format.js";
import { layoutQuoted, MIRROR_MAX_FILES, type MirrorLayout } from "./mirror-layout.js";
import { emitTicketUpdated } from "./ticket-events.js";
import { enqueueRelay, relayNonce, type RelayRow, type DeliverResult } from "./discord-relay-outbox.js";
import { cancelScheduledReply, getSendDelay, scheduleReply, type ScheduledSource } from "./scheduled-replies.js";

// Discord forum ops-mirror (PILOT-AND-DISCORD-PLAN Part 1). A ticket from ANY origin channel
// (email/widget/…) can be selectively mirrored as ONE forum post in a Discord forum channel; the
// team triages/answers from Discord, the customer never sees Discord. The post is a two-way mirror
// of the ticket's REAL timeline:
//  - inbound: every customer message (and console agent reply) appends into the post; forum tags
//    track status/priority; close archives the post.
//  - outbound: a responder's message in the post lands as an INTERNAL NOTE on the ticket by
//    default; a 📤 reaction promotes it to a REPLY — dispatched through the existing channel
//    registry to the ticket's ORIGIN channel. Nothing auto-sends (reply-vs-note duality, locked).
//
// Selection is NATIVE (not Studio-dependent): per-binding filter evaluated on ticket.created (with
// one delayed re-check so seeded autotag/routing effects are visible) + a manual "Push to Discord".
// Echo-guard: our own posts arrive as bot messages, which the gateway swallows for mirror threads;
// promotion ingests with origin:'discord_mirror' so the relay hook skips re-posting it.

export const PROMOTE_EMOJI = "📤";
const PROMOTED_EMOJI = "✅";
const PENDING_EMOJI = "⏳";
const TRIAGED_EMOJI = "🆗";

export interface MirrorFilter {
  priorities?: string[];
  tags?: string[];
  topics?: string[];
  teamIds?: string[];
  channels?: string[];
}

/** One extra link shown in the mirror-post header. `url` may carry {ticket_id}/{email}/{external_id}/
 *  {company}/{name} placeholders, filled per ticket. */
export interface QuickLink {
  label: string;
  url: string;
}

export interface MirrorBinding {
  id: string;
  tenant_id: string;
  guild_id: string;
  forum_channel_id: string;
  enabled: boolean;
  responder_role_id: string | null;
  attribution_mode: "team" | "collaborator";
  attribution_name: string | null;
  filter: MirrorFilter;
  quick_links: QuickLink[];
}

// Test seam: delegates to the gateway-level override so the mirror engine AND the VIP
// thread-per-message path (discord.ts) share one injected mock.
export function setMirrorTransportForTests(t: MirrorTransport | null): void {
  setDiscordTransportForTests(t);
}
function transport(): MirrorTransport | null {
  return getMirrorTransport();
}

/** The Noola display name for a resolved teammate seat — so a mirrored note/reply is attributed to
 *  the real Noola user, not just the Discord display handle. */
async function teammateName(tenantId: string, userId: string): Promise<string | null> {
  return withTenant(tenantId, async (c) => {
    const r = await c.query("SELECT name FROM users WHERE id = $1 LIMIT 1", [userId]);
    return r.rowCount ? (r.rows[0].name as string) : null;
  });
}

function asFilter(v: unknown): MirrorFilter {
  if (v && typeof v === "object") return v as MirrorFilter;
  if (typeof v === "string") {
    try { return JSON.parse(v) as MirrorFilter; } catch { return {}; }
  }
  return {};
}

function asQuickLinks(v: unknown): QuickLink[] {
  const raw = typeof v === "string" ? (() => { try { return JSON.parse(v); } catch { return []; } })() : v;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is { label: unknown; url: unknown } => !!e && typeof e === "object")
    .map((e) => ({ label: String(e.label ?? "").slice(0, 40), url: String(e.url ?? "").slice(0, 500) }))
    .filter((e) => e.label && e.url);
}

function rowToBinding(r: Record<string, unknown>): MirrorBinding {
  return {
    id: r.id as string,
    tenant_id: r.tenant_id as string,
    guild_id: r.guild_id as string,
    forum_channel_id: r.forum_channel_id as string,
    enabled: r.enabled as boolean,
    responder_role_id: (r.responder_role_id as string | null) ?? null,
    attribution_mode: (r.attribution_mode as "team" | "collaborator") ?? "team",
    attribution_name: (r.attribution_name as string | null) ?? null,
    filter: asFilter(r.filter),
    quick_links: asQuickLinks(r.quick_links),
  };
}

/** The tenant's mirror bindings (relay-scoped table; tenant filter in the query). */
export async function listMirrorBindings(tenantId: string): Promise<MirrorBinding[]> {
  const r = await relayPool.query(
    "SELECT * FROM discord_mirror_bindings WHERE tenant_id = $1 ORDER BY created_at ASC",
    [tenantId],
  );
  return r.rows.map(rowToBinding);
}

/** Full-replace the tenant's bindings (Settings save model, same as classification config).
 *  Deleting a binding cascades its ticket_mirror rows — the Discord posts stay, they just stop
 *  being wired (acceptable: unbinding a forum IS "stop mirroring there"). */
export async function replaceMirrorBindings(
  tenantId: string,
  bindings: Array<{
    guildId: string; forumChannelId: string; enabled: boolean;
    responderRoleId?: string | null; attributionMode?: "team" | "collaborator";
    attributionName?: string | null; filter?: MirrorFilter; quickLinks?: QuickLink[];
  }>,
): Promise<MirrorBinding[]> {
  const keep: string[] = [];
  for (const b of bindings) {
    const r = await relayPool.query(
      `INSERT INTO discord_mirror_bindings
         (tenant_id, guild_id, forum_channel_id, enabled, responder_role_id, attribution_mode, attribution_name, filter, quick_links)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
       ON CONFLICT (tenant_id, forum_channel_id) DO UPDATE SET
         guild_id = EXCLUDED.guild_id, enabled = EXCLUDED.enabled,
         responder_role_id = EXCLUDED.responder_role_id, attribution_mode = EXCLUDED.attribution_mode,
         attribution_name = EXCLUDED.attribution_name, filter = EXCLUDED.filter, quick_links = EXCLUDED.quick_links
       RETURNING id`,
      [tenantId, b.guildId, b.forumChannelId, b.enabled, b.responderRoleId ?? null,
       b.attributionMode ?? "team", b.attributionName ?? null, JSON.stringify(b.filter ?? {}),
       JSON.stringify(asQuickLinks(b.quickLinks ?? []))],
    );
    keep.push(r.rows[0].id as string);
  }
  await relayPool.query(
    `DELETE FROM discord_mirror_bindings WHERE tenant_id = $1 AND NOT (id = ANY($2::uuid[]))`,
    [tenantId, keep],
  );
  return listMirrorBindings(tenantId);
}

interface TicketBrief {
  id: string;
  subject: string;
  status: string;
  priority: string;
  tags: string[];
  topic: string | null;
  team_id: string | null;
  channel_type: string;
  outbound_pending: boolean;
  spam: boolean;
  contact_name: string | null;
  contact_email: string | null;
  contact_external_id: string | null;
  contact_company: string | null;
}

async function loadTicketBrief(tenantId: string, ticketId: string): Promise<TicketBrief | null> {
  return withTenant(tenantId, async (c) => {
    const r = await c.query(
      `SELECT t.id, t.subject, t.status, t.priority, t.tags, t.topic, t.team_id, t.channel_type, t.outbound_pending,
              t.spam_at IS NOT NULL AS spam, ct.name AS contact_name, ct.email AS contact_email,
              ct.external_id AS contact_external_id, ct.company AS contact_company
         FROM tickets t
         LEFT JOIN contacts ct ON ct.tenant_id = t.tenant_id AND ct.id = t.contact_id
        WHERE t.id = $1`,
      [ticketId],
    );
    return r.rowCount ? (r.rows[0] as TicketBrief) : null;
  });
}

/** Does the ticket match a binding's filter? Empty/absent facets match everything; a listed facet
 *  requires membership (tags: ANY overlap). Discord-origin tickets never auto-mirror — the team is
 *  already in Discord for those. An `outbound_pending` conversation waits for the customer's reply, and a spam ticket stays hidden. */
export function matchesMirrorFilter(t: TicketBrief, f: MirrorFilter): boolean {
  if (t.channel_type === "discord") return false;
  if (t.outbound_pending || t.spam) return false;
  if (f.channels?.length && !f.channels.includes(t.channel_type)) return false;
  if (f.priorities?.length && !f.priorities.includes(t.priority)) return false;
  if (f.topics?.length && !(t.topic && f.topics.includes(t.topic))) return false;
  if (f.teamIds?.length && !(t.team_id && f.teamIds.includes(t.team_id))) return false;
  if (f.tags?.length && !f.tags.some((tag) => t.tags.includes(tag))) return false;
  return true;
}

/** Forum tag names for a ticket's current state: status + priority (a stable, small set that stays
 *  under Discord's 20-tags-per-forum cap). Spam replaces the status tag. */
function mirrorTagNames(t: { status: string; priority: string; spam: boolean }): string[] {
  return [t.spam ? "spam" : t.status, t.priority];
}

function webBase(): string {
  const w = process.env.WEB_BASE_URL;
  return w ? w.replace(/\/+$/, "") : "";
}

function postTitle(t: TicketBrief): string {
  return plainThreadName(t.subject || "") || "Support ticket";
}

/** Fill a quick-link url template with this ticket's values (URL-encoded). Returns null when the
 *  template references a placeholder that has no value for this ticket, so we skip a would-be-broken
 *  link (e.g. `/users/`) rather than render it. */
function fillLink(url: string, t: TicketBrief): string | null {
  const vals: Record<string, string | null> = {
    ticket_id: t.id,
    email: t.contact_email,
    external_id: t.contact_external_id,
    company: t.contact_company,
    name: t.contact_name,
  };
  let missing = false;
  const filled = url.replace(/\{(ticket_id|email|external_id|company|name)\}/g, (_m, k: string) => {
    const v = vals[k];
    if (!v) { missing = true; return ""; }
    return encodeURIComponent(v);
  });
  return missing ? null : filled;
}

/** The forum post's lines before the quoted message, and its links and help after it. */
function postHeader(t: TicketBrief, quickLinks: QuickLink[] = [], toAddress: string | null = null): { head: string; tail: string } {
  const who = t.contact_name || t.contact_email || "Unknown contact";
  const via = t.channel_type === "email" ? `e-mail${toAddress ? ` to ${toAddress}` : ""}` : t.channel_type;
  const lines = [
    `**${t.subject || "Support ticket"}**`,
    `From **${who}** · via ${via} · priority **${t.priority}**`,
  ];
  // Contact metadata — only the parts we actually have, and email only when it isn't already the
  // "who", so we never print a bare or duplicated field.
  const meta: string[] = [];
  if (t.contact_email && t.contact_email !== who) meta.push(`E-mail: ${t.contact_email}`);
  if (t.contact_external_id) meta.push(`ID: ${t.contact_external_id}`);
  if (t.contact_company) meta.push(`Company: ${t.contact_company}`);
  if (meta.length) lines.push(meta.join(" · "));
  const head = `${lines.join("\n")}\n`;
  const after: string[] = [];
  const base = webBase();
  const links: string[] = [];
  if (base) links.push(`Console: <${base}/tickets/${t.id}>`); // <> suppresses Discord's link-preview embed (matches the quick-links below)
  // Per-binding quick-links (Backoffice, …). Wrap each url in <> so N links don't each spawn a link
  // preview embed. A link whose placeholder has no value for this ticket is skipped.
  for (const ql of quickLinks) {
    const u = fillLink(ql.url, t);
    if (u) links.push(`${ql.label}: <${u}>`);
  }
  if (links.length) after.push("", links.join("\n"));
  after.push("", `_Messages here are internal notes. React ${PROMOTE_EMOJI} on a message to send it to the customer; ✅ closes, 🔄 reopens, 👀 assigns to you, 💤 snoozes, 🚫 marks spam._`);
  return { head, tail: after.join("\n") };
}

export interface MirrorRef {
  tenant_id: string;
  ticket_id: string;
  binding_id: string | null;
  guild_id: string;
  forum_channel_id: string;
  post_thread_id: string;
  /** The message that the post was started from, and the attachments of it that the post carried. */
  seed_message_id?: string | null;
  seed_attachment_ids?: string[] | null;
}

/** The mirror row for a ticket (null when not mirrored / still pending). */
export async function getTicketMirror(tenantId: string, ticketId: string): Promise<MirrorRef | null> {
  const r = await relayPool.query(
    "SELECT * FROM ticket_mirror WHERE tenant_id = $1 AND ticket_id = $2 AND post_thread_id NOT LIKE 'pending:%'",
    [tenantId, ticketId],
  );
  return r.rowCount ? (r.rows[0] as MirrorRef) : null;
}

/** @ping a teammate in a ticket's mirror thread when they're pulled into the issue (assigned or added
 *  as a participant). No-ops silently when the ticket isn't mirrored, the seat has no Discord ID
 *  mapped, or the transport is down — a notification is best-effort, never blocks the action. The ping
 *  is scoped to EXACTLY that one user id, so nobody else is pinged. */
export async function pingSeatInMirror(tenantId: string, ticketId: string, userId: string, verb: string): Promise<void> {
  const mirror = await getTicketMirror(tenantId, ticketId).catch(() => null);
  if (!mirror) return;
  const discordId = await discordIdForSeat(tenantId, userId).catch(() => null);
  if (!discordId) return;
  const tp = transport();
  if (!tp) return;
  await tp.postToThread(mirror.post_thread_id, `<@${discordId}> ${verb}`, undefined, [discordId]).catch(() => {});
}

/** Reverse lookup: is this Discord thread a mirror post? Runs pre-tenant (relay), gateway hot path. */
export async function mirrorByThread(postThreadId: string): Promise<MirrorRef | null> {
  const r = await relayPool.query("SELECT * FROM ticket_mirror WHERE post_thread_id = $1", [postThreadId]);
  return r.rowCount ? (r.rows[0] as MirrorRef) : null;
}

async function loadBinding(bindingId: string): Promise<MirrorBinding | null> {
  const r = await relayPool.query("SELECT * FROM discord_mirror_bindings WHERE id = $1", [bindingId]);
  return r.rowCount ? rowToBinding(r.rows[0]) : null;
}

/**
 * Create the forum post for a ticket under a binding. Idempotent: the pending-claim INSERT is the
 * race guard (first caller proceeds, everyone else sees the row); transport failure rolls the claim
 * back so a later retry can succeed. Returns the mirror row, or null (already mirrored / no
 * transport / Discord refused).
 */
export async function mirrorTicket(tenantId: string, ticketId: string, binding: MirrorBinding): Promise<MirrorRef | null> {
  const tp = transport();
  if (!tp) return null;
  const t = await loadTicketBrief(tenantId, ticketId);
  if (!t) return null;

  // A creation that crashed mid-flight (process restart) left its `pending:` claim behind forever, which
  // blocked this ticket from ever being mirrored and parked every relay for it as "mirror not ready".
  // A claim that old can't still be in progress — release it so this attempt can proceed.
  await relayPool
    .query(
      "DELETE FROM ticket_mirror WHERE tenant_id = $1 AND ticket_id = $2 AND post_thread_id LIKE 'pending:%' AND created_at < now() - interval '15 minutes'",
      [tenantId, ticketId],
    )
    .catch(() => {});
  const claim = await relayPool.query(
    `INSERT INTO ticket_mirror (tenant_id, ticket_id, binding_id, guild_id, forum_channel_id, post_thread_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, ticket_id) DO NOTHING RETURNING ticket_id`,
    [tenantId, ticketId, binding.id, binding.guild_id, binding.forum_channel_id, `pending:${ticketId}`],
  );
  if (!claim.rowCount) return getTicketMirror(tenantId, ticketId);

  // Latest customer message seeds the post body (best-effort).
  const latest = await withTenant(tenantId, async (c) => {
    const r = await c.query(
      `SELECT id, body, created_at, meta->>'to' AS to_address, meta AS language FROM messages WHERE ticket_id = $1 AND author_type = 'customer' AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [ticketId],
    );
    return r.rowCount ? (r.rows[0] as { id: string; body: string; created_at: Date; to_address: string | null; language: MessageLanguage | null }) : null;
  });

  // Attach that seeding message's files to the initial forum post, so a ticket opened with a
  // screenshot shows it on Discord from the start (not just in later replies).
  const seedRows = latest ? await attachmentStorageForMessage(tenantId, latest.id).catch(() => []) : [];
  const view = latest ? languageView(latest.body, latest.language, true) : null;
  const seed = withLanguageFile(await loadFiles(seedRows), view?.file ?? null);
  // A translated opening message names the post with its translated subject.
  const titled = latest?.language?.translation?.subject ? { ...t, subject: latest.language.translation.subject } : t;
  const header = postHeader(titled, binding.quick_links, latest?.to_address ?? null);
  const head = view?.note ? `${header.head}_(${view.note})_\n` : header.head;
  const post = layoutQuoted(view?.text ? head : head.trimEnd(), view?.text ?? "", `${header.tail}${droppedNote(seed.dropped)}`, seed.files);
  const created = await tp
    .createForumPost(binding.forum_channel_id, postTitle(titled), post.pieces, mirrorTagNames(t), post.files, { suppressEmbeds: true })
    .catch(() => null);
  if (!created) {
    await relayPool.query("DELETE FROM ticket_mirror WHERE tenant_id = $1 AND ticket_id = $2 AND post_thread_id LIKE 'pending:%'", [tenantId, ticketId]);
    return null;
  }
  // If the post's later messages failed, it records no seed, and the message is relayed whole with its files.
  const seeded = created.complete !== false && latest;
  await relayPool.query(
    "UPDATE ticket_mirror SET post_thread_id = $3, seed_message_id = $4, seed_attachment_ids = $5 WHERE tenant_id = $1 AND ticket_id = $2",
    [tenantId, ticketId, created.threadId, seeded ? latest.id : null, seeded ? seedRows.map((r) => r.id) : null],
  );
  if (latest && !seeded) await enqueueRelay("message", tenantId, ticketId, `message:${latest.id}`, { messageId: latest.id });
  if (latest) await relayMessagesAfter(tenantId, ticketId, latest.id, latest.created_at);
  return getTicketMirror(tenantId, ticketId);
}

/**
 * Queues the messages stored after the post's opening message, such as a reply sent while the post waited for a translation.
 * Their own relay found no post yet. A message already queued is not queued again.
 */
async function relayMessagesAfter(tenantId: string, ticketId: string, seedId: string, after: Date): Promise<void> {
  // The column keeps microseconds and `after` only milliseconds, so the seed itself is left out by its id.
  const r = await withTenant(tenantId, (c) =>
    c.query<{ id: string }>(
      `SELECT id FROM messages WHERE ticket_id = $1 AND created_at > $2 AND id <> $3 AND deleted_at IS NULL AND author_type IN ('customer', 'agent')
        ORDER BY created_at, id`,
      [ticketId, after, seedId],
    ),
  );
  for (const { id } of r.rows) await enqueueRelay("message", tenantId, ticketId, `message:${id}`, { messageId: id });
}

/**
 * Native auto-mirror evaluation — called from the domain-event seam on ticket.created /
 * priority_changed / tagged / assigned. Already-mirrored tickets just re-sync their forum tags.
 * On ticket.created the seeded autotag/routing/topic automations may not have landed yet, so a
 * no-match schedules ONE delayed re-check (5s) before giving up; manual push always remains.
 */
export async function evaluateAutoMirror(tenantId: string, ticketId: string, opts?: { recheck?: boolean }): Promise<void> {
  const existing = await getTicketMirror(tenantId, ticketId);
  if (existing) {
    requestMirrorSync(tenantId, ticketId);
    return;
  }
  const bindings = (await listMirrorBindings(tenantId)).filter((b) => b.enabled);
  if (!bindings.length) return;
  const t = await loadTicketBrief(tenantId, ticketId);
  if (!t || t.channel_type === "discord") return;
  const match = bindings.find((b) => matchesMirrorFilter(t, b.filter));
  if (match) {
    await mirrorTicket(tenantId, ticketId, match);
    return;
  }
  if (opts?.recheck) {
    setTimeout(() => { void evaluateAutoMirror(tenantId, ticketId).catch(() => {}); }, 5000);
  }
}

/**
 * Backfill: mirror the EXISTING open inbox into the enabled bindings — "mirror every convo"
 * means the inbox as it stands, not just tickets created after the binding was saved. Same
 * selection as evaluateAutoMirror (first enabled binding whose filter matches; discord-origin
 * never mirrors); already-mirrored tickets are skipped, so it's idempotent and safe to re-run.
 * Sequential + capped (Discord forum-post creation is rate-limited). Fired on binding save.
 */
const BACKFILL_CAP = 100;
export async function backfillMirrors(tenantId: string): Promise<{ mirrored: number; scanned: number }> {
  const bindings = (await listMirrorBindings(tenantId)).filter((b) => b.enabled);
  if (!bindings.length || !transport()) return { mirrored: 0, scanned: 0 };
  const rows = await withTenant(tenantId, async (c) => {
    const r = await c.query(
      `SELECT t.id FROM tickets t
        WHERE t.status = 'open' AND t.spam_at IS NULL AND t.channel_type IS DISTINCT FROM 'discord' AND NOT t.outbound_pending
          AND NOT EXISTS (SELECT 1 FROM ticket_mirror m WHERE m.tenant_id = t.tenant_id AND m.ticket_id = t.id)
        ORDER BY t.updated_at DESC LIMIT $1`,
      [BACKFILL_CAP],
    );
    return r.rows as Array<{ id: string }>;
  });
  let mirrored = 0;
  for (const { id } of rows) {
    const t = await loadTicketBrief(tenantId, id);
    if (!t) continue;
    const match = bindings.find((b) => matchesMirrorFilter(t, b.filter));
    if (!match) continue;
    const m = await mirrorTicket(tenantId, id, match).catch(() => null);
    if (m) mirrored++;
  }
  return { mirrored, scanned: rows.length };
}

/** Why isn't this ticket mirrored (yet)? — the context-rail state read. `auto` = an enabled
 *  binding's filter matches, so it will mirror on its own (backfill/next event); a manual push
 *  is only meaningful when a binding exists but the filter does NOT match. */
export async function mirrorEligibility(
  tenantId: string,
  ticketId: string,
): Promise<{ hasBinding: boolean; discordOrigin: boolean; auto: boolean }> {
  const bindings = (await listMirrorBindings(tenantId)).filter((b) => b.enabled);
  if (!bindings.length) return { hasBinding: false, discordOrigin: false, auto: false };
  const t = await loadTicketBrief(tenantId, ticketId);
  if (!t) return { hasBinding: true, discordOrigin: false, auto: false };
  if (t.channel_type === "discord") return { hasBinding: true, discordOrigin: true, auto: false };
  return { hasBinding: true, discordOrigin: false, auto: bindings.some((b) => matchesMirrorFilter(t, b.filter)) };
}

/** Manual "Push to Discord": mirror regardless of filter, using the given binding or the first
 *  enabled one. Returns the mirror (existing or new) or null with a reason. */
export async function pushTicketToDiscord(
  tenantId: string,
  ticketId: string,
  bindingId?: string | null,
): Promise<{ mirror: MirrorRef | null; reason?: string }> {
  const existing = await getTicketMirror(tenantId, ticketId);
  if (existing) return { mirror: existing };
  const bindings = (await listMirrorBindings(tenantId)).filter((b) => b.enabled);
  const binding = bindingId ? bindings.find((b) => b.id === bindingId) : bindings[0];
  if (!binding) return { mirror: null, reason: "no_binding" };
  if (!transport()) return { mirror: null, reason: "discord_offline" };
  const mirror = await mirrorTicket(tenantId, ticketId, binding);
  return mirror ? { mirror } : { mirror: null, reason: "create_failed" };
}

/** Deep link to the forum post (Discord's canonical URL shape). */
export function mirrorUrl(m: MirrorRef): string {
  return `https://discord.com/channels/${m.guild_id}/${m.post_thread_id}`;
}

// ── D2: ticket timeline → forum post ──────────────────────────────────────────

/**
 * Relay a fresh ticket message into its mirror post (ingest post-commit hook). Customer messages
 * and console agent replies both mirror — the post IS the timeline. Discord-origin tickets and
 * promotion-minted messages (origin 'discord_mirror') never reach here. Re-reads the message row
 * for the author name so the hook stays a fire-and-forget (tenantId, ids) call.
 */
// Discord free-tier upload ceiling is 25 MB, but we stay conservative (8 MB/file, ≤10 files) so a
// mirror never fails the whole post on one oversized file. Oversized/too-many are dropped with a note.
const MIRROR_ATTACH_MAX_BYTES = 8 * 1024 * 1024;

/** Load a message's stored attachments as Discord-uploadable files (bytes streamed from object
 *  storage), applying the size/count caps. `dropped` counts anything skipped so the caller can note
 *  it in the mirrored text rather than silently losing it. */
async function loadMirrorFiles(tenantId: string, messageId: string): Promise<{ files: MirrorFile[]; dropped: number }> {
  return loadFiles(await attachmentStorageForMessage(tenantId, messageId).catch(() => []));
}

async function loadFiles(rows: AttachmentStorage[]): Promise<{ files: MirrorFile[]; dropped: number }> {
  const files: MirrorFile[] = [];
  let dropped = 0;
  for (const a of rows) {
    if (files.length >= MIRROR_MAX_FILES || (a.size_bytes ?? 0) > MIRROR_ATTACH_MAX_BYTES) { dropped++; continue; }
    const obj = await getObject(a.storage_key).catch(() => null);
    if (!obj || obj.body.byteLength > MIRROR_ATTACH_MAX_BYTES) { dropped++; continue; }
    files.push({ name: a.filename || "file", data: obj.body });
  }
  return { files, dropped };
}

/** " _(N attachments too large to mirror)_" suffix, or "" when nothing was dropped. */
function droppedNote(dropped: number): string {
  return dropped ? `\n_(${dropped} attachment${dropped > 1 ? "s" : ""} too large to mirror)_` : "";
}

/** The translation fields of a message's meta. */
interface MessageLanguage {
  translation?: MessageTranslation;
  translationFailed?: string;
}

/**
 * How a mirrored message shows its translation: the text to quote, a note for its label, and the other version as a file.
 * A customer message shows the team's translation with the original attached. A reply shows the team's words with what the customer got attached.
 */
function languageView(body: string, meta: MessageLanguage | null, customer: boolean): { text: string; note: string; file: MirrorFile | null } {
  const tr = meta?.translation;
  const file = (name: string, text: string): MirrorFile => ({ name, data: Buffer.from(text, "utf8"), keepWhenRefused: true });
  if (customer && tr?.agentFacing === "text") {
    return { text: tr.text, note: `translated from ${localeName(tr.from)}`, file: file(`original-${tr.from}.txt`, body) };
  }
  if (!customer && tr?.agentFacing === "body") return { text: body, note: `in ${localeName(tr.to)}`, file: file(`sent-${tr.to}.txt`, tr.text) };
  const failed = meta?.translationFailed;
  if (failed) {
    return { text: body, note: customer ? `in ${localeName(failed)}, the translation failed` : `as written, the translation into ${localeName(failed)} failed`, file: null };
  }
  return { text: body, note: "", file: null };
}

/** The message's files with the language file first. When the files are full, the last attachment gives way and counts as dropped. */
function withLanguageFile(loaded: { files: MirrorFile[]; dropped: number }, file: MirrorFile | null): { files: MirrorFile[]; dropped: number } {
  if (!file) return loaded;
  const files = [file, ...loaded.files];
  return files.length > MIRROR_MAX_FILES ? { files: files.slice(0, MIRROR_MAX_FILES), dropped: loaded.dropped + 1 } : { files, dropped: loaded.dropped };
}

/** A thin rule prepended to each relayed message so consecutive posts don't merge into one wall. */
const MIRROR_DIVIDER = "──────────";

/** True if the ticket has ANY ticket_mirror row — including a still-`pending:` one mid-creation. The
 *  relay enqueue gates on this so (a) the vast majority of tickets (no binding / discord-origin) never
 *  enqueue a relay, and (b) a message that arrives while the forum post is still being created IS
 *  enqueued (getTicketMirror would have excluded the pending row) — the deliverer then waits for the
 *  post to finish, closing the relay-before-mirror-exists race. */
async function ticketHasMirrorRow(tenantId: string, ticketId: string): Promise<boolean> {
  const r = await relayPool
    .query("SELECT 1 FROM ticket_mirror WHERE tenant_id = $1 AND ticket_id = $2 LIMIT 1", [tenantId, ticketId])
    .catch(() => null);
  return (r?.rowCount ?? 0) > 0;
}

/** Relay a fresh ticket message into its mirror post (ingest post-commit hook). Now DURABLE: it enqueues
 *  onto the relay outbox instead of posting inline, so a degraded Discord connection or a process restart
 *  can't lose the mirror copy — the drainer delivers it (and retries) via deliverMessageRelay below.
 *  Idempotent by message id. No-ops instantly when the ticket isn't mirrored. */
export async function relayTicketMessage(tenantId: string, ticketId: string, messageId: string): Promise<void> {
  if (!(await ticketHasMirrorRow(tenantId, ticketId))) return;
  await enqueueRelay("message", tenantId, ticketId, `message:${messageId}`, { messageId });
}

/** Queues a failed delivery report for the ticket's mirror thread. */
export async function relayReportToMirror(tenantId: string, ticketId: string, reportId: string): Promise<void> {
  if (!(await ticketHasMirrorRow(tenantId, ticketId))) return;
  await enqueueRelay("report", tenantId, ticketId, `report:${reportId}`, { reportId });
}

/**
 * Relay an internal note authored IN NOOLA into the ticket's mirror thread, so the team collaborating
 * in Discord sees the note the same way they see one typed in the thread. Durable via the relay outbox
 * (deliverNoteRelay below). Echo-safe: it posts as the bot, and handleMirrorPostMessage swallows
 * bot/webhook messages, so a note that ORIGINATED from Discord is never posted back. `dedupeKey` should
 * be a stable id (the note id) so a retried enqueue doesn't double-post; call only from the Noola-side
 * note path.
 */
export async function relayNoteToMirror(tenantId: string, ticketId: string, noteId: string): Promise<void> {
  if (!(await ticketHasMirrorRow(tenantId, ticketId))) return;
  // The deliverer reads the note's current text and files, so an edit before it posts is not lost.
  await enqueueRelay("note", tenantId, ticketId, `note:${noteId}`, { noteId });
}

/**
 * Brings the bot's copy of an edited Noola note in line with it. Each edit is its own row, so an edit made
 * while an earlier one is being delivered still reaches Discord, and a repost never reuses an earlier one's nonce.
 */
export async function relayNoteEditToMirror(tenantId: string, ticketId: string, noteId: string, editedAt: Date): Promise<void> {
  if (!(await ticketHasMirrorRow(tenantId, ticketId))) return;
  await enqueueRelay("note_edit", tenantId, ticketId, `note_edit:${noteId}:${editedAt.getTime()}`, { noteId });
}

/**
 * Forgets the bot's copy of a note and queues the deletion of its Discord messages.
 * The rows go first, so the deletion that Discord reports back finds no note to delete.
 */
export async function removeNoteCopies(tenantId: string, ticketId: string, noteId: string): Promise<void> {
  const gone = await relayPool.query<{ discord_message_id: string; thread_id: string }>(
    "DELETE FROM note_mirror_posts WHERE tenant_id = $1 AND note_id = $2 RETURNING discord_message_id, thread_id",
    [tenantId, noteId],
  );
  if (!gone.rowCount) return;
  await enqueueRelay("note_delete", tenantId, ticketId, `note_delete:${gone.rows[0].discord_message_id}`, {
    threadId: gone.rows[0].thread_id,
    messageIds: gone.rows.map((r) => r.discord_message_id),
  });
}

/** Where each note came from in the mirror thread, for notes a teammate wrote in Discord. */
export async function discordNoteOrigins(noteIds: string[]): Promise<Map<string, { discordMessageId: string; threadId: string }>> {
  const out = new Map<string, { discordMessageId: string; threadId: string }>();
  if (noteIds.length === 0) return out;
  const r = await relayPool.query<{ note_id: string; discord_message_id: string; post_thread_id: string }>(
    "SELECT note_id, discord_message_id, post_thread_id FROM ticket_mirror_messages WHERE note_id = ANY($1::uuid[]) AND promoted_message_id IS NULL",
    [noteIds],
  );
  for (const row of r.rows) out.set(row.note_id, { discordMessageId: row.discord_message_id, threadId: row.post_thread_id });
  return out;
}

/** The notes among these that a teammate wrote in Discord, and whether a 📤 promote of each is waiting. */
export async function discordNoteStates(noteIds: string[]): Promise<Map<string, { promoting: boolean }>> {
  const out = new Map<string, { promoting: boolean }>();
  if (noteIds.length === 0) return out;
  const r = await relayPool.query<{ note_id: string; promoting: boolean }>(
    `SELECT note_id, promoted_at IS NOT NULL AS promoting FROM ticket_mirror_messages
      WHERE note_id = ANY($1::uuid[]) AND promoted_message_id IS NULL`,
    [noteIds],
  );
  for (const row of r.rows) out.set(row.note_id, { promoting: row.promoting });
  return out;
}

/** Deletes the teammate's Discord message that a note came from. Needs Manage Messages in the thread. */
export async function deleteDiscordNoteMessage(origin: { discordMessageId: string; threadId: string }): Promise<"deleted" | "forbidden" | "unavailable"> {
  const tp = transport();
  if (!tp?.deleteInThread) return "unavailable";
  const r = await tp.deleteInThread(origin.threadId, origin.discordMessageId);
  return r === "failed" ? "unavailable" : r;
}

// ── relay outbox delivery (called by the drainer in discord-relay-outbox.ts) ─────────────────────────

/** Dispatch one leased relay-outbox row to the right Discord write. Returns a DeliverResult the drainer
 *  uses to mark delivered / back off / dead-letter. A missing transport or a not-yet-ready mirror is
 *  RETRIABLE (bot reconnects, forum post finishes creating); a vanished source row is a terminal skip. */
export async function deliverRelayRow(row: RelayRow): Promise<DeliverResult> {
  if (row.kind === "reply") {
    const { deliverReplyRelay } = await import("./discord.js");
    return deliverReplyRelay(row);
  }
  const tp = transport();
  if (!tp) return { ok: false, retriable: true, error: "no live discord transport" };
  // The messages to delete carry their thread, and a closed or removed mirror doesn't keep them.
  if (row.kind === "note_delete") return deliverNoteDeleteRelay(tp, row);
  const mirror = await getTicketMirror(row.tenant_id, row.ticket_id);
  if (!mirror) return { ok: false, retriable: true, error: "mirror post not ready" };

  if (row.kind === "message") {
    const messageId = String(row.payload.messageId ?? "");
    if (!messageId) return { ok: false, retriable: false, error: "missing messageId" };
    if (messageId === mirror.seed_message_id) return deliverSeedFiles(tp, mirror, row.tenant_id, messageId, relayNonce(row.id));
    return deliverMessageRelay(tp, mirror, row.tenant_id, row.ticket_id, messageId, relayNonce(row.id));
  }
  if (row.kind === "note") return deliverNoteRelay(tp, mirror, row);
  if (row.kind === "report") return deliverReportRelay(tp, mirror, row.tenant_id, String(row.payload.reportId ?? ""), relayNonce(row.id));
  if (row.kind === "note_edit") return deliverNoteEditRelay(tp, mirror, row);
  if (row.kind === "react") {
    return deliverReactRelay(tp, String(row.payload.threadId ?? ""), String(row.payload.discordMessageId ?? ""), String(row.payload.emoji ?? ""), row.payload.remove === true);
  }
  return { ok: false, retriable: false, error: `unknown relay kind ${(row as RelayRow).kind}` };
}

/** Posts a failed delivery report as one line in the mirror thread. */
async function deliverReportRelay(tp: MirrorTransport, mirror: MirrorRef, tenantId: string, reportId: string, nonce: string): Promise<DeliverResult> {
  try {
    const r = await withTenant(tenantId, (c) =>
      c.query<{ recipient: string | null; reporter: string | null; detail: string | null }>(
        "SELECT recipient, reporter, detail FROM mail_reports WHERE id = $1",
        [reportId],
      ),
    );
    const report = r.rows[0];
    if (!report) return { ok: true, retriable: false, error: "report gone" };
    const to = report.recipient ? ` to ${report.recipient}` : "";
    const by = report.reporter ? ` _(reported by ${report.reporter})_` : "";
    const text = `${MIRROR_DIVIDER}\n❌ **Delivery failed**${to}${by}${report.detail ? `\n> ${report.detail}` : ""}`;
    const posted = await tp.postToThread(mirror.post_thread_id, text, [], undefined, { nonce, suppressEmbeds: true });
    return posted ? { ok: true, retriable: false } : { ok: false, retriable: true, error: "thread unreachable" };
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
}

/** Posts the files of the post's opening message that were stored after the post, which already shows the message. */
async function deliverSeedFiles(tp: MirrorTransport, mirror: MirrorRef, tenantId: string, messageId: string, nonce: string): Promise<DeliverResult> {
  const seeded = new Set(mirror.seed_attachment_ids ?? []);
  const later = (await attachmentStorageForMessage(tenantId, messageId).catch(() => [])).filter((a) => !seeded.has(a.id));
  if (!later.length) return { ok: true, retriable: false, error: "the post was started from this message" };
  const loaded = await loadFiles(later);
  try {
    const posted = await tp.postToThread(
      mirror.post_thread_id, `${MIRROR_DIVIDER}\n📎 **More files from the opening message**${droppedNote(loaded.dropped)}`, loaded.files, undefined, { nonce },
    );
    return posted ? { ok: true, retriable: false } : { ok: false, retriable: true, error: "thread unreachable" };
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
}

async function deliverMessageRelay(
  tp: MirrorTransport,
  mirror: MirrorRef,
  tenantId: string,
  ticketId: string,
  messageId: string,
  nonce: string,
): Promise<DeliverResult> {
  const row = await withTenant(tenantId, async (c) => {
    const r = await c.query(
      `SELECT m.body, m.author_type, COALESCE(m.auto, false) AS auto, m.meta AS language,
              COALESCE((SELECT u.name FROM users u WHERE u.tenant_id = m.tenant_id AND u.id = m.author_id),
                       m.author_external_name,
                       (SELECT ct.name FROM contacts ct WHERE ct.tenant_id = m.tenant_id AND ct.id = m.author_contact_id)) AS author_name
         FROM messages m WHERE m.id = $1 AND m.ticket_id = $2`,
      [messageId, ticketId],
    );
    return r.rowCount ? r.rows[0] as { body: string; author_type: string; auto: boolean; language: MessageLanguage | null; author_name: string | null } : null;
  }).catch(() => null);
  // Message deleted before we could relay it → nothing to deliver; terminal, not an error.
  if (!row) return { ok: true, retriable: false, error: "source message gone" };
  const isCustomer = row.author_type === "customer";
  const name = row.author_name || (isCustomer ? "Customer" : row.auto ? "AI assistant" : "Support");
  const view = languageView(row.body, row.language, isCustomer);
  const label = isCustomer
    ? view.note ? `💬 **${name}** _(${view.note})_:` : `💬 **${name}:**`
    : `↩️ **${name}** _(reply sent to customer${view.note ? ` ${view.note}` : ""})_:`;
  const loaded = withLanguageFile(await loadMirrorFiles(tenantId, messageId), view.file);
  const post = layoutQuoted(`${MIRROR_DIVIDER}\n${label}`, mdToDiscord(view.text), droppedNote(loaded.dropped).trim(), loaded.files);
  try {
    const posted = await tp.postToThread(mirror.post_thread_id, post.pieces, post.files, undefined, { nonce, suppressEmbeds: true });
    if (!posted) return { ok: false, retriable: true, error: "thread unreachable" };
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
  // The write landed — report success NOW. The forum tag/archive sync used to be awaited here, inside
  // the drainer's deadline; Discord rate-limits thread edits hard, so that sync routinely outlived the
  // deadline and the drainer re-posted an already-delivered message on every retry (prod: one message
  // posted 10x). The sync is background work with its own coalescing and never affects delivery.
  requestMirrorSync(tenantId, ticketId);
  return { ok: true, retriable: false };
}

interface NoteForMirror {
  body: string;
  author_name: string | null;
  edited_at: Date | null;
}

async function noteForMirror(noteId: string): Promise<NoteForMirror | null> {
  const r = await relayPool.query<NoteForMirror>("SELECT body, author_name, edited_at FROM ticket_notes WHERE id = $1", [noteId]);
  return r.rows[0] ?? null;
}

/** The bot's post of a note: a labelled quote, with the note's files when it has any. */
function noteMirrorPost(note: NoteForMirror, files: MirrorFile[], dropped: number): MirrorLayout {
  const name = note.author_name?.trim() || "Human agent";
  const label = `📝 **${name}** _(internal note${note.edited_at ? ", edited" : ""})_:`;
  return layoutQuoted(`${MIRROR_DIVIDER}\n${label}`, mdToDiscord(note.body), droppedNote(dropped).trim(), files);
}

/** Posts a note and returns the messages it became, and whether the layout added a file such as message.txt. */
async function postNoteCopy(
  tp: MirrorTransport, mirror: MirrorRef, tenantId: string, noteId: string, note: NoteForMirror, nonce: string,
): Promise<{ ids: string[]; layoutFiles: boolean }> {
  const loaded = await loadFiles(await attachmentStorageForNote(tenantId, noteId).catch(() => []));
  const post = noteMirrorPost(note, loaded.files, loaded.dropped);
  let ids: string[] = [];
  const posted = await tp.postToThread(mirror.post_thread_id, post.pieces, post.files.length ? post.files : undefined, undefined, {
    nonce,
    suppressEmbeds: true,
    onPosted: (messageIds) => (ids = messageIds),
  });
  if (!posted) throw new Error("thread unreachable");
  return { ids, layoutFiles: post.files.length > loaded.files.length };
}

async function recordNoteCopy(
  tenantId: string, ticketId: string, noteId: string, threadId: string, copy: { ids: string[]; layoutFiles: boolean },
): Promise<void> {
  for (const [position, id] of copy.ids.entries()) {
    await relayPool.query(
      `INSERT INTO note_mirror_posts (discord_message_id, tenant_id, ticket_id, note_id, thread_id, position, layout_files)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (discord_message_id) DO NOTHING`,
      [id, tenantId, ticketId, noteId, threadId, position, copy.layoutFiles],
    );
  }
  // A note deleted while its copy was being posted leaves no copy behind.
  if (!(await noteForMirror(noteId))) await removeNoteCopies(tenantId, ticketId, noteId);
}

async function deliverNoteRelay(tp: MirrorTransport, mirror: MirrorRef, row: RelayRow): Promise<DeliverResult> {
  const noteId = typeof row.payload.noteId === "string" ? row.payload.noteId : null;
  try {
    if (!noteId) {
      // A row without a noteId carries its text.
      const legacy = { body: String(row.payload.body ?? ""), author_name: (row.payload.authorName as string | null) ?? null, edited_at: null };
      const post = noteMirrorPost(legacy, [], 0);
      const posted = await tp.postToThread(mirror.post_thread_id, post.pieces, post.files.length ? post.files : undefined, undefined, {
        nonce: relayNonce(row.id),
        suppressEmbeds: true,
      });
      return posted ? { ok: true, retriable: false } : { ok: false, retriable: true, error: "thread unreachable" };
    }
    const note = await noteForMirror(noteId);
    if (!note) return { ok: true, retriable: false };
    const copy = await postNoteCopy(tp, mirror, row.tenant_id, noteId, note, relayNonce(row.id));
    await recordNoteCopy(row.tenant_id, row.ticket_id, noteId, mirror.post_thread_id, copy);
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
  return { ok: true, retriable: false };
}

/**
 * Edits the bot's copy in place when the new text fits the same messages.
 * Otherwise it posts the note again and deletes the old copy.
 */
async function deliverNoteEditRelay(tp: MirrorTransport, mirror: MirrorRef, row: RelayRow): Promise<DeliverResult> {
  const noteId = String(row.payload.noteId ?? "");
  const note = await noteForMirror(noteId);
  if (!note) return { ok: true, retriable: false };
  const copy = await relayPool.query<{ discord_message_id: string; thread_id: string; layout_files: boolean }>(
    "SELECT discord_message_id, thread_id, layout_files FROM note_mirror_posts WHERE tenant_id = $1 AND note_id = $2 ORDER BY position",
    [row.tenant_id, noteId],
  );
  if (!copy.rowCount) {
    // While the note's own post is still on its way, this edit waits for its copy. Without a post coming, the note was never mirrored.
    const posting = await relayPool.query("SELECT 1 FROM discord_relay_outbox WHERE dedupe_key = $1 AND status = 'pending'", [`note:${noteId}`]);
    return posting.rowCount ? { ok: false, retriable: true, error: "note copy not posted yet" } : { ok: true, retriable: false };
  }
  try {
    const text = noteMirrorPost(note, [], 0);
    const chunks = text.pieces;
    // An edit in place keeps the copy's files, so a copy with a file that the layout added is posted again.
    let inPlace = text.files.length === 0 && !copy.rows.some((r) => r.layout_files) && chunks.length === copy.rowCount && Boolean(tp.editInThread);
    for (let i = 0; inPlace && i < chunks.length; i++) {
      const r = await tp.editInThread!(copy.rows[i].thread_id, copy.rows[i].discord_message_id, chunks[i]);
      if (r === "failed") return { ok: false, retriable: true, error: "edit not applied" };
      if (r === "gone") inPlace = false;
    }
    if (inPlace) return { ok: true, retriable: false };
    const reposted = await postNoteCopy(tp, mirror, row.tenant_id, noteId, note, relayNonce(row.id));
    const old = copy.rows.map((r) => r.discord_message_id);
    await relayPool.query("DELETE FROM note_mirror_posts WHERE discord_message_id = ANY($1::text[])", [old]);
    await recordNoteCopy(row.tenant_id, row.ticket_id, noteId, mirror.post_thread_id, reposted);
    await enqueueRelay("note_delete", row.tenant_id, row.ticket_id, `note_delete:${old[0]}`, { threadId: copy.rows[0].thread_id, messageIds: old });
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
  return { ok: true, retriable: false };
}

async function deliverNoteDeleteRelay(tp: MirrorTransport, row: RelayRow): Promise<DeliverResult> {
  const threadId = String(row.payload.threadId ?? "");
  const ids = Array.isArray(row.payload.messageIds) ? (row.payload.messageIds as string[]) : [];
  if (!tp.deleteInThread) return { ok: false, retriable: true, error: "transport can't delete" };
  for (const id of ids) {
    const r = await tp.deleteInThread(threadId, id);
    if (r === "forbidden") return { ok: false, retriable: false, error: "not allowed to delete the note copy" };
    if (r === "failed") return { ok: false, retriable: true, error: "delete not applied" };
  }
  return { ok: true, retriable: false };
}

async function deliverReactRelay(tp: MirrorTransport, threadId: string, discordMessageId: string, emoji: string, remove = false): Promise<DeliverResult> {
  if (!threadId || !discordMessageId || !emoji) return { ok: false, retriable: false, error: "missing react args" };
  try {
    const ok = remove ? (await tp.unreact?.(threadId, discordMessageId, emoji)) ?? true : await tp.react(threadId, discordMessageId, emoji);
    return ok ? { ok: true, retriable: false } : { ok: false, retriable: true, error: "react not applied" };
  } catch (e) {
    return { ok: false, retriable: true, error: (e as Error)?.message ?? String(e) };
  }
}

// ── coalesced forum-state sync ─────────────────────────────────────────────────────────────────────────
// Every relayed message, reaction, patch and automation used to call syncMirrorState inline and await
// it. Each call issues thread PATCHes (tags, archive); Discord rate-limits thread edits per channel, and
// discord.js silently SLEEPS on the limit — so a burst of activity on one ticket stacked PATCHes that
// held their callers for minutes (the relay deadline tripped and re-posted; a reaction's ✅ back-mark
// waited behind them). Callers on hot paths now REQUEST a sync instead: requests for the same ticket
// collapse into one run after a short quiet period, only one run per ticket is in flight at a time
// (a request that arrives mid-run schedules exactly one follow-up), and nothing waits on it.
const SYNC_DEBOUNCE_MS = 2_500;
const SYNC_SLOW_WARN_MS = 30_000;
// Node runs a timer above 2^31-1 ms immediately, so a rate-limit retry is capped well below that.
const MAX_SYNC_RETRY_MS = 60 * 60_000;
const syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
const syncInFlight = new Set<string>();
const syncRerun = new Set<string>();

/** Ask for the ticket's mirror post to be brought in line with its current status/priority. Returns
 *  immediately; bursts collapse into a single sync. Safe to call from any hot path. */
export function requestMirrorSync(tenantId: string, ticketId: string, delayMs = SYNC_DEBOUNCE_MS): void {
  const key = `${tenantId}:${ticketId}`;
  const pending = syncTimers.get(key);
  if (pending) clearTimeout(pending);
  const timer = setTimeout(() => {
    syncTimers.delete(key);
    void runMirrorSync(tenantId, ticketId, key);
  }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
  syncTimers.set(key, timer);
}

async function runMirrorSync(tenantId: string, ticketId: string, key: string): Promise<void> {
  if (syncInFlight.has(key)) {
    syncRerun.add(key); // one follow-up after the current run settles picks up the latest state
    return;
  }
  syncInFlight.add(key);
  const slow = setTimeout(() => {
    try { console.warn(`[discord-sync] still syncing ticket ${ticketId} after ${SYNC_SLOW_WARN_MS / 1000}s (Discord rate limit?)`); } catch { /* noop */ }
  }, SYNC_SLOW_WARN_MS);
  if (typeof slow.unref === "function") slow.unref();
  try {
    await syncMirrorState(tenantId, ticketId);
  } catch (e) {
    try { console.warn(`[discord-sync] ticket ${ticketId}: ${(e as Error)?.message ?? String(e)}`); } catch { /* noop */ }
  } finally {
    clearTimeout(slow);
    syncInFlight.delete(key);
    if (syncRerun.delete(key)) requestMirrorSync(tenantId, ticketId);
  }
}

/** Run every requested-but-not-yet-started sync now and wait for it (tests; graceful shutdown). */
export async function flushMirrorSyncs(): Promise<void> {
  const pending = [...syncTimers.entries()];
  for (const [key, timer] of pending) {
    clearTimeout(timer);
    syncTimers.delete(key);
    const [tenantId, ticketId] = key.split(":");
    await runMirrorSync(tenantId, ticketId, key);
  }
}

/** Re-apply forum tags from the ticket's current status/priority; archive on closed or spam, unarchive
 *  otherwise (D4 lifecycle). Idempotent (no-op edits are skipped by the transport). Prefer
 *  requestMirrorSync() on hot paths — this performs the Discord edits and can wait on rate limits. */
export async function syncMirrorState(tenantId: string, ticketId: string): Promise<void> {
  const mirror = await getTicketMirror(tenantId, ticketId);
  if (!mirror) return;
  const tp = transport();
  if (!tp) return;
  const t = await loadTicketBrief(tenantId, ticketId);
  if (!t) return;
  const ctx = { tenantId, ticketId, threadId: mirror.post_thread_id };
  const tag = await closeAction("tag", ctx, () => tp.applyTags(mirror.post_thread_id, mirrorTagNames(t)));
  const archive = await closeAction("archive", ctx, () => tp.setArchived(mirror.post_thread_id, t.status === "closed" || t.spam));
  // discord.js fails fast on a long rate limit, so try again once it lifts.
  const retryAfterMs = Math.max(tag.retryAfterMs ?? 0, archive.retryAfterMs ?? 0);
  if (retryAfterMs > 0) requestMirrorSync(tenantId, ticketId, Math.min(retryAfterMs, MAX_SYNC_RETRY_MS));
}

/** Discord "you lack the permission" signals — Missing Permissions (50013) / Missing Access (50001).
 *  A close action that fails this way is almost always the bot missing "Manage Posts" on the forum. */
function isMissingPerms(e: unknown): boolean {
  const code = (e as { code?: number | string } | null)?.code;
  return code === 50013 || code === 50001 || /missing (permission|access)/i.test((e as Error)?.message ?? "");
}

/** Run one forum close action (tag/archive/lock) and — unlike the old `.catch(() => {})` — LOG the
 *  real Discord error instead of hiding it, and flag a permission refusal so the caller can post a
 *  single actionable notice. This is why closes looked "half-done": the notice posted, the archive
 *  silently 50013'd. Returns whether it succeeded and whether it failed on a missing permission. */
async function closeAction(
  action: "tag" | "archive" | "lock",
  ctx: { tenantId: string; ticketId: string; threadId: string },
  fn: () => Promise<unknown>,
): Promise<{ ok: boolean; missingPerms: boolean; retryAfterMs?: number }> {
  try {
    const out = await fn();
    // The transport reports "couldn't reach the thread" as `false` rather than throwing — that used to
    // count as success. (Tags return false when the forum has no matching tags; that's not a failure.)
    if (out === false && action !== "tag") {
      console.warn(`[discord-close] ${action} not applied tenant=${ctx.tenantId} ticket=${ctx.ticketId} thread=${ctx.threadId} (thread unreachable)`);
      return { ok: false, missingPerms: false };
    }
    return { ok: true, missingPerms: false };
  } catch (e) {
    const missingPerms = isMissingPerms(e);
    console.warn(
      `[discord-close] ${action} failed tenant=${ctx.tenantId} ticket=${ctx.ticketId} thread=${ctx.threadId} missingPerms=${missingPerms}: ${(e as Error)?.message ?? String(e)}`,
    );
    const retryAfterMs = e instanceof RateLimitError ? rateLimitWaitMs(e) : undefined;
    return { ok: false, missingPerms, retryAfterMs };
  }
}

/** The one-line note we drop into the post when a close action was refused for lack of permission —
 *  turns an invisible failure into something the team can act on. */
const MANAGE_POSTS_HINT =
  "⚠️ I marked this resolved in Noola, but couldn't archive/tag the post here — the Noola bot needs the **Manage Posts** permission in this forum (Server Settings → this forum → Permissions → the Noola bot's role → enable *Manage Posts*).";

/**
 * Fired on `ticket.closed` (via the domain-event seam). Makes a close VISIBLE in Discord instead of a
 * silent archive:
 *  - MIRRORED ticket: post a "✅ Resolved" notice into the forum post, then re-sync tags/archive.
 *  - Discord-ORIGIN (intake) ticket closed IN NOOLA: reflect the close onto the origin thread (post a
 *    notice + archive it). A later customer message reopens it via the ingest upsert.
 * Skipped for the origin thread when the close came FROM Discord (source='discord') — the thread is
 * already archived/locked there and re-posting would echo. Best-effort throughout.
 */
const THREAD_STATE_CLOSE_REASONS = new Set(["discord_archived", "discord_locked", "discord_solved_tag", "discord_thread_deleted"]);

export async function onTicketClosed(
  tenantId: string,
  ticketId: string,
  opts: { source?: string | null; closeReason?: string | null; agentName?: string | null } = {},
): Promise<void> {
  const mirror = await getTicketMirror(tenantId, ticketId);
  if (mirror) {
    const tp = transport();
    if (tp) {
      const by = opts.agentName ? ` by ${opts.agentName}` : "";
      await tp.postToThread(mirror.post_thread_id, `✅ **Resolved**${by} — closed in Noola.`).catch(() => {});
      // Reflect the close onto the post (tag + archive), surfacing any permission refusal — the bot
      // OWNS mirror posts, so this should normally succeed; when it doesn't, say why in the post.
      const t = await loadTicketBrief(tenantId, ticketId);
      const ctx = { tenantId, ticketId, threadId: mirror.post_thread_id };
      let missingPerms = false;
      if (t) missingPerms = (await closeAction("tag", ctx, () => tp.applyTags(mirror.post_thread_id, mirrorTagNames(t)))).missingPerms || missingPerms;
      missingPerms = (await closeAction("archive", ctx, () => tp.setArchived(mirror.post_thread_id, true))).missingPerms || missingPerms;
      if (missingPerms) await tp.postToThread(mirror.post_thread_id, MANAGE_POSTS_HINT).catch(() => {});
    }
    return;
  }
  // A close that began on Discord only needs no write-back when the thread ITSELF already shows it
  // (archived / locked / solved-tagged / deleted). A teammate's ✅ reaction or a deleted last message
  // leaves the thread open — skipping those (the old blanket `source === 'discord'` check) meant the
  // ticket closed in Noola while the thread stayed open with no notice, tag or archive.
  if (opts.source === "discord" && THREAD_STATE_CLOSE_REASONS.has(opts.closeReason ?? "")) return;
  await archiveIntakeThreadOnClose(tenantId, ticketId, opts.agentName ?? null);
}

/** Reflect a Noola-side close of a Discord-origin (intake) ticket back onto its origin thread:
 *  a "resolved" notice + archive. A customer reply reopens the thread's ticket (ingest upsert). */
/** Discord-side "solved" signals — a forum tag whose name matches marks a post resolved. */
const SOLVED_TAG_RE = /solv|resolv|clos|done|complete|answered|fixed/i;

async function archiveIntakeThreadOnClose(tenantId: string, ticketId: string, agentName: string | null): Promise<void> {
  const t = await withTenant(tenantId, (c) =>
    c.query(
      "SELECT external_thread_id, external_parent_id, external_guild_id FROM tickets WHERE id = $1 AND channel_type = 'discord' AND external_thread_id IS NOT NULL",
      [ticketId],
    ),
  );
  if (!t.rowCount) return;
  const threadId = t.rows[0].external_thread_id as string;
  const extParent = t.rows[0].external_parent_id as string | null;
  const extGuild = t.rows[0].external_guild_id as string | null;
  const tp = transport();
  if (!tp) return;

  // Idempotency: if the origin thread is ALREADY archived, a close was already reflected here (e.g.
  // it was closed on Discord and that close never synced back to Noola, so Noola only now fires its
  // own close). Re-posting the "Marked resolved" notice + re-archiving would spam an already-resolved
  // thread — and posting even re-activates it first. Skip entirely. Best-effort: only a definite
  // `true` short-circuits; null/undefined (unknown, or a transport without the probe) falls through
  // to today's behavior so we never SILENTLY drop a real close notice.
  if ((await tp.threadArchived?.(threadId)) === true) return;

  const by = agentName ? ` by ${agentName}` : "";

  // Per-forum close config (the origin forum binding, if any): a chosen close_tag, whether to
  // archive, whether to lock. Relay-scoped table — matched by the thread's parent forum + guild.
  // No binding row → keep today's behavior (auto-detect Solved tag + archive, no lock).
  let closeTag: string | null = null;
  let closeArchive = true;
  let closeLock = false;
  if (extGuild && extParent) {
    const b = await relayPool
      .query(
        "SELECT close_tag, close_archive, close_lock FROM discord_channel_bindings WHERE guild_id = $1 AND channel_id = $2",
        [extGuild, extParent],
      )
      .catch(() => null);
    if (b?.rowCount) {
      closeTag = (b.rows[0].close_tag as string | null) ?? null;
      closeArchive = (b.rows[0].close_archive as boolean) !== false;
      closeLock = (b.rows[0].close_lock as boolean) === true;
    }
  }

  const ctx = { tenantId, ticketId, threadId };
  let missingPerms = false;

  // TAG: an explicit per-binding close tag wins; otherwise auto-detect the forum's own
  // "Solved/Resolved/Closed"-style tag. Needs Manage Posts on the forum — surfaced below if refused.
  if (closeTag) {
    missingPerms = (await closeAction("tag", ctx, () => tp.applyTags(threadId, [closeTag]))).missingPerms || missingPerms;
  } else {
    const tagNames = (await tp.forumTagNames?.(threadId).catch(() => [])) ?? [];
    const solved = tagNames.find((n) => SOLVED_TAG_RE.test(n));
    if (solved) missingPerms = (await closeAction("tag", ctx, () => tp.applyTags(threadId, [solved]))).missingPerms || missingPerms;
  }

  // Always post the visible "resolved" notice.
  await tp.postToThread(threadId, `✅ Marked resolved${by}. Reply here if you still need help.`).catch(() => {});

  // ARCHIVE (default on) LAST — posting a message re-activates the thread.
  if (closeArchive) missingPerms = (await closeAction("archive", ctx, () => tp.setArchived(threadId, true))).missingPerms || missingPerms;
  // LOCK (default off) after archive — a locked thread can't be replied to (harder to reopen).
  if (closeLock) missingPerms = (await closeAction("lock", ctx, () => tp.setLocked ? tp.setLocked(threadId, true) : Promise.resolve())).missingPerms || missingPerms;

  // A permission refusal is otherwise invisible — tell the team exactly what to grant.
  if (missingPerms) await tp.postToThread(threadId, MANAGE_POSTS_HINT).catch(() => {});
}

/**
 * Fired when a conversation is marked as spam — from the web Mark-as-spam route OR the 🚫 mirror
 * reaction, both via markConversationSpam. Gives spam the SAME Discord visibility + close treatment a
 * resolved ticket gets: post a "🚫 Marked as spam" notice into the forum post, then archive it, so a
 * spammed conversation doesn't linger as an open ops-mirror thread. Notice FIRST (posting re-activates
 * an archived thread), archive LAST. Best-effort — no-op when the ticket isn't mirrored or the
 * transport is down; a permission refusal on archive surfaces the Manage-Posts hint.
 */
export async function onConversationSpam(
  tenantId: string,
  ticketId: string,
  opts: { actorId?: string | null; blocked?: boolean } = {},
): Promise<void> {
  const mirror = await getTicketMirror(tenantId, ticketId).catch(() => null);
  if (!mirror) return;
  const tp = transport();
  if (!tp) return;
  const actorName = opts.actorId ? await teammateName(tenantId, opts.actorId).catch(() => null) : null;
  const by = actorName ? ` by ${actorName}` : "";
  const blockNote = opts.blocked ? " The sender was blocked." : "";
  await tp.postToThread(mirror.post_thread_id, `🚫 **Marked as spam**${by} — hidden in Noola.${blockNote}`).catch(() => {});
  const ctx = { tenantId, ticketId, threadId: mirror.post_thread_id };
  const t = await loadTicketBrief(tenantId, ticketId).catch(() => null);
  if (t) await closeAction("tag", ctx, () => tp.applyTags(mirror.post_thread_id, mirrorTagNames(t)));
  const { missingPerms } = await closeAction("archive", ctx, () => tp.setArchived(mirror.post_thread_id, true));
  if (missingPerms) await tp.postToThread(mirror.post_thread_id, MANAGE_POSTS_HINT).catch(() => {});
}

/** Reverse of onConversationSpam: a conversation restored from spam reopens its mirror post — un-archive
 *  it and post a "restored" notice, so the team sees it back in the forum. The sync then puts the status tag back. Best-effort. */
export async function onConversationUnspam(tenantId: string, ticketId: string): Promise<void> {
  const mirror = await getTicketMirror(tenantId, ticketId).catch(() => null);
  if (!mirror) return;
  const tp = transport();
  if (!tp) return;
  const ctx = { tenantId, ticketId, threadId: mirror.post_thread_id };
  await closeAction("archive", ctx, () => tp.setArchived(mirror.post_thread_id, false));
  await tp.postToThread(mirror.post_thread_id, "♻️ **Restored from spam** — back in Noola.").catch(() => {});
  requestMirrorSync(tenantId, ticketId);
}

// ── D3: forum post → ticket (note by default, 📤 promotes to reply) ───────────

export interface MirrorPostMessage {
  guildId: string;
  threadId: string | null;
  discordMessageId: string;
  authorId: string;
  authorDisplayName: string | null;
  content: string;
  /** The people that the message pings, by Discord id, with the name that the text shows for each. */
  mentions?: { id: string; name: string | null }[];
  roleIds: string[];
  attachments?: { url: string; filename: string; contentType: string; size: number }[];
  isBotOrWebhook: boolean;
}

/**
 * Gateway seam: a MessageCreate that lands in a mirror post thread is handled HERE and never
 * reaches the customer-channel ingest (a mirror forum must not double as a customer channel).
 * Returns {handled:false} for non-mirror threads so the gateway falls through to the normal path.
 * A human message → internal note on the ticket + a ticket_mirror_messages row (the promotion
 * ledger). Bot/webhook messages (our own relays) are swallowed — the echo-guard.
 */
export async function handleMirrorPostMessage(m: MirrorPostMessage): Promise<{ handled: boolean; noteId?: string }> {
  if (!m.threadId) return { handled: false };
  const mirror = await mirrorByThread(m.threadId);
  if (!mirror) return { handled: false };
  if (m.isBotOrWebhook) return { handled: true }; // our relays / other bots: never notes, never ingest
  const body = (m.content ?? "").trim();
  const attachments = m.attachments ?? [];
  if (!body && attachments.length === 0) return { handled: true };
  // A message seen again (a backfill re-reads the end of the previous leader's watch) already has its note.
  const seen = await relayPool.query("SELECT 1 FROM ticket_mirror_messages WHERE discord_message_id = $1", [m.discordMessageId]);
  if (seen.rowCount) return { handled: true };
  // An attachment-only message (screenshot, no text) still becomes a note — label it with the file
  // name(s) so the note isn't blank; the file itself attaches below.
  const fileLabel = attachments.map((a) => a.filename).join(", ") || "(attachment)";
  // The ledger keeps the Discord text as written, because a 📤 promote may send it back to a Discord customer.
  const ledgerBody = body || fileLabel;
  const noteBody = discordTokensToText(body) || fileLabel;

  const binding = mirror.binding_id ? await loadBinding(mirror.binding_id) : null;
  // Resolve the Discord author to a Noola seat ONCE — reused to attribute the note AND gate promotion.
  const agentId = await resolveTeammate(mirror.tenant_id, m.authorId);
  // SECURITY: an UNSET responder role must NOT mean "the whole server is staff" — otherwise any
  // server member's message could later be promoted to the customer or triage the ticket. Require the
  // configured responder role OR an explicit teammate mark (agent_channel_identities).
  const isResponder = binding?.responder_role_id
    ? m.roleIds.includes(binding.responder_role_id) || Boolean(agentId)
    : Boolean(agentId);

  // Attribute the note to the resolved Noola user: author_id links it to their seat, and the name is
  // their real Noola name — not just the Discord display handle (fixes "it's not aware it's me").
  const seatName = agentId ? await teammateName(mirror.tenant_id, agentId) : null;
  const name = seatName || m.authorDisplayName || "Discord teammate";
  // A ping names a teammate by their linked Discord id. Without a link, only one unlinked member with that exact full name matches.
  const mentionIds: string[] = [];
  for (const p of m.mentions ?? []) {
    const seat = (await resolveTeammate(mirror.tenant_id, p.id).catch(() => null))
      ?? (p.name ? await unlinkedTeammateByName(mirror.tenant_id, p.name).catch(() => null) : null);
    if (seat) mentionIds.push(seat);
  }
  const note = await addNote(mirror.tenant_id, mirror.ticket_id, {
    authorId: agentId ?? null,
    authorName: `${name} (Discord)`,
    body: noteBody,
    mentionIds,
    parseMentions: false,
  }).catch(() => null);
  // Carry any Discord attachments onto the note (best-effort, post-insert) so a screenshot posted in
  // the mirror thread is visible on the ticket instead of being silently dropped.
  if (note?.id && attachments.length) {
    await persistInboundNoteAttachments(mirror.tenant_id, mirror.ticket_id, note.id, attachments).catch(() => {});
  }

  await relayPool.query(
    `INSERT INTO ticket_mirror_messages
       (discord_message_id, tenant_id, ticket_id, post_thread_id, author_discord_id, author_display_name, is_responder, body, note_id, author_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (discord_message_id) DO NOTHING`,
    [m.discordMessageId, mirror.tenant_id, mirror.ticket_id, m.threadId, m.authorId, m.authorDisplayName, isResponder, ledgerBody, note?.id ?? null, agentId ?? null],
  );
  return { handled: true, noteId: note?.id };
}

export interface MirrorReaction {
  guildId: string;
  threadId: string;
  discordMessageId: string;
  reactorId: string;
  emoji: string;
  reactorRoleIds?: string[];
}

/** A removed reaction. `heldEmojis` reads the emoji that people still have on the message, which costs a Discord call. */
export interface MirrorUnreaction extends MirrorReaction {
  heldEmojis: () => Promise<string[]>;
}

/** Marked teammates pass regardless of Discord roles. Everyone else needs the binding's responder role, when it has one. */
async function reactorGate(
  mirror: MirrorRef,
  binding: MirrorBinding | null,
  r: MirrorReaction,
): Promise<{ allowed: boolean; agentId: string | null }> {
  const agentId = await resolveTeammate(mirror.tenant_id, r.reactorId);
  if (binding?.responder_role_id && !agentId) {
    const roles = r.reactorRoleIds ?? (await transport()?.memberRoleIds(r.guildId, r.reactorId).catch(() => [])) ?? [];
    if (!roles.includes(binding.responder_role_id)) return { allowed: false, agentId };
  }
  return { allowed: true, agentId };
}

/**
 * A reaction in a mirror post is a TRIAGE surface (the Slack-reaction-triage model, shared map):
 *  - 📤 (reserved) promotes a responder's message to a customer reply — exactly once
 *    (promoted_at claim), riding the EXISTING pipeline: ingestInbound(agent, origin
 *    'discord_mirror') → translate → channel-registry dispatch to the ticket's origin channel.
 *    Attribution: 'team' signs with the binding's attribution_name; 'collaborator' with the
 *    Discord display name.
 *  - any other mapped emoji (tenant's reaction-triage map, shared with Slack) applies its action
 *    to the underlying ticket: close / reopen / assign-to-me / snooze / unassign. Thread-scoped —
 *    reacting anywhere in the post (including the bot's starter message) triages the ticket.
 * Role-gate for both: the REACTOR must hold the responder role when one is set, OR be an
 * explicitly marked teammate (agent_channel_identities) — reacting is the action, so the gate
 * sits on the reactor. Unknown emoji are ignored.
 */
export async function handleMirrorReaction(
  r: MirrorReaction,
): Promise<{ promoted: boolean; action?: string; reason?: string }> {
  const mirror = await mirrorByThread(r.threadId);
  if (!mirror) return { promoted: false, reason: "not_mirror" };
  const binding = mirror.binding_id ? await loadBinding(mirror.binding_id) : null;
  const gate = await reactorGate(mirror, binding, r);
  if (!gate.allowed) return { promoted: false, reason: "not_responder" };
  const agentId = gate.agentId;

  if (canonicalEmojiName(r.emoji) !== "outbox_tray") {
    // Triage (close/reopen/snooze/assign/spam) acts on the WHOLE ticket, so only honor it on the post's
    // STARTER message (the OP) — in a Discord forum post the starter message id equals the thread id
    // (post_thread_id). Reacting ✅/👀/… on a mid-thread reply used to triage the ticket all the same,
    // so a checkmark on ANY message closed it; require the OP. (📤 promote is deliberately the opposite —
    // it targets a RESPONDER's message — so it lives past this gate, below.)
    if (r.discordMessageId !== mirror.post_thread_id) {
      return { promoted: false, reason: "not_starter_message" };
    }
    return applyMirrorTriage(mirror, r, agentId);
  }

  // 📤 on the bot's copy of a Noola note, an AI note among them, sends that note.
  const copy = await relayPool.query<{ tenant_id: string; note_id: string }>(
    "SELECT tenant_id, note_id FROM note_mirror_posts WHERE discord_message_id = $1",
    [r.discordMessageId],
  );
  if (copy.rowCount) {
    const { sendNoteToCustomer } = await import("./note-actions.js");
    const c = copy.rows[0];
    const name = (agentId ? await teammateName(c.tenant_id, agentId) : null) ?? binding?.attribution_name ?? "Support";
    const out = await sendNoteToCustomer(c.tenant_id, c.note_id, { userId: agentId, name, email: null }, {
      discordCopy: { threadId: r.threadId, discordMessageId: r.discordMessageId },
    });
    return out.status === "sent" ? { promoted: true } : { promoted: false, reason: out.status };
  }

  const out = await promoteClaim(r, binding, agentId, { requireResponder: true, sendNow: false });
  return out === "sent" ? { promoted: true } : { promoted: false, reason: out };
}

/** Sends a note that a teammate wrote in Discord, as the 📤 on their message would. */
export async function promoteMirrorNote(
  tenantId: string, noteId: string, actorSeatId: string | null, sendNow: boolean,
): Promise<"sent" | "scheduled" | "not_promotable"> {
  const led = await relayPool.query<{ discord_message_id: string; post_thread_id: string }>(
    "SELECT discord_message_id, post_thread_id FROM ticket_mirror_messages WHERE tenant_id = $1 AND note_id = $2",
    [tenantId, noteId],
  );
  if (!led.rowCount) return "not_promotable";
  const mirror = await mirrorByThread(led.rows[0].post_thread_id);
  const binding = mirror?.binding_id ? await loadBinding(mirror.binding_id) : null;
  // An agent who acts in Noola is already allowed to answer, whatever the Discord author's role.
  return promoteClaim(
    { threadId: led.rows[0].post_thread_id, discordMessageId: led.rows[0].discord_message_id },
    binding, actorSeatId, { requireResponder: false, sendNow },
  );
}

/**
 * Claims a mirror message for promotion and sends it, or holds it for the send delay.
 * The claim is atomic, so a second 📤 or click finds it taken.
 */
async function promoteClaim(
  r: { threadId: string; discordMessageId: string },
  binding: MirrorBinding | null,
  agentId: string | null,
  opts: { requireResponder: boolean; sendNow: boolean },
): Promise<"sent" | "scheduled" | "not_promotable"> {
  // Atomic promote claim — WHERE promoted_at IS NULL makes the double-react / two-reactors race safe.
  const claim = await relayPool.query(
    `UPDATE ticket_mirror_messages SET promoted_at = now()
      WHERE discord_message_id = $1 AND (is_responder OR NOT $2) AND promoted_at IS NULL
      RETURNING tenant_id, ticket_id, body, note_id, author_display_name, author_discord_id, author_user_id`,
    [r.discordMessageId, opts.requireResponder],
  );
  if (!claim.rowCount) return "not_promotable";
  const row = claim.rows[0] as {
    tenant_id: string; ticket_id: string; body: string; note_id: string | null;
    author_display_name: string | null; author_discord_id: string | null; author_user_id: string | null;
  };

  // Attribute by the AUTHOR of the promoted message (not the reactor): a marked teammate → their Noola
  // seat + real name + authorKind 'agent'; a genuinely seat-less responder stays 'community'. Falls
  // back to the stored author_user_id, then a fresh resolve, then the reactor's seat.
  const seatId =
    row.author_user_id ??
    (row.author_discord_id ? await resolveTeammate(row.tenant_id, row.author_discord_id) : null) ??
    agentId;
  const seatName = seatId ? await teammateName(row.tenant_id, seatId) : null;
  const attribution =
    binding?.attribution_mode === "collaborator"
      ? seatName ?? row.author_display_name
      : binding?.attribution_name ?? seatName ?? null;

  const delay = opts.sendNow ? 0 : await getSendDelay(row.tenant_id);
  if (delay > 0) {
    await scheduleReply(
      row.tenant_id,
      {
        ticketId: row.ticket_id,
        body: discordTokensToText(row.body),
        author: { userId: seatId ?? null, name: attribution ?? row.author_display_name ?? "Support", email: null },
        request: { attribution },
        source: "discord_promote",
        discordMessageId: r.discordMessageId,
      },
      delay,
    );
    await setPendingReaction(row.tenant_id, row.ticket_id, r, true);
    return "scheduled";
  }
  await sendPromotedMessage({
    tenantId: row.tenant_id, ticketId: row.ticket_id, discordMessageId: r.discordMessageId, threadId: r.threadId,
    body: row.body, noteId: row.note_id, seatId, attribution, authorDisplayName: row.author_display_name,
  });
  return "sent";
}

interface PromotedMessage {
  tenantId: string;
  ticketId: string;
  discordMessageId: string;
  threadId: string;
  /** The Discord message as written, with its emoji and timestamp tokens. */
  body: string;
  noteId: string | null;
  seatId: string | null;
  attribution: string | null;
  authorDisplayName: string | null;
}

/** Records a promoted Discord message as the customer reply and sends it to the ticket's channel. */
async function sendPromotedMessage(p: PromotedMessage): Promise<{ messageId: string; delivered: boolean; reason?: string; replay?: boolean }> {
  const { seatId, attribution } = p;
  const readable = discordTokensToText(p.body);
  const idempotencyKey = `discord-mirror-promote:${p.discordMessageId}`;
  // The translation is stored with the reply, so the widget shows the customer the translated text. A repeated send isn't translated again.
  const repeated = await withTenant(p.tenantId, (c) => c.query("SELECT 1 FROM messages WHERE idempotency_key = $1", [idempotencyKey]))
    .then((r) => (r.rowCount ?? 0) > 0);
  const translated = repeated ? null : await translateOutboundReply(p.tenantId, p.ticketId, readable);
  const result = await ingestInbound({
    tenantId: p.tenantId,
    ticketId: p.ticketId,
    body: readable,
    meta: translated?.meta ?? undefined,
    authorType: "agent",
    authorKind: seatId ? "agent" : "community",
    authorId: seatId ?? null,
    authorExternalName: attribution ?? p.authorDisplayName ?? "Support",
    origin: "discord_mirror",
    idempotencyKey,
  });
  await settlePromotedMessage(p.tenantId, p.ticketId, p.discordMessageId, p.threadId, p.noteId, result.messageId);
  // A retry after a crash finds the reply recorded, and it may already have reached the customer.
  if (result.replay) return { messageId: result.messageId, delivered: true, replay: true };

  // A human promoted this Discord message to a customer reply — stand the assistant down on the ticket
  // so ambient autoreply doesn't talk over the human (matches the console reply path). Idempotent.
  await withTenant(p.tenantId, async (c) => {
    await c.query("UPDATE tickets SET assistant_enabled = false WHERE id = $1 AND assistant_enabled", [result.ticketId]);
  }).catch(() => {});

  // Only Discord renders the custom emoji and timestamp tokens as written.
  const dispatchBody = translated && "translation" in (translated.meta ?? {}) ? translated.dispatchBody : result.channelType === "discord" ? p.body : readable;

  const driver = getChannelDriver(result.channelType);
  const out = driver?.dispatch
    ? await driver.dispatch(
        { tenantId: p.tenantId, channelType: result.channelType, externalChannelId: result.externalChannelId, subject: result.subject, ticketId: result.ticketId, messageId: result.messageId },
        dispatchBody,
        // Read receipt: embed the pixel keyed to THIS agent message so an email open stamps seen_at —
        // same as the web composer's reply route. Without it a promoted reply never shows "Seen".
        { agentName: attribution, seenMessageId: result.messageId },
      ).catch(() => ({ delivered: false as const, reason: "dispatch_error" }))
    : { delivered: false as const, reason: "no-driver" };

  // Widget/away fallback (parity with the web reply route): a widget reply has no outbound driver, so
  // if the customer isn't currently in the widget and we have their email, ALSO email the promoted
  // reply — otherwise an away customer never hears back until they reopen the widget. Best-effort.
  if (!out.delivered && (result.channelType === "widget" || out.reason === "no-driver")) {
    void notifyContactByEmailIfAway(p.tenantId, {
      ticketId: result.ticketId,
      subject: result.subject,
      body: dispatchBody,
      agentName: attribution,
      messageId: result.messageId,
    }).catch(() => {});
  }

  return { messageId: result.messageId, delivered: out.delivered, reason: out.delivered ? undefined : out.reason };
}

/**
 * Ties a recorded promote to its Discord message: links the reply, queues the ✅ and moves the note's files onto the reply.
 * Every step is idempotent, so a retry or a recovery after a crash can run it again.
 */
async function settlePromotedMessage(
  tenantId: string, ticketId: string, discordMessageId: string, threadId: string, noteId: string | null, messageId: string,
): Promise<void> {
  // Linked first, so a link preview that arrives from here on lands on the reply, not on the note that is removed below.
  await relayPool.query("UPDATE ticket_mirror_messages SET promoted_message_id = $2 WHERE discord_message_id = $1", [discordMessageId, messageId]);

  // Durable ✅ confirmation, enqueued as soon as the reply is RECORDED. It used to be the last step, so
  // any later failure (dispatch, bookkeeping) meant no ✅ — and promoted_at was already claimed, so the
  // teammate couldn't retry. The drainer retries until it lands.
  await enqueueRelay("react", tenantId, ticketId, `react:${discordMessageId}:${PROMOTED_EMOJI}`, {
    threadId,
    discordMessageId,
    emoji: PROMOTED_EMOJI,
  });

  // A promoted message BECOMES the customer reply, so move any attachments the original Discord message
  // carried from the internal note onto the reply (the widget + agent thread both render message
  // attachments), then drop the now-duplicate note. The promote's own message.created event makes the
  // web refetch messages + notes, so the reply appears with its image and the note disappears live.
  if (noteId) {
    await withTenant(tenantId, async (c) => {
      await c.query(
        "UPDATE message_attachments SET message_id = $1, note_id = NULL WHERE note_id = $2 AND ticket_id = $3",
        [messageId, noteId, ticketId],
      );
      await c.query("DELETE FROM ticket_notes WHERE id = $1", [noteId]);
    }).catch(() => {});
  }
}

/** Sends and releases the scheduled rows of 📤 promotes. */
export const promoteSource: ScheduledSource = {
  async deliver(scheduled) {
    const led = await relayPool.query<{ body: string; note_id: string | null; post_thread_id: string; author_display_name: string | null }>(
      "SELECT body, note_id, post_thread_id, author_display_name FROM ticket_mirror_messages WHERE discord_message_id = $1",
      [scheduled.discord_message_id],
    );
    if (!led.rowCount) throw new Error("promoted Discord message is gone");
    const m = led.rows[0];
    const sent = await sendPromotedMessage({
      tenantId: scheduled.tenant_id, ticketId: scheduled.ticket_id, discordMessageId: scheduled.discord_message_id!, threadId: m.post_thread_id,
      body: m.body, noteId: m.note_id, seatId: scheduled.author_id, attribution: scheduled.request.attribution ?? null,
      authorDisplayName: m.author_display_name,
    });
    await removePendingReaction(scheduled.tenant_id, scheduled.ticket_id, scheduled.discord_message_id!, m.post_thread_id);
    return { messageId: sent.messageId, replay: sent.replay };
  },
  async recovered(scheduled, messageId) {
    const led = await relayPool.query<{ note_id: string | null; post_thread_id: string }>(
      "SELECT note_id, post_thread_id FROM ticket_mirror_messages WHERE discord_message_id = $1",
      [scheduled.discord_message_id],
    );
    if (!led.rowCount) return;
    const m = led.rows[0];
    await settlePromotedMessage(scheduled.tenant_id, scheduled.ticket_id, scheduled.discord_message_id!, m.post_thread_id, m.note_id, messageId);
    await removePendingReaction(scheduled.tenant_id, scheduled.ticket_id, scheduled.discord_message_id!, m.post_thread_id);
  },
  // The message can be promoted again once its 📤 is added back.
  async release(scheduled) {
    const led = await relayPool.query<{ post_thread_id: string }>(
      `UPDATE ticket_mirror_messages SET promoted_at = NULL
        WHERE discord_message_id = $1 AND promoted_message_id IS NULL RETURNING post_thread_id`,
      [scheduled.discord_message_id],
    );
    if (led.rowCount) await removePendingReaction(scheduled.tenant_id, scheduled.ticket_id, scheduled.discord_message_id!, led.rows[0].post_thread_id);
  },
};

async function removePendingReaction(tenantId: string, ticketId: string, discordMessageId: string, threadId: string): Promise<void> {
  await setPendingReaction(tenantId, ticketId, { threadId, discordMessageId }, false);
}

/** Puts ⏳ on a Discord message while its send waits, or takes it off. */
export async function setPendingReaction(
  tenantId: string, ticketId: string, m: { threadId: string; discordMessageId: string }, on: boolean,
): Promise<void> {
  const key = `${on ? "react" : "unreact"}:${m.discordMessageId}:${PENDING_EMOJI}`;
  await enqueueRelay("react", tenantId, ticketId, key, {
    threadId: m.threadId, discordMessageId: m.discordMessageId, emoji: PENDING_EMOJI, ...(on ? {} : { remove: true }),
  }, { reapply: true });
}

/** The thread that holds the bot's copy of a note, or null once the copy is gone. */
export async function threadOfNoteCopy(discordMessageId: string): Promise<string | null> {
  const r = await relayPool.query<{ thread_id: string }>("SELECT thread_id FROM note_mirror_posts WHERE discord_message_id = $1", [discordMessageId]);
  return r.rows[0]?.thread_id ?? null;
}

/** Cancels a waiting 📤 promote when the last 📤 is removed from the message. */
export async function cancelPromoteOnUnreact(discordMessageId: string, emoji: string, remaining: number): Promise<boolean> {
  if (canonicalEmojiName(emoji) !== "outbox_tray" || remaining > 0) return false;
  // A teammate's promoted message, or the bot's copy of a Noola note that 📤 asked to send.
  const led = await relayPool.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM ticket_mirror_messages WHERE discord_message_id = $1 AND promoted_at IS NOT NULL AND promoted_message_id IS NULL
     UNION ALL
     SELECT tenant_id FROM note_mirror_posts WHERE discord_message_id = $1
     LIMIT 1`,
    [discordMessageId],
  );
  if (!led.rowCount) return false;
  const tenantId = led.rows[0].tenant_id;
  const open = await withTenant(tenantId, (c) =>
    c.query<{ id: string }>("SELECT id FROM scheduled_replies WHERE discord_message_id = $1 AND status = 'scheduled'", [discordMessageId]),
  );
  if (!open.rowCount) return false;
  return (await cancelScheduledReply(tenantId, open.rows[0].id)) !== null;
}

/**
 * Applies a Discord edit to the note that a teammate's message became. A message already sent to the
 * customer keeps the reply as it was sent.
 */
export async function syncMirrorEdit(discordMessageId: string, content: string): Promise<boolean> {
  const text = content.trim();
  if (!text) return false;
  // Discord also reports an update when it adds a link preview, and the text is then unchanged.
  const led = await relayPool.query<{ tenant_id: string; ticket_id: string; note_id: string }>(
    `UPDATE ticket_mirror_messages SET body = $2
      WHERE discord_message_id = $1 AND note_id IS NOT NULL AND promoted_message_id IS NULL AND body IS DISTINCT FROM $2
      RETURNING tenant_id, ticket_id, note_id`,
    [discordMessageId, text],
  );
  if (!led.rowCount) return false;
  const { tenant_id: tenantId, ticket_id: ticketId, note_id: noteId } = led.rows[0];
  await withTenant(tenantId, async (c) => {
    const r = await c.query("UPDATE ticket_notes SET body = $2, edited_at = now() WHERE id = $1", [noteId, discordTokensToText(text)]);
    if (r.rowCount) await emitTicketUpdated(c, tenantId, ticketId, { noteId, change: "edited" });
  });
  return true;
}

/**
 * Applies a Discord deletion. A teammate's message takes its note with it, and so does the bot's copy
 * of a Noola note. A message already sent to the customer leaves the reply alone.
 */
export async function syncMirrorDelete(discordMessageId: string): Promise<boolean> {
  const { purgeNote } = await import("./note-actions.js");
  const led = await relayPool.query<{ tenant_id: string; ticket_id: string; note_id: string | null }>(
    "DELETE FROM ticket_mirror_messages WHERE discord_message_id = $1 AND promoted_message_id IS NULL RETURNING tenant_id, ticket_id, note_id",
    [discordMessageId],
  );
  if (led.rowCount) {
    const { tenant_id: tenantId, ticket_id: ticketId, note_id: noteId } = led.rows[0];
    const waiting = await withTenant(tenantId, (c) =>
      c.query<{ id: string }>("SELECT id FROM scheduled_replies WHERE discord_message_id = $1 AND status = 'scheduled'", [discordMessageId]),
    );
    if (waiting.rowCount) await cancelScheduledReply(tenantId, waiting.rows[0].id);
    if (noteId) await purgeNote(tenantId, ticketId, noteId);
    return true;
  }
  const copy = await relayPool.query<{ tenant_id: string; ticket_id: string; note_id: string }>(
    "SELECT tenant_id, ticket_id, note_id FROM note_mirror_posts WHERE discord_message_id = $1",
    [discordMessageId],
  );
  if (!copy.rowCount) return false;
  await purgeNote(copy.rows[0].tenant_id, copy.rows[0].ticket_id, copy.rows[0].note_id);
  return true;
}

/** Default snooze horizon for a reaction (no duration channel on an emoji): 1 day. */
function snoozeUntil(): string {
  return new Date(Date.now() + 86_400_000).toISOString();
}

/**
 * Apply a mapped triage action to the mirrored ticket. Gate already passed in the caller. The
 * mutation rides the same core engine as Slack triage (setTicketStatus/snoozeTicket/assignTicket);
 * close emits ticket.closed so seeded automations (CSAT survey, …) behave like any other close.
 * Confirms with a 🆗 react + forum tag/archive re-sync. Idempotent — re-reacting re-applies the
 * same state.
 */
async function applyMirrorTriage(
  mirror: MirrorRef,
  r: MirrorReaction,
  agentId: string | null,
): Promise<{ promoted: boolean; action?: string; reason?: string }> {
  const map = await getReactionMap(mirror.tenant_id);
  const action = map[canonicalEmojiName(r.emoji)];
  if (!action) return { promoted: false, reason: "unmapped_emoji" };
  const { tenant_id: tenantId, ticket_id: ticketId } = mirror;

  switch (action) {
    case "close": {
      // onlyIfChanged: a re-delivered or repeated ✅ must not re-post "Resolved" or re-send CSAT.
      const closed = await setTicketStatus(tenantId, ticketId, "closed", { onlyIfChanged: true });
      if (closed) {
        // Mirror the web /tickets/:id/close route EXACTLY so a reaction-close isn't a half-close:
        //  - index the resolved thread as a knowledge source (the old reaction path skipped this), and
        //  - emit ticket.closed WITH the reactor's name so onTicketClosed posts "✅ Resolved by X"
        //    (attribution was lost before → a bare, unattributed close) and CSAT/seeded automations fire.
        const actorName = agentId ? await teammateName(tenantId, agentId) : null;
        void import("./threads.js")
          .then((m) => m.indexResolvedThread(tenantId, ticketId))
          .catch(() => {});
        void import("./automations.js")
          .then((m) => m.emitDomainEvent(tenantId, "ticket.closed", { ticketId, actorName }))
          .catch(() => {});
      }
      break;
    }
    case "reopen":
      await setTicketStatus(tenantId, ticketId, "open", { onlyIfChanged: true });
      break;
    case "snooze":
      await snoozeTicket(tenantId, ticketId, snoozeUntil());
      break;
    case "assign_me":
      if (!agentId) {
        await transport()
          ?.postToThread(
            mirror.post_thread_id,
            "⚠️ Couldn't match your Discord account to a teammate — add your Discord ID in Settings → Members, then react again.",
          )
          .catch(() => {});
        return { promoted: false, action, reason: "no_seat" };
      }
      // First 👀 claims the ticket (assignee); anyone reacting AFTER it's already assigned to someone
      // else is looped in as a PARTICIPANT instead of silently stealing the assignment. Re-reacting as
      // the current assignee is a no-op. There's one assignee_id — this is not multi-assignee.
      {
        const current = await withTenant(tenantId, async (c) => {
          const r = await c.query("SELECT assignee_id FROM tickets WHERE id = $1", [ticketId]);
          return r.rowCount ? ((r.rows[0].assignee_id as string | null) ?? null) : null;
        });
        if (!current) {
          await assignTicket(tenantId, ticketId, agentId);
        } else if (current !== agentId) {
          await addParticipant(tenantId, ticketId, agentId).catch(() => null);
        }
      }
      break;
    case "unassign":
      await assignTicket(tenantId, ticketId, null);
      break;
    case "spam":
      // 🚫 from the mirror = the same "Mark as spam" as the web: hide the ticket, block the sender,
      // drop the lead (defaults on). Reversible from the web Spam view. Attributed to the reactor.
      // markConversationSpam already posts the spam notice, tags and archives THIS post, so a sync
      // from here would only repeat those edits.
      // Ack FIRST: markConversationSpam archives this post, and Discord refuses reactions on an archived
      // thread (the old order silently lost the 🆗).
      await enqueueTriageAck(mirror, r.discordMessageId);
      await markConversationSpam(tenantId, ticketId, { block: true, dropLead: true, actorId: agentId });
      return { promoted: false, action };
    default:
      // 'note'/'priority' need a value an emoji can't carry — Slack-only kinds, ignored here.
      return { promoted: false, action, reason: "unsupported_action" };
  }

  // Ack FIRST, durably. The 🆗 used to be sent inline AFTER an awaited forum sync: the sync archived the
  // post on a close (Discord then rejects the reaction, and the failure was swallowed) or sat behind
  // Discord's thread-edit rate limit — the "changed in Noola, not marked on Discord" reports. It now goes
  // through the relay outbox (retried; the transport handles archived threads).
  await enqueueTriageAck(mirror, r.discordMessageId);
  // A close is reflected by onTicketClosed (notice + tags + archive); a second concurrent sync from here
  // raced it. Everything else just requests a (coalesced) sync.
  if (action !== "close") requestMirrorSync(tenantId, ticketId);
  return { promoted: false, action };
}

/** Durably add the bot's 🆗 acknowledgment to a triaged message, or take it off. Re-applies on every
 *  triage (a finished ack row is reset to pending) — adding a reaction that's already there is a Discord no-op. */
async function enqueueTriageAck(mirror: MirrorRef, discordMessageId: string, on = true): Promise<void> {
  // A pending row for the opposite change is marked as delivered, so a quick click and unclick can't deliver out of order.
  await relayPool
    .query(
      `UPDATE discord_relay_outbox SET status = 'delivered', delivered_at = now(), last_error = 'superseded', updated_at = now()
        WHERE dedupe_key = $1 AND status = 'pending'`,
      [`${on ? "unreact" : "react"}:${discordMessageId}:${TRIAGED_EMOJI}`],
    )
    .catch(() => {});
  await enqueueRelay(
    "react",
    mirror.tenant_id,
    mirror.ticket_id,
    `${on ? "react" : "unreact"}:${discordMessageId}:${TRIAGED_EMOJI}`,
    { threadId: mirror.post_thread_id, discordMessageId, emoji: TRIAGED_EMOJI, ...(on ? {} : { remove: true }) },
    { reapply: true },
  );
}

/**
 * Undoes a triage reaction that someone removed from the post's starter message.
 * Removing 👀 unassigns the reactor if they still hold the ticket, and removing the last 💤 unsnoozes it.
 * Other actions stay one-way. The bot removes its 🆗 once nobody has a reaction that triggers an action.
 */
export async function handleMirrorUnreaction(r: MirrorUnreaction): Promise<{ action?: string; reason?: string; undone?: boolean }> {
  const mirror = await mirrorByThread(r.threadId);
  if (!mirror) return { reason: "not_mirror" };
  if (r.discordMessageId !== mirror.post_thread_id) return { reason: "not_starter_message" };
  const map = await getReactionMap(mirror.tenant_id);
  const action = map[canonicalEmojiName(r.emoji)];
  if (!action) return { reason: "unmapped_emoji" };
  const binding = mirror.binding_id ? await loadBinding(mirror.binding_id) : null;
  const gate = await reactorGate(mirror, binding, r);
  if (!gate.allowed) return { reason: "not_responder" };

  const { tenant_id: tenantId, ticket_id: ticketId } = mirror;
  let changed = false;
  if (action === "assign_me" && gate.agentId) {
    changed = await withTenant(tenantId, async (c) =>
      ((await c.query("UPDATE tickets SET assignee_id = NULL, updated_at = now() WHERE id = $1 AND assignee_id = $2", [ticketId, gate.agentId])).rowCount ?? 0) > 0,
    );
  }
  // If Discord can't say which reactions are left, the snooze and the 🆗 stay.
  const held = await r.heldEmojis().catch(() => null);
  if (held) {
    const heldActions = new Set(held.map((e) => map[canonicalEmojiName(e)]).filter(Boolean));
    if (action === "snooze" && !heldActions.has("snooze")) {
      changed = await withTenant(tenantId, async (c) =>
        ((await c.query("UPDATE tickets SET snoozed_until = NULL, updated_at = now() WHERE id = $1 AND snoozed_until IS NOT NULL", [ticketId])).rowCount ?? 0) > 0,
      );
    }
    if (!heldActions.size) await enqueueTriageAck(mirror, r.discordMessageId, false);
  }
  if (changed) requestMirrorSync(tenantId, ticketId);
  return { action, undone: changed };
}
