import { keepMailReport } from "../src/automated-email.js";
import pg from "pg";
import { relayPool, withTenant } from "@repo/db";
import {
  setMirrorTransportForTests, replaceMirrorBindings, listMirrorBindings,
  evaluateAutoMirror, pushTicketToDiscord, getTicketMirror, mirrorByThread, mirrorUrl,
  matchesMirrorFilter, relayTicketMessage, syncMirrorState,
  handleMirrorPostMessage, handleMirrorReaction, handleMirrorUnreaction, PROMOTE_EMOJI, cancelPromoteOnUnreact,
  onConversationSpam, onConversationUnspam,
  flushMirrorSyncs,
} from "../src/discord-mirror.js";
import { drainDiscordRelay } from "../src/discord-relay-outbox.js";
import { markConversationSpam, unmarkConversationSpam } from "../src/spam.js";
import type { MirrorTransport } from "../src/discord-gateway.js";
import { followUpIngest, ingestInbound, storeThenFollowUp, type IngestInput } from "../src/ingest.js";
import { persistBufferAttachments } from "../src/attachments.js";
import { splitForDiscord } from "../src/channels/format.js";
import { handleMessageEmbeds } from "../src/discord.js";
import { cancelScheduledReply, drainScheduledReplies, getSendDelay, sendScheduledReplyNow, setSendDelay } from "../src/scheduled-replies.js";
import { addNote, listNotes, matchMentions } from "../src/notes.js";
import { editNote, removeNote, sendNoteToCustomer } from "../src/note-actions.js";
import { createAttachment, claimNoteAttachments } from "../src/attachments.js";
import { putBuffer } from "../src/storage.js";
import { relayNoteToMirror, syncMirrorDelete, syncMirrorEdit } from "../src/discord-mirror.js";

// Discord forum ops-mirror gate (PILOT-AND-DISCORD-PLAN D1-D4): binding filter → forum post,
// manual push, timeline relay into the post, note-by-default responder messages, 📤 promote-to-
// reply with the role gate + single-promotion claim, lifecycle tag/archive sync, echo-guard —
// all against a mock transport (no live gateway). Data is MIRTEST/mirtest- prefixed.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const GUILD = "MIRTEST-guild";
const FORUM = "mirtest-forum-1";
const ROLE = "mirtest-responder-role";

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` — got: ${JSON.stringify(got)}` : ""}`); }
}

// ── Mock transport: records every call, mints deterministic thread ids ────────
interface Call { fn: string; args: unknown[] }
const calls: Call[] = [];
let threadSeq = 0;
const archived = new Map<string, boolean>();
const appliedTags = new Map<string, string[]>();
let copySeq = 0;
let deleteResult: "deleted" | "forbidden" | "failed" = "deleted";
let forumIncomplete = false;
const mock: MirrorTransport = {
  async listForums() { return [{ id: FORUM, name: "support-tickets" }]; },
  async listRoles() { return [{ id: ROLE, name: "Noola Responder" }]; },
  async listTextChannels() { return []; },
  async createMessageThread() { return null; },
  async createForumPost(forumChannelId, name, content, tagNames, files, opts) {
    const pieces = Array.isArray(content) ? content : [content];
    calls.push({ fn: "createForumPost", args: [forumChannelId, name, pieces.join("\n"), tagNames, files, pieces, opts] });
    const threadId = `mirtest-thread-${++threadSeq}`;
    appliedTags.set(threadId, tagNames);
    return { threadId, complete: !forumIncomplete };
  },
  async postToThread(threadId, content, files, _mentions, opts) {
    const pieces = Array.isArray(content) ? content : splitForDiscord(content, 2000);
    calls.push({ fn: "postToThread", args: [threadId, pieces.join("\n"), files, pieces, opts] });
    opts?.onPosted?.(pieces.map(() => `mirtest-copy-${++copySeq}`));
    return true;
  },
  async editInThread(threadId, messageId, content) {
    calls.push({ fn: "editInThread", args: [threadId, messageId, content] });
    return "edited";
  },
  async deleteInThread(threadId, messageId) {
    calls.push({ fn: "deleteInThread", args: [threadId, messageId] });
    return deleteResult;
  },
  async setArchived(threadId, a) {
    calls.push({ fn: "setArchived", args: [threadId, a] });
    archived.set(threadId, a);
    return true;
  },
  async applyTags(threadId, tagNames) {
    calls.push({ fn: "applyTags", args: [threadId, tagNames] });
    appliedTags.set(threadId, tagNames);
    return true;
  },
  async react(threadId, messageId, emoji) {
    calls.push({ fn: "react", args: [threadId, messageId, emoji] });
    return true;
  },
  async unreact(threadId, messageId, emoji) {
    calls.push({ fn: "unreact", args: [threadId, messageId, emoji] });
    return true;
  },
  async memberRoleIds() { return []; },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until && !cond()) await sleep(50);
  return cond();
}

async function mintTicket(tag: string, priority = "normal"): Promise<string> {
  const res = await ingestInbound({
    tenantId: A,
    body: `MIRTEST question ${tag}`,
    authorType: "customer",
    channelType: "widget",
    externalChannelId: `mirtest-w-${tag}`,
    identity: { externalId: `mirtest-c-${tag}`, name: `Mir Tester ${tag}` },
    idempotencyKey: `mirtest:${tag}:1`,
    skipAutoreply: true,
  });
  if (priority !== "normal") {
    await withTenant(A, (c) => c.query("UPDATE tickets SET priority = $1 WHERE id = $2", [priority, res.ticketId]));
  }
  return res.ticketId;
}

async function main() {
  const superPool = new pg.Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_SUPER_USER,
    password: process.env.DB_SUPER_PASSWORD,
    max: 1,
  });

  const clean = async () => {
    await superPool.query("DELETE FROM ticket_mirror_messages WHERE discord_message_id LIKE 'mirtest-%'");
    await superPool.query("DELETE FROM note_mirror_posts WHERE discord_message_id LIKE 'mirtest-%'");
    await superPool.query(`DELETE FROM discord_relay_outbox WHERE ticket_id IN (SELECT id FROM tickets WHERE external_channel_id LIKE 'mirtest-%')`).catch(() => {});
    await superPool.query("DELETE FROM ticket_mirror WHERE guild_id = $1", [GUILD]);
    await superPool.query("DELETE FROM discord_mirror_bindings WHERE guild_id = $1", [GUILD]);
    const t = "SELECT id FROM tickets WHERE external_channel_id LIKE 'mirtest-%'";
    await superPool.query(`DELETE FROM ticket_notes WHERE ticket_id IN (${t})`);
    await superPool.query(`DELETE FROM answer_claims WHERE message_id IN (SELECT id FROM messages WHERE ticket_id IN (${t}))`);
    await superPool.query(`DELETE FROM messages WHERE ticket_id IN (${t})`);
    await superPool.query(`DELETE FROM contacts WHERE tenant_id = $1 AND (name LIKE 'Mir Tester%' OR name IN ('Mir Discord', 'Mir Mail'))`, [A]);
    await superPool.query("DELETE FROM agent_channel_identities WHERE external_id LIKE 'mirtest-%'");
    // ✅-triage emits ticket.closed → the seeded survey flow may mint rows; best-effort sweep.
    for (const q of [
      `DELETE FROM surveys WHERE ticket_id IN (${t})`,
      `DELETE FROM survey_requests WHERE ticket_id IN (${t})`,
    ]) await superPool.query(q).catch(() => {});
    await superPool.query(`DELETE FROM tickets WHERE external_channel_id LIKE 'mirtest-%'`);
  };
  await clean();
  setMirrorTransportForTests(mock);

  // ── bindings CRUD ───────────────────────────────────────────────────────────

  // Snapshot the tenant's REAL mirror bindings — replaceMirrorBindings is a tenant-wide full
  // replace on the SHARED demo DB, so without restore the suite deletes the owner's live config
  // (bit us 2026-07-17: every battery run wiped the saved Discord mirror).
  const realMirrorBindings = await listMirrorBindings(A);
  const bindings = await replaceMirrorBindings(A, [{
    guildId: GUILD, forumChannelId: FORUM, enabled: true,
    responderRoleId: ROLE, attributionMode: "team", attributionName: "Acme Support",
    filter: { priorities: ["urgent"] },
  }]);
  check("binding created", bindings.length === 1 && bindings[0].forum_channel_id === FORUM);
  check("binding filter round-trips", bindings[0].filter.priorities?.[0] === "urgent");
  const again = await replaceMirrorBindings(A, [{
    guildId: GUILD, forumChannelId: FORUM, enabled: true,
    responderRoleId: ROLE, attributionMode: "team", attributionName: "Acme Support",
    filter: { priorities: ["urgent"] },
  }]);
  check("replace is upsert (same forum keeps one row)", again.length === 1 && again[0].id === bindings[0].id);

  // ── matchesMirrorFilter units ───────────────────────────────────────────────
  const base = { id: "x", subject: "s", status: "open", priority: "urgent", tags: ["billing"], topic: "bug", team_id: null, channel_type: "email", outbound_pending: false, spam: false, contact_name: null, contact_email: null };
  check("filter: empty matches all", matchesMirrorFilter(base, {}));
  check("filter: priority match", matchesMirrorFilter(base, { priorities: ["urgent"] }));
  check("filter: priority miss", !matchesMirrorFilter(base, { priorities: ["low"] }));
  check("filter: tag overlap", matchesMirrorFilter(base, { tags: ["billing", "other"] }));
  check("filter: topic match", matchesMirrorFilter(base, { topics: ["bug"] }));
  check("filter: channel miss", !matchesMirrorFilter(base, { channels: ["widget"] }));
  check("filter: discord-origin never mirrors", !matchesMirrorFilter({ ...base, channel_type: "discord" }, {}));
  check("filter: a broadcast conversation without a reply never mirrors", !matchesMirrorFilter({ ...base, outbound_pending: true }, {}));
  check("filter: a spam ticket never mirrors", !matchesMirrorFilter({ ...base, spam: true }, {}));

  // ── D1: auto-mirror on filter match ────────────────────────────────────────
  const t1 = await mintTicket("auto", "normal");
  await evaluateAutoMirror(A, t1);
  check("no mirror below filter", (await getTicketMirror(A, t1)) === null);

  await withTenant(A, (c) => c.query("UPDATE tickets SET priority = 'urgent' WHERE id = $1", [t1]));
  await evaluateAutoMirror(A, t1);
  // ticket.created also schedules a delayed re-check, which can win the creation and leave this call a pending claim.
  let m1 = await getTicketMirror(A, t1);
  for (let i = 0; !m1 && i < 100; i++) {
    await sleep(100);
    m1 = await getTicketMirror(A, t1);
  }
  check("mirror created on match", !!m1 && m1.post_thread_id.startsWith("mirtest-thread-"));
  check("mirror url shape", !!m1 && mirrorUrl(m1) === `https://discord.com/channels/${GUILD}/${m1.post_thread_id}`);
  const createCall = calls.find((c) => c.fn === "createForumPost");
  check("post created in the bound forum", createCall?.args[0] === FORUM);
  check("post content carries the customer msg", String(createCall?.args[2]).includes("MIRTEST question auto"));
  check("post tags = status+priority", JSON.stringify(createCall?.args[3]) === JSON.stringify(["open", "urgent"]));
  await evaluateAutoMirror(A, t1);
  check("re-evaluate is idempotent (one post)", calls.filter((c) => c.fn === "createForumPost").length === 1);
  check("reverse lookup by thread", (await mirrorByThread(m1!.post_thread_id))?.ticket_id === t1);

  // ── D1: manual push ignores the filter ─────────────────────────────────────
  const t2 = await mintTicket("manual", "normal");
  // A reply stored before the post exists, such as while the post waits for a translation, is queued once the post is made.
  const early = await ingestInbound({ tenantId: A, body: "MIRTEST reply before the post", authorType: "agent", ticketId: t2, idempotencyKey: "mirtest:manual:early" });
  const pushed = await pushTicketToDiscord(A, t2);
  check("manual push mirrors regardless of filter", !!pushed.mirror);
  const earlyRows = await superPool.query("SELECT count(*)::int AS n FROM discord_relay_outbox WHERE dedupe_key = $1", [`message:${early.messageId}`]);
  check("a reply stored before the post is relayed into it", earlyRows.rows[0].n === 1, earlyRows.rows[0]);
  const pushedAgain = await pushTicketToDiscord(A, t2);
  check("manual push idempotent", pushedAgain.mirror?.post_thread_id === pushed.mirror?.post_thread_id);

  // ── D2: timeline relay into the post ───────────────────────────────────────
  calls.length = 0;
  const follow = await ingestInbound({
    tenantId: A, body: "MIRTEST follow-up from customer", authorType: "customer",
    channelType: "widget", externalChannelId: "mirtest-w-auto",
    identity: { externalId: "mirtest-c-auto", name: "Mir Tester auto" },
    idempotencyKey: "mirtest:auto:2", ticketId: t1, skipAutoreply: true,
  });
  await relayTicketMessage(A, t1, follow.messageId);
  await drainDiscordRelay(); // relays are durable now: enqueue → the drainer performs the Discord write
  const posts = calls.filter((c) => c.fn === "postToThread");
  check("customer follow-up relayed into the post", posts.some((c) => String(c.args[1]).includes("MIRTEST follow-up from customer")));
  check("relay labels the customer", posts.some((c) => String(c.args[1]).includes("Mir Tester auto")));

  const agentMsg = await ingestInbound({
    tenantId: A, body: "MIRTEST console agent reply", authorType: "agent",
    ticketId: t1, idempotencyKey: "mirtest:auto:3",
  });
  await relayTicketMessage(A, t1, agentMsg.messageId);
  await drainDiscordRelay();
  check("console agent reply relayed as sent-to-customer", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("reply sent to customer") && String(c.args[1]).includes("MIRTEST console agent reply")));
  // Readability: the relayed body is blockquoted (each line "> "-prefixed) and preceded by a divider,
  // so consecutive mirrored messages read as distinct blocks instead of one wall of text.
  check("relayed body is blockquoted + divided", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("──────────") && String(c.args[1]).includes("> MIRTEST console agent reply")));

  // A translated customer message shows the translation with the original attached, and a translated reply the reverse.
  calls.length = 0;
  const foreign = await ingestInbound({
    tenantId: A, body: "MIRTEST Hallo, mein Konto ist gesperrt", authorType: "customer", ticketId: t1, idempotencyKey: "mirtest:auto:de", skipAutoreply: true,
    meta: { language: "de", translation: { text: "MIRTEST Hello, my account is locked", from: "de", to: "en", agentFacing: "text" } },
  });
  const sentDe = await ingestInbound({
    tenantId: A, body: "MIRTEST We unlocked it", authorType: "agent", ticketId: t1, idempotencyKey: "mirtest:auto:de-reply",
    meta: { translation: { text: "MIRTEST Wir haben es entsperrt", from: "en", to: "de", agentFacing: "body" } },
  });
  const failedDe = await ingestInbound({
    tenantId: A, body: "MIRTEST Noch eine Frage zum Konto", authorType: "customer", ticketId: t1, idempotencyKey: "mirtest:auto:de-failed", skipAutoreply: true,
    meta: { language: "de", translationFailed: "de" },
  });
  for (const m of [foreign, sentDe, failedDe]) await relayTicketMessage(A, t1, m.messageId);
  await drainDiscordRelay();
  const post = (text: string) => calls.find((c) => c.fn === "postToThread" && String(c.args[1]).includes(text));
  const filesOf = (c: { args: unknown[] } | undefined) => (c?.args[2] as { name: string; data: Buffer }[] | undefined) ?? [];
  const inbound = post("MIRTEST Hello, my account is locked");
  check("a translated customer message is posted in the team's language", !!inbound && !String(inbound.args[1]).includes("Konto"), inbound?.args[1]);
  check("its label names the original language", String(inbound?.args[1]).includes("_(translated from German)_"), inbound?.args[1]);
  check("the original is attached", filesOf(inbound).some((f) => f.name === "original-de.txt" && f.data.toString("utf8") === "MIRTEST Hallo, mein Konto ist gesperrt"));
  const outbound = post("> MIRTEST We unlocked it");
  check("a translated reply is posted as the team wrote it", !!outbound && String(outbound.args[1]).includes("_(reply sent to customer in German)_"), outbound?.args[1]);
  check("what the customer got is attached", filesOf(outbound).some((f) => f.name === "sent-de.txt" && f.data.toString("utf8") === "MIRTEST Wir haben es entsperrt"));
  const failed = post("MIRTEST Noch eine Frage");
  check("a failed translation is posted as written and says so", String(failed?.args[1]).includes("_(in German, the translation failed)_") && filesOf(failed).length === 0, failed?.args[1]);

  // A failed delivery report about the conversation is posted as one line, and a delivery confirmation is not posted.
  calls.length = 0;
  const reportEmail = (id: string) => ({ messageId: `mirtest-report-${id}-${Date.now()}@mx.test`, from: "mailer-daemon@mx.test", to: "support@testco.noola.test", subject: "Report", body: "" });
  await keepMailReport(A, t1, reportEmail("failed"), { kind: "failed", recipient: "mirtest-gone@example.test", reporter: "mx.test", detail: "550 mailbox full" });
  await keepMailReport(A, t1, reportEmail("ok"), { kind: "delivered", recipient: "mirtest-ok@example.test", reporter: "mx.test", detail: null });
  await drainDiscordRelay();
  const reportPosts = calls.filter((c) => c.fn === "postToThread").map((c) => String(c.args[1]));
  check("a failed delivery is posted to the thread", reportPosts.some((p) => p.includes("❌ **Delivery failed** to mirtest-gone@example.test") && p.includes("> 550 mailbox full")), reportPosts);
  check("a delivery confirmation is not posted", !reportPosts.some((p) => p.includes("mirtest-ok@example.test")), reportPosts);

  // A long message (an e-mail) is relayed whole, and every piece of the split post stays quoted.
  calls.length = 0;
  const longBody = ["MIRTEST long start", "", "x".repeat(2500), ...Array.from({ length: 60 }, (_, i) => `line ${i} ${"y".repeat(40)}`), "MIRTEST long end"].join("\n");
  const longMsg = await ingestInbound({ tenantId: A, body: longBody, authorType: "agent", ticketId: t1, idempotencyKey: "mirtest:auto:long" });
  await relayTicketMessage(A, t1, longMsg.messageId);
  await drainDiscordRelay();
  const longCall = calls.find((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST long start"));
  const longPost = String(longCall?.args[1] ?? "");
  check("a long message is relayed whole", longPost.includes("MIRTEST long end") && longPost.includes("x".repeat(1900)), longPost.length);
  check("blank lines stay in the quote as paragraph breaks", longPost.includes("> MIRTEST long start\n> \n> x"), longPost.slice(0, 200));
  const pieces = (longCall?.args[3] ?? []) as string[];
  const bodyLines = pieces.flatMap((p) => p.split("\n")).filter((l) => l && !l.startsWith("──") && !l.includes("reply sent to customer"));
  check("every piece of the split post stays quoted", pieces.length > 1 && pieces.every((p) => p.length <= 2000) && bodyLines.every((l) => l.startsWith("> ")), pieces.map((p) => p.length));
  check("a relayed message has link previews off", (longCall?.args[4] as { suppressEmbeds?: boolean } | undefined)?.suppressEmbeds === true);

  // A huge message keeps the post to a few Discord messages and attaches the full text.
  calls.length = 0;
  const hugeBody = ["MIRTEST huge start", ...Array.from({ length: 600 }, (_, i) => `para ${i} ${"z".repeat(50)}`), "MIRTEST huge end"].join("\n");
  const hugeMsg = await ingestInbound({ tenantId: A, body: hugeBody, authorType: "agent", ticketId: t1, idempotencyKey: "mirtest:auto:huge" });
  await relayTicketMessage(A, t1, hugeMsg.messageId);
  await drainDiscordRelay();
  const hugeCall = calls.find((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST huge start"));
  const hugePost = String(hugeCall?.args[1] ?? "");
  const hugeFiles = (hugeCall?.args[2] ?? []) as { name: string; data: Buffer }[];
  check("a huge message goes as one Discord message", ((hugeCall?.args[3] ?? []) as string[]).length === 1 && hugePost.length <= 2000 && !hugePost.includes("MIRTEST huge end"), hugePost.length);
  check("and says the full text is attached", hugePost.includes("the full text is attached as message.txt"));
  check("the attachment carries the whole message", hugeFiles.some((f) => f.name === "message.txt" && f.data.toString("utf8").includes("MIRTEST huge end")), hugeFiles.map((f) => f.name));

  // ── D2b: a message's attachments are uploaded into the thread, not dropped ───
  // The widget and e-mail callers hold the follow-up work, the relay included, until the attachments are stored.
  const relayRows = async (messageId: string) =>
    (await superPool.query("SELECT count(*)::int AS n FROM discord_relay_outbox WHERE dedupe_key = $1", [`message:${messageId}`])).rows[0].n as number;
  calls.length = 0;
  const fileInput: IngestInput = {
    tenantId: A, body: "MIRTEST message with a screenshot", authorType: "customer",
    channelType: "widget", externalChannelId: "mirtest-w-auto",
    identity: { externalId: "mirtest-c-auto", name: "Mir Tester auto" },
    idempotencyKey: "mirtest:auto:file", ticketId: t1, skipAutoreply: true, holdFollowUp: true,
  };
  const withFile = await ingestInbound(fileInput);
  await sleep(300);
  check("a held message is not relayed before its follow-up runs", (await relayRows(withFile.messageId)) === 0);
  const stored = await persistBufferAttachments(A, t1, withFile.messageId, [
    { filename: "shot.png", contentType: "image/png", data: Buffer.from("MIRTEST-fake-png-bytes") },
  ]);
  check("attachment persisted for the message", stored === 1);
  followUpIngest(fileInput, withFile);
  for (let i = 0; i < 50 && (await relayRows(withFile.messageId)) === 0; i++) await sleep(100);
  check("the follow-up relays the held message", (await relayRows(withFile.messageId)) === 1);
  await drainDiscordRelay();
  const fileCall = calls.find((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST message with a screenshot"));
  const relayedFiles = fileCall?.args[2] as { name: string; data: Buffer }[] | undefined;
  check("the held message is posted once", calls.filter((c) => c.fn === "postToThread").length === 1);
  check("attachment forwarded to Discord as a file", !!relayedFiles && relayedFiles.length === 1);
  check("forwarded file keeps its name + bytes", relayedFiles?.[0]?.name === "shot.png" && relayedFiles?.[0]?.data?.byteLength === Buffer.from("MIRTEST-fake-png-bytes").byteLength);

  // A stalled upload holds the follow-up only until the deadline.
  const stalledInput: IngestInput = { ...fileInput, body: "MIRTEST message with a stalled upload", idempotencyKey: "mirtest:auto:stalled" };
  const stalled = await ingestInbound(stalledInput);
  void storeThenFollowUp(stalledInput, stalled, () => new Promise<never>(() => {}), 200);
  for (let i = 0; i < 50 && (await relayRows(stalled.messageId)) === 0; i++) await sleep(100);
  check("a stalled upload still lets the follow-up run after the deadline", (await relayRows(stalled.messageId)) === 1);
  await drainDiscordRelay();

  // A post started from a message never gets that message again, whichever of the two runs first.
  calls.length = 0;
  const seedInput: IngestInput = {
    tenantId: A, body: "MIRTEST opening message with a signature", authorType: "customer",
    channelType: "widget", externalChannelId: "mirtest-w-seed",
    identity: { externalId: "mirtest-c-seed", name: "Mir Tester seed" },
    idempotencyKey: "mirtest:seed:1", skipAutoreply: true, holdFollowUp: true,
  };
  const seeded = await ingestInbound(seedInput);
  await persistBufferAttachments(A, seeded.ticketId, seeded.messageId, [
    { filename: "signature.asc", contentType: "application/pgp-signature", data: Buffer.from("MIRTEST-signature") },
  ]);
  const seedMirror = (await pushTicketToDiscord(A, seeded.ticketId)).mirror;
  const seedPost = calls.find((c) => c.fn === "createForumPost" && String(c.args[2]).includes("MIRTEST opening message"));
  check("the post is started from the opening message, with its file", ((seedPost?.args[4] ?? []) as { name: string }[]).some((f) => f.name === "signature.asc"));
  check("the post remembers that message", seedMirror?.seed_message_id === seeded.messageId, seedMirror?.seed_message_id);
  await relayTicketMessage(A, seeded.ticketId, seeded.messageId);
  await drainDiscordRelay();
  check("the opening message is not posted into its own post again", !calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST opening message")));
  const seedRow = (await superPool.query("SELECT status FROM discord_relay_outbox WHERE dedupe_key = $1", [`message:${seeded.messageId}`])).rows[0];
  check("its relay is finished, not retried", seedRow?.status === "delivered", seedRow);
  followUpIngest(seedInput, seeded);

  // If a later message of the post failed, the opening message is posted by its own relay, whole and with its files.
  calls.length = 0;
  const brokenInput: IngestInput = {
    tenantId: A, body: "MIRTEST opening message of a broken post", authorType: "customer",
    channelType: "widget", externalChannelId: "mirtest-w-broken",
    identity: { externalId: "mirtest-c-broken", name: "Mir Tester broken" },
    idempotencyKey: "mirtest:broken:1", skipAutoreply: true, holdFollowUp: true,
  };
  const broken = await ingestInbound(brokenInput);
  await persistBufferAttachments(A, broken.ticketId, broken.messageId, [{ filename: "log.txt", contentType: "text/plain", data: Buffer.from("MIRTEST-log") }]);
  forumIncomplete = true;
  const brokenMirror = (await pushTicketToDiscord(A, broken.ticketId)).mirror;
  forumIncomplete = false;
  await drainDiscordRelay();
  const resent = calls.find((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST opening message of a broken post"));
  check("an incomplete post records no seed", brokenMirror?.seed_message_id === null, brokenMirror?.seed_message_id);
  check("so the opening message is posted again with its files", ((resent?.args[2] ?? []) as { name: string }[]).some((f) => f.name === "log.txt"));
  followUpIngest(brokenInput, broken);

  // A file of the opening message that was stored after the post still reaches Discord, without the text again.
  calls.length = 0;
  const lateInput: IngestInput = {
    tenantId: A, body: "MIRTEST opening message with a late file", authorType: "customer",
    channelType: "widget", externalChannelId: "mirtest-w-late",
    identity: { externalId: "mirtest-c-late", name: "Mir Tester late" },
    idempotencyKey: "mirtest:late:1", skipAutoreply: true, holdFollowUp: true,
  };
  const late = await ingestInbound(lateInput);
  await persistBufferAttachments(A, late.ticketId, late.messageId, [{ filename: "first.png", contentType: "image/png", data: Buffer.from("MIRTEST-first") }]);
  await pushTicketToDiscord(A, late.ticketId);
  await persistBufferAttachments(A, late.ticketId, late.messageId, [{ filename: "second.png", contentType: "image/png", data: Buffer.from("MIRTEST-second") }]);
  await relayTicketMessage(A, late.ticketId, late.messageId);
  await drainDiscordRelay();
  const lateCalls = calls.filter((c) => c.fn === "postToThread");
  const lateFiles = (lateCalls[0]?.args[2] ?? []) as { name: string }[];
  check("only the file stored after the post is posted", lateCalls.length === 1 && lateFiles.length === 1 && lateFiles[0].name === "second.png", lateFiles.map((f) => f.name));
  check("and not the message text again", !String(lateCalls[0]?.args[1]).includes("MIRTEST opening message with a late file"));
  followUpIngest(lateInput, late);

  // ── D3: responder message → internal note ──────────────────────────────────
  const thread1 = m1!.post_thread_id;
  const noteRes = await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1",
    authorId: "mirtest-user-bob", authorDisplayName: "Bob",
    content: "MIRTEST internal thought from Bob", roleIds: [ROLE], isBotOrWebhook: false,
  });
  check("mirror-post message handled (not customer ingest)", noteRes.handled && !!noteRes.noteId);
  const notes = await withTenant(A, (c) => c.query("SELECT author_name, body FROM ticket_notes WHERE ticket_id = $1", [t1]));
  check("note lands on the ticket, Discord-attributed", notes.rows.some((r) => r.author_name === "Bob (Discord)" && r.body === "MIRTEST internal thought from Bob"));
  const tmm = await relayPool.query("SELECT is_responder, promoted_at FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-1'");
  check("promotion ledger row (responder)", tmm.rowCount === 1 && tmm.rows[0].is_responder === true && tmm.rows[0].promoted_at === null);
  // A backfill hands the same message in again.
  const noteAgain = await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1",
    authorId: "mirtest-user-bob", authorDisplayName: "Bob",
    content: "MIRTEST internal thought from Bob", roleIds: [ROLE], isBotOrWebhook: false,
  });
  const notesAgain = await withTenant(A, (c) => c.query("SELECT count(*)::int AS n FROM ticket_notes WHERE ticket_id = $1 AND body = 'MIRTEST internal thought from Bob'", [t1]));
  check("a message seen again adds no second note", noteAgain.handled && notesAgain.rows[0].n === 1, notesAgain.rows[0].n);

  const outsider = await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-2",
    authorId: "mirtest-user-eve", authorDisplayName: "Eve",
    content: "MIRTEST outsider comment", roleIds: [], isBotOrWebhook: false,
  });
  check("non-responder message still a note", outsider.handled && !!outsider.noteId);
  const tmm2 = await relayPool.query("SELECT is_responder FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-2'");
  check("non-responder flagged ineligible", tmm2.rows[0].is_responder === false);

  const bot = await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-3",
    authorId: "mirtest-bot", authorDisplayName: "Noola", content: "relayed body", roleIds: [], isBotOrWebhook: true,
  });
  check("echo-guard: bot message swallowed, no note", bot.handled && !bot.noteId);
  const nonMirror = await handleMirrorPostMessage({
    guildId: GUILD, threadId: "mirtest-not-a-mirror", discordMessageId: "mirtest-dm-4",
    authorId: "u", authorDisplayName: null, content: "x", roleIds: [], isBotOrWebhook: false,
  });
  check("non-mirror thread falls through", nonMirror.handled === false);

  // ── Mentions: a ping names a teammate by their linked Discord id, never by a shared first name ──
  {
    const TESS_ID = "c0000000-0000-0000-0000-000000000001";
    const jans = [
      { id: "j-abc", name: "Jan Abc" }, { id: "j-xyz", name: "Jan Xyz" }, { id: "j-gfh", name: "Jan Gfh" },
      { id: "j-gfhova", name: "Jan Gfhova" }, { id: "eva", name: "Eva" }, { id: "petr-1", name: "Petr Novak" }, { id: "petr-2", name: "Petr Novak" },
    ];
    check("a full name picks that one person", matchMentions("ping @Jan Gfh please", jans).join() === "j-gfh", matchMentions("ping @Jan Gfh please", jans));
    check("the longest full name wins", matchMentions("@Jan Gfhova, look", jans).join() === "j-gfhova", matchMentions("@Jan Gfhova, look", jans));
    check("a first name that several people share names nobody", matchMentions("@Jan can you check", jans).length === 0, matchMentions("@Jan can you check", jans));
    check("a unique first name still names its person", matchMentions("thanks @eva!", jans).join() === "eva", matchMentions("thanks @eva!", jans));
    check("a full name that two people share names neither", matchMentions("@Petr Novak", jans).length === 0, matchMentions("@Petr Novak", jans));
    check("an e-mail address is not a mention", matchMentions("write to jan@eva.cz", jans).length === 0, matchMentions("write to jan@eva.cz", jans));

    const { upsertAgentChannelIdentity, removeAgentChannelIdentity } = await import("../src/discord-classify.js");
    const seats = await withTenant(A, (c) => c.query("SELECT id, name FROM users ORDER BY name ASC LIMIT 2"));
    const seatId = seats.rows[0].id as string;
    const otherName = seats.rows[1].name as string;
    const prevMark = await withTenant(A, (c) => c.query(
      "SELECT external_id FROM agent_channel_identities WHERE user_id = $1 AND channel_type = 'discord'", [seatId]));
    await upsertAgentChannelIdentity(A, seatId, "mirtest-ping-linked");
    try {
      const pinged = await handleMirrorPostMessage({
        guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-ping",
        authorId: "mirtest-user-bob", authorDisplayName: "Bob",
        content: `MIRTEST @Someone Else, @Nobody Known and a typed @${otherName} have a look`,
        mentions: [{ id: "mirtest-ping-linked", name: "Someone Else" }, { id: "mirtest-ping-unlinked", name: "Nobody Known" }],
        roleIds: [ROLE], isBotOrWebhook: false,
      });
      const looped = await withTenant(A, (c) => c.query("SELECT mentioned_ids FROM ticket_notes WHERE id = $1", [pinged.noteId]));
      check("a ping loops in the teammate linked to that Discord id, and nobody by the note's text",
        (looped.rows[0]?.mentioned_ids as string[] | undefined)?.join() === seatId, looped.rows[0]);
      const unlinked = await handleMirrorPostMessage({
        guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-ping-2",
        authorId: "mirtest-user-bob", authorDisplayName: "Bob",
        content: `MIRTEST @Nobody Known and a typed @${otherName}`,
        mentions: [{ id: "mirtest-ping-unlinked", name: "Nobody Known" }],
        roleIds: [ROLE], isBotOrWebhook: false,
      });
      const none = await withTenant(A, (c) => c.query("SELECT mentioned_ids FROM ticket_notes WHERE id = $1", [unlinked.noteId]));
      check("a typed @name in a Discord message loops nobody in", (none.rows[0]?.mentioned_ids as string[] | undefined)?.length === 0, none.rows[0]);
      const sameName = await handleMirrorPostMessage({
        guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-ping-3",
        authorId: "mirtest-user-bob", authorDisplayName: "Bob",
        content: `MIRTEST @${seats.rows[0].name as string}`,
        mentions: [{ id: "mirtest-ping-unlinked", name: seats.rows[0].name as string }],
        roleIds: [ROLE], isBotOrWebhook: false,
      });
      const notLinked = await withTenant(A, (c) => c.query("SELECT mentioned_ids FROM ticket_notes WHERE id = $1", [sameName.noteId]));
      check("an unlinked ping never matches a teammate who is linked to another Discord id", (notLinked.rows[0]?.mentioned_ids as string[] | undefined)?.length === 0, notLinked.rows[0]);
      const { unlinkedTeammateByName } = await import("../src/discord-classify.js");
      const tessMark = await withTenant(A, (c) => c.query(
        "SELECT external_id FROM agent_channel_identities WHERE user_id = $1 AND channel_type = 'discord'", [TESS_ID]));
      await removeAgentChannelIdentity(A, TESS_ID, "discord");
      try {
        check("a name match ignores case and spacing", (await unlinkedTeammateByName(A, "  TESS ")) === TESS_ID);
        check("a name match needs the exact letters", (await unlinkedTeammateByName(A, "Tesss")) === null);
      } finally {
        if (tessMark.rowCount) await upsertAgentChannelIdentity(A, TESS_ID, tessMark.rows[0].external_id as string);
      }
    } finally {
      await removeAgentChannelIdentity(A, seatId, "discord");
      if (prevMark.rowCount) await upsertAgentChannelIdentity(A, seatId, prevMark.rows[0].external_id as string);
    }
  }

  // ── D3: 📤 promotion — role gate + exactly-once ────────────────────────────
  // Unmapped emoji on the OP starter message (discordMessageId === thread id) reaches the triage map
  // and is ignored as unmapped (a non-OP reaction would be short-circuited earlier by the OP gate).
  const wrongEmoji = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "👍", reactorRoleIds: [ROLE] });
  check("non-📤, unmapped emoji ignored", !wrongEmoji.promoted && wrongEmoji.reason === "unmapped_emoji");
  const noRole = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1", reactorId: "mirtest-user-eve", emoji: PROMOTE_EMOJI, reactorRoleIds: [] });
  check("role gate blocks a non-responder reactor", !noRole.promoted && noRole.reason === "not_responder");
  const onOutsider = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-2", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
  check("non-responder message not promotable", !onOutsider.promoted && onOutsider.reason === "not_promotable");

  calls.length = 0;
  const promoted = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
  await drainDiscordRelay(); // the ✅ confirmation react is enqueued now — drain it to the transport
  check("responder 📤 promotes", promoted.promoted === true);
  const agentRow = await withTenant(A, (c) => c.query(
    "SELECT author_type, author_kind, author_external_name, body FROM messages WHERE ticket_id = $1 AND body = 'MIRTEST internal thought from Bob'", [t1]));
  check("promotion minted an agent reply on the ticket", agentRow.rowCount === 1 && agentRow.rows[0].author_type === "agent");
  check("team attribution on the reply", agentRow.rows[0].author_external_name === "Acme Support");
  check("promoted message ✅-acknowledged", calls.some((c) => c.fn === "react" && c.args[2] === "✅"));
  const ledger = await relayPool.query("SELECT promoted_at, promoted_message_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-1'");
  check("ledger stamped promoted", ledger.rows[0].promoted_at !== null && ledger.rows[0].promoted_message_id !== null);
  const doublePromo = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
  check("second 📤 is a no-op (exactly-once)", !doublePromo.promoted && doublePromo.reason === "not_promotable");

  // A Discord emoji in a mirror note reads as :name: in Noola. The ledger keeps the token for a promote back to Discord.
  const emojiText = "MIRTEST thinking <:kermitThink:1333183279481749545>";
  await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-emoji",
    authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: emojiText, roleIds: [ROLE], isBotOrWebhook: false,
  });
  const emojiNote = await withTenant(A, (c) => c.query("SELECT body FROM ticket_notes WHERE ticket_id = $1 AND body LIKE 'MIRTEST thinking%'", [t1]));
  check("a mirror note shows a Discord emoji as :name:", emojiNote.rows[0]?.body === "MIRTEST thinking :kermitThink:", emojiNote.rows[0]?.body);
  const emojiLedger = await relayPool.query("SELECT body FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-emoji'");
  check("the promotion ledger keeps the emoji token", emojiLedger.rows[0]?.body === emojiText, emojiLedger.rows[0]?.body);
  await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-emoji", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
  const emojiReply = await withTenant(A, (c) => c.query("SELECT body FROM messages WHERE ticket_id = $1 AND author_type = 'agent' AND body LIKE 'MIRTEST thinking%'", [t1]));
  check("a promoted note is stored readable", emojiReply.rows[0]?.body === "MIRTEST thinking :kermitThink:", emojiReply.rows[0]?.body);

  // On a Discord ticket the promote sends the token as written, so Discord renders the emoji.
  const dcTicket = await ingestInbound({
    tenantId: A, body: "MIRTEST discord question", authorType: "customer", channelType: "discord",
    externalChannelId: "mirtest-dc-channel", identity: { externalId: "mirtest-dc-cust", name: "Mir Discord" },
    idempotencyKey: "mirtest:dc:1", skipAutoreply: true,
  });
  const dcMirror = (await pushTicketToDiscord(A, dcTicket.ticketId)).mirror;
  await handleMirrorPostMessage({
    guildId: GUILD, threadId: dcMirror!.post_thread_id, discordMessageId: "mirtest-dm-dc-emoji",
    authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: emojiText, roleIds: [ROLE], isBotOrWebhook: false,
  });
  await handleMirrorReaction({ guildId: GUILD, threadId: dcMirror!.post_thread_id, discordMessageId: "mirtest-dm-dc-emoji", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
  const dcReply = await relayPool.query("SELECT payload->>'body' AS body FROM discord_relay_outbox WHERE kind = 'reply' AND ticket_id = $1", [dcTicket.ticketId]);
  check("a promote to a Discord customer keeps the emoji token", dcReply.rows[0]?.body === emojiText, dcReply.rows[0]?.body);
  await relayPool.query("DELETE FROM discord_relay_outbox WHERE ticket_id = $1", [dcTicket.ticketId]);

  // With a send delay, 📤 holds the reply under ⏳, removing the last 📤 cancels it, and Send now sends it with ✅.
  const delayBefore = await getSendDelay(A);
  await setSendDelay(A, 30);
  try {
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-delay",
      authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "MIRTEST delayed answer", roleIds: [ROLE], isBotOrWebhook: false,
    });
    const reactions = (fn: string, emoji: string) => calls.filter((c) => c.fn === fn && c.args[1] === "mirtest-dm-delay" && c.args[2] === emoji).length;
    const delayedReplies = async () =>
      (await withTenant(A, (c) => c.query("SELECT id FROM messages WHERE ticket_id = $1 AND body = 'MIRTEST delayed answer'", [t1]))).rowCount;
    const held = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-delay", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
    await drainDiscordRelay();
    check("a 📤 with a send delay holds the reply", held.reason === "scheduled" && (await delayedReplies()) === 0, held);
    check("a held 📤 gets ⏳", reactions("react", "⏳") === 1);
    check("a 📤 that another teammate keeps doesn't cancel", (await cancelPromoteOnUnreact("mirtest-dm-delay", PROMOTE_EMOJI, 1)) === false);
    check("removing the last 📤 cancels", (await cancelPromoteOnUnreact("mirtest-dm-delay", PROMOTE_EMOJI, 0)) === true);
    await drainDiscordRelay();
    const unclaimed = await relayPool.query("SELECT promoted_at FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-delay'");
    check("a cancelled 📤 removes ⏳ and can be promoted again", reactions("unreact", "⏳") === 1 && unclaimed.rows[0]?.promoted_at === null && (await delayedReplies()) === 0);
    await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-delay", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
    const waiting = await withTenant(A, (c) => c.query("SELECT id FROM scheduled_replies WHERE discord_message_id = 'mirtest-dm-delay' AND status = 'scheduled'"));
    const now = await sendScheduledReplyNow(A, waiting.rows[0]?.id, { warn: () => {} });
    await drainDiscordRelay();
    const sentLedger = await relayPool.query("SELECT promoted_message_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-delay'");
    check("send now sends a held 📤 as the reply", !!now?.messageId && sentLedger.rows[0]?.promoted_message_id === now?.messageId && (await delayedReplies()) === 1, now);
    check("a sent 📤 gets ✅ and loses ⏳", reactions("react", "✅") === 1 && reactions("unreact", "⏳") >= 1);

    // A promote whose sender died after recording the reply is finished by the stuck-row check.
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-recover",
      authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "MIRTEST recovered answer", roleIds: [ROLE], isBotOrWebhook: false,
    });
    await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-recover", reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
    const crashed = await ingestInbound({
      tenantId: A, ticketId: t1, body: "MIRTEST recovered answer", authorType: "agent", idempotencyKey: "discord-mirror-promote:mirtest-dm-recover",
    });
    await relayPool.query(
      "UPDATE scheduled_replies SET status = 'sending', updated_at = now() - interval '1 hour' WHERE discord_message_id = 'mirtest-dm-recover'",
    );
    await drainScheduledReplies({ warn: () => {} });
    await drainDiscordRelay();
    const recovered = await relayPool.query("SELECT promoted_message_id, note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-recover'");
    const recoveredNote = await withTenant(A, (c) => c.query("SELECT 1 FROM ticket_notes WHERE id = $1", [recovered.rows[0]?.note_id]));
    check("a recovered promote links its reply and drops the note", recovered.rows[0]?.promoted_message_id === crashed.messageId && recoveredNote.rowCount === 0, recovered.rows);
    check("a recovered promote gets ✅ and loses ⏳",
      calls.some((c) => c.fn === "react" && c.args[1] === "mirtest-dm-recover" && c.args[2] === "✅")
      && calls.some((c) => c.fn === "unreact" && c.args[1] === "mirtest-dm-recover" && c.args[2] === "⏳"));
  } finally {
    await setSendDelay(A, delayBefore);
  }

  // ── Notes stay in step with the mirror ──────────────────────────────────────
  {
    const TESS = { userId: "c0000000-0000-0000-0000-000000000001", name: "Tess", email: null, role: "agent" };
    const TOM = { userId: "c0000000-0000-0000-0000-000000000002", name: "Tom", email: null, role: "owner" };
    const copiesOf = async (noteId: string) =>
      (await relayPool.query<{ discord_message_id: string }>("SELECT discord_message_id FROM note_mirror_posts WHERE note_id = $1 ORDER BY position", [noteId])).rows.map((r) => r.discord_message_id);
    const noteExists = async (noteId: string) => (await withTenant(A, (c) => c.query("SELECT 1 FROM ticket_notes WHERE id = $1", [noteId]))).rowCount === 1;
    const callsFor = (fn: string, id: string) => calls.filter((c) => c.fn === fn && c.args[1] === id);
    const writeNote = async (body: string, file?: boolean) => {
      const note = (await addNote(A, t1, { authorId: TESS.userId, authorName: "Tess", body }))!;
      if (file) {
        const key = `attachments/${A}/mirtest-note-${note.id}.txt`;
        await putBuffer(key, Buffer.from("log line"), "text/plain");
        const a = await createAttachment(A, { ticketId: t1, uploadedBy: TESS.userId, filename: "mirtest.log", contentType: "text/plain", sizeBytes: 8, storageKey: key });
        await claimNoteAttachments(A, t1, note.id, [a.id]);
      }
      await relayNoteToMirror(A, t1, note.id);
      await drainDiscordRelay();
      return note.id;
    };

    // A Noola note reaches Discord with its file, and the bot's copy is recorded.
    const noted = await writeNote("MIRTEST note with a file", true);
    const [copy] = await copiesOf(noted);
    const posted = calls.filter((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST note with a file")).at(-1);
    check("a Noola note is mirrored with its file", !!copy && (posted?.args[2] as { name: string }[] | undefined)?.some((f) => f.name === "mirtest.log") === true, posted?.args[2]);

    // Only the author edits, and the bot's copy follows.
    const byOther = await editNote(A, noted, TOM, "MIRTEST edited by someone else");
    check("only the author can edit a note", !byOther.ok && byOther.code === 403);
    const byAuthor = await editNote(A, noted, TESS, "MIRTEST note, edited");
    await drainDiscordRelay();
    const edited = callsFor("editInThread", copy).at(-1);
    check("an edit reaches the bot's copy", byAuthor.ok && String(edited?.args[2]).includes("MIRTEST note, edited") && String(edited?.args[2]).includes("edited)"), edited?.args);
    await editNote(A, noted, TESS, "MIRTEST note, edited for @Tom");
    await editNote(A, noted, TESS, "MIRTEST note, edited");
    await drainDiscordRelay();
    const lastEdit = callsFor("editInThread", copy).at(-1);
    const mentions = await withTenant(A, (c) => c.query("SELECT mentioned_ids FROM ticket_notes WHERE id = $1", [noted]));
    check("a second quick edit reaches the copy too", String(lastEdit?.args[2]).includes("MIRTEST note, edited") && !String(lastEdit?.args[2]).includes("@Tom"), lastEdit?.args);
    check("an edit updates who the note mentions", (mentions.rows[0].mentioned_ids as string[]).length === 0, mentions.rows[0]);

    // A long note's copy carries message.txt, so an edit to a short text posts the copy again, without the file.
    const longNote = await writeNote(["MIRTEST long note", ...Array.from({ length: 40 }, (_, i) => `para ${i} ${"n".repeat(200)}`)].join("\n\n"));
    const longCopy = await copiesOf(longNote);
    const longPosted = calls.filter((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST long note")).at(-1);
    check("a long note's copy carries message.txt", longCopy.length === 1 && ((longPosted?.args[2] ?? []) as { name: string }[]).some((f) => f.name === "message.txt"));
    await editNote(A, longNote, TESS, "MIRTEST long note, now short");
    await drainDiscordRelay();
    const repost = calls.filter((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST long note, now short")).at(-1);
    check("its edit is posted again with no file, not edited in place",
      callsFor("editInThread", longCopy[0]).length === 0 && !!repost && !((repost.args[2] ?? []) as unknown[]).length, repost?.args[2]);

    // While a send waits, the note can't change, and cancelling the send keeps it.
    await setSendDelay(A, 30);
    try {
      const held = await sendNoteToCustomer(A, noted, TESS);
      const listed = (await listNotes(A, t1)).find((n) => n.id === noted);
      const blocked = await editNote(A, noted, TESS, "MIRTEST edit while waiting");
      const again = await sendNoteToCustomer(A, noted, TESS);
      check("a note waits for the send delay and shows as sending", held.status === "scheduled" && listed?.sending === true, { held, sending: listed?.sending });
      check("a waiting note can't be edited or sent twice", !blocked.ok && blocked.code === 409 && again.status === "already_sending");
      const waiting = await withTenant(A, (c) => c.query("SELECT id FROM scheduled_replies WHERE request->>'noteId' = $1 AND status = 'scheduled'", [noted]));
      await cancelScheduledReply(A, waiting.rows[0].id);
      check("cancelling a note's send keeps the note", await noteExists(noted));
    } finally {
      await setSendDelay(A, 0);
    }

    // Sent to the customer, the note becomes a reply with its file, and its Discord copy is removed.
    const sent = await sendNoteToCustomer(A, noted, TESS);
    await drainDiscordRelay();
    const reply = await withTenant(A, (c) =>
      c.query("SELECT m.id, (SELECT count(*)::int FROM message_attachments a WHERE a.message_id = m.id) AS files FROM messages m WHERE m.ticket_id = $1 AND m.body = 'MIRTEST note, edited'", [t1]),
    );
    check("a sent note becomes a reply with its file", sent.status === "sent" && reply.rows[0]?.files === 1, reply.rows);
    check("a sent note is removed with its Discord copy", !(await noteExists(noted)) && callsFor("deleteInThread", copy).length === 1 && (await copiesOf(noted)).length === 0);

    // 📤 on the bot's copy of a note, an AI note among them, sends it.
    const aiNote = await writeNote("MIRTEST the AI's note");
    const [aiCopy] = await copiesOf(aiNote);
    const fromDiscord = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: aiCopy, reactorId: "mirtest-user-bob", emoji: PROMOTE_EMOJI, reactorRoleIds: [ROLE] });
    const aiReply = await withTenant(A, (c) => c.query("SELECT 1 FROM messages WHERE ticket_id = $1 AND body = 'MIRTEST the AI''s note'", [t1]));
    check("📤 on the bot's copy of a note sends it", fromDiscord.promoted && aiReply.rowCount === 1 && !(await noteExists(aiNote)), fromDiscord);

    // Deleting: the author or an admin, and the copy goes too.
    const toDelete = await writeNote("MIRTEST note to delete");
    const [deleteCopy] = await copiesOf(toDelete);
    const stranger = await removeNote(A, toDelete, { userId: "c0000000-0000-0000-0000-000000000009", name: "X", email: null, role: "agent" });
    check("an agent who didn't write a note can't delete it", !stranger.ok && stranger.code === 403);
    const byAdmin = await removeNote(A, toDelete, TOM);
    await drainDiscordRelay();
    check("an admin deletes a note and its Discord copy", byAdmin.ok && !(await noteExists(toDelete)) && callsFor("deleteInThread", deleteCopy).length === 1);

    // Deleting the bot's copy in Discord deletes the Noola note.
    const copyDeleted = await writeNote("MIRTEST copy deleted in Discord");
    const [deletedInDiscord] = await copiesOf(copyDeleted);
    await syncMirrorDelete(deletedInDiscord);
    check("deleting the bot's copy in Discord deletes the note", !(await noteExists(copyDeleted)));

    // A teammate's message: Discord edits reach its note, and Noola deletes it only when the bot may.
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-sync",
      authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "MIRTEST written in Discord", roleIds: [ROLE], isBotOrWebhook: false,
    });
    const ledger = await relayPool.query("SELECT note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-sync'");
    const discordNote = ledger.rows[0].note_id as string;
    await syncMirrorEdit("mirtest-dm-sync", "MIRTEST written in Discord <:kermitThink:1333183279481749545>");
    const afterEdit = (await listNotes(A, t1)).find((n) => n.id === discordNote);
    check("a Discord edit updates its note", afterEdit?.body === "MIRTEST written in Discord :kermitThink:" && !!afterEdit?.edited_at && afterEdit?.origin === "discord", afterEdit);
    await withTenant(A, (c) => c.query("UPDATE ticket_notes SET edited_at = NULL WHERE id = $1", [discordNote]));
    await syncMirrorEdit("mirtest-dm-sync", "MIRTEST written in Discord <:kermitThink:1333183279481749545>");
    const unchanged = (await listNotes(A, t1)).find((n) => n.id === discordNote);
    check("a Discord update with the same text, e.g. a link preview, isn't an edit", unchanged?.edited_at === null, unchanged?.edited_at);
    await setSendDelay(A, 30);
    try {
      const waitingPromote = await sendNoteToCustomer(A, discordNote, TESS);
      deleteResult = "deleted";
      await removeNote(A, discordNote, TOM);
      const promoteRow = await withTenant(A, (c) => c.query("SELECT status FROM scheduled_replies WHERE discord_message_id = 'mirtest-dm-sync'"));
      check("deleting a Discord note cancels its waiting promote", waitingPromote.status === "scheduled" && promoteRow.rows[0]?.status === "cancelled", promoteRow.rows);
    } finally {
      await setSendDelay(A, 0);
    }
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-sync2",
      authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "MIRTEST written in Discord again", roleIds: [ROLE], isBotOrWebhook: false,
    });
    const discordNote2 = (await relayPool.query("SELECT note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-sync2'")).rows[0].note_id as string;
    const noEdit = await editNote(A, discordNote2, { ...TOM, userId: afterEdit?.author_id ?? TOM.userId }, "MIRTEST changed in Noola");
    check("a note written in Discord can't be edited in Noola", !noEdit.ok && noEdit.code !== 404, noEdit);
    deleteResult = "forbidden";
    const refused = await removeNote(A, discordNote2, TOM);
    check("without Manage Messages the note is kept", !refused.ok && refused.code === 409 && (await noteExists(discordNote2)), refused);
    deleteResult = "deleted";
    const removed = await removeNote(A, discordNote2, TOM);
    check("with it, the note and the Discord message go", removed.ok && !(await noteExists(discordNote2)) && callsFor("deleteInThread", "mirtest-dm-sync2").length === 2);

    // A teammate deleting their message in Discord deletes its note.
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-gone",
      authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "MIRTEST soon deleted", roleIds: [ROLE], isBotOrWebhook: false,
    });
    const goneNote = (await relayPool.query("SELECT note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-gone'")).rows[0].note_id as string;
    await syncMirrorDelete("mirtest-dm-gone");
    check("deleting a teammate's message in Discord deletes its note", !(await noteExists(goneNote)));

    // Sending a note that a teammate wrote in Discord runs the 📤 promote.
    await handleMirrorPostMessage({
      guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-noola-send",
      authorId: "mirtest-user-eve", authorDisplayName: "Eve", content: "MIRTEST sent from Noola", roleIds: [], isBotOrWebhook: false,
    });
    const eveNote = (await relayPool.query("SELECT note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-noola-send'")).rows[0].note_id as string;
    const promotedFromNoola = await sendNoteToCustomer(A, eveNote, TESS);
    await drainDiscordRelay();
    check("sending a Discord note from Noola promotes it with ✅", promotedFromNoola.status === "sent" && callsFor("react", "mirtest-dm-noola-send").some((c) => c.args[2] === "✅"), promotedFromNoola);
  }

  // A preview that arrives after a message was promoted lands on the reply, which replaced the note.
  await handleMessageEmbeds(GUILD, "mirtest-dm-1", [
    { url: "https://example.invalid/b.mp4", filename: "gif.mp4", contentType: "video/mp4", size: 0, embedUrl: "https://tenor.com/view/mirtest-promoted" },
  ]);
  const promotedRow = await relayPool.query("SELECT promoted_message_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-1'");
  const promotedAtt = await withTenant(A, (c) => c.query("SELECT embed_url FROM message_attachments WHERE message_id = $1 AND embed_url IS NOT NULL", [promotedRow.rows[0]?.promoted_message_id]));
  check("a preview of a promoted message lands on the reply", promotedAtt.rows[0]?.embed_url === "https://tenor.com/view/mirtest-promoted", promotedAtt.rows);

  // A GIF that Discord adds to a mirror-thread message later lands on its note.
  await handleMirrorPostMessage({
    guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-gif",
    authorId: "mirtest-user-bob", authorDisplayName: "Bob", content: "https://tenor.com/view/mirtest-gif", roleIds: [ROLE], isBotOrWebhook: false,
  });
  await handleMessageEmbeds(GUILD, "mirtest-dm-gif", [
    { url: "https://example.invalid/a.mp4", filename: "gif.mp4", contentType: "video/mp4", size: 0, embedUrl: "https://tenor.com/view/mirtest-gif" },
  ]);
  const gifNote = await relayPool.query("SELECT note_id FROM ticket_mirror_messages WHERE discord_message_id = 'mirtest-dm-gif'");
  const gifAtt = await withTenant(A, (c) => c.query("SELECT embed_url FROM message_attachments WHERE note_id = $1", [gifNote.rows[0]?.note_id]));
  check("a GIF added to a mirror message later lands on its note", gifAtt.rows[0]?.embed_url === "https://tenor.com/view/mirtest-gif", gifAtt.rows);

  // An e-mail ticket's post says which support address it was sent to.
  calls.length = 0;
  const mailTicket = await ingestInbound({
    tenantId: A, body: "MIRTEST mail question", authorType: "customer", channelType: "email",
    externalChannelId: "mirtest-mail@example.com", identity: { email: "mirtest-mail@example.com", name: "Mir Mail" },
    idempotencyKey: "mirtest:mail:1", skipAutoreply: true, meta: { to: "support@mirtest.example" },
  });
  await pushTicketToDiscord(A, mailTicket.ticketId);
  const mailPost = String(calls.find((c) => c.fn === "createForumPost")?.args[2] ?? "");
  check("an e-mail ticket's post names the address it was sent to", mailPost.includes("via e-mail to support@mirtest.example"), mailPost.split("\n")[1]);
  await sleep(300); // let the fire-and-forget relay hooks settle
  check("promoted reply NOT echoed back into the post", !calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("MIRTEST internal thought from Bob")));

  // ── D4: lifecycle — close archives, reopen unarchives ──────────────────────
  calls.length = 0;
  // Re-assert priority in the same write: live tenant automations on the shared demo DB (user-
  // authored flows) may re-classify priority off inbound messages — this check is about TAG SYNC,
  // not priority persistence, so pin the state we're asserting on.
  await withTenant(A, (c) => c.query("UPDATE tickets SET status = 'closed', priority = 'urgent' WHERE id = $1", [t1]));
  await syncMirrorState(A, t1);
  check("close archives the post", archived.get(thread1) === true);
  check("closed tag applied", JSON.stringify(appliedTags.get(thread1)) === JSON.stringify(["closed", "urgent"]));
  await withTenant(A, (c) => c.query("UPDATE tickets SET status = 'open' WHERE id = $1", [t1]));
  await syncMirrorState(A, t1);
  check("reopen unarchives the post", archived.get(thread1) === false);

  // ── D6: reaction triage on the mirror post (the shared Slack map) ──────────
  const { canonicalEmojiName, getReactionMap } = await import("../src/classification.js");
  check("emoji canon: ✅ → white_check_mark", canonicalEmojiName("✅") === "white_check_mark");
  check("emoji canon: ✔️ strips VS-16", canonicalEmojiName("✔️") === "heavy_check_mark");
  check("emoji canon: :zzz: paste passes through", canonicalEmojiName(":zzz:") === "zzz");

  // READ-only on the tenant's live map (shared demo DB — never mutate classification tables here).
  const liveMap = await getReactionMap(A);
  const triageReady =
    liveMap["white_check_mark"] === "close" && liveMap["arrows_counterclockwise"] === "reopen" &&
    liveMap["zzz"] === "snooze" && liveMap["eyes"] === "assign_me";
  check("tenant reaction map carries the triage defaults", triageReady);

  if (triageReady) {
    calls.length = 0;
    // OP-only triage gate: a ✅ on a mid-thread reply (discordMessageId != the post's starter id, which
    // in a Discord forum post equals the thread id) must NOT triage — only the OP starter message does.
    // Regression guard: reacting on ANY message used to close the ticket, in a half-attributed state.
    const nonOpClose = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: "mirtest-dm-1", reactorId: "mirtest-user-bob", emoji: "✅", reactorRoleIds: [ROLE] });
    check("✅ on a non-OP message is refused", nonOpClose.reason === "not_starter_message" && !nonOpClose.action);
    const stillOpen = await withTenant(A, (c) => c.query("SELECT status FROM tickets WHERE id = $1", [t1]));
    check("✅ on a non-OP message did NOT close", stillOpen.rows[0].status === "open");

    // The OP starter message (discordMessageId === post_thread_id) DOES triage.
    const closeRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "✅", reactorRoleIds: [ROLE] });
    check("✅ triages close", closeRes.action === "close" && !closeRes.reason);
    const closedRow = await withTenant(A, (c) => c.query("SELECT status FROM tickets WHERE id = $1", [t1]));
    check("✅ closed the ticket", closedRow.rows[0].status === "closed");
    // The close's ticket.closed handler archives the post asynchronously.
    check("✅ archived the post", await waitFor(() => archived.get(thread1) === true));
    await drainDiscordRelay(); // the 🆗 ack is durable now (relay outbox), sent before the archive lands
    check("🆗 confirmation react", calls.some((c) => c.fn === "react" && c.args[2] === "🆗"));

    const gateRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-eve", emoji: "🔄", reactorRoleIds: [] });
    check("triage role gate blocks outsiders", gateRes.reason === "not_responder");

    const reopenRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "🔄", reactorRoleIds: [ROLE] });
    check("🔄 triages reopen", reopenRes.action === "reopen" && !reopenRes.reason);
    const reopened = await withTenant(A, (c) => c.query("SELECT status FROM tickets WHERE id = $1", [t1]));
    check("🔄 reopened the ticket", reopened.rows[0].status === "open");
    await flushMirrorSyncs(); // reopen requests a coalesced background sync
    check("🔄 unarchived the post", await waitFor(() => archived.get(thread1) === false));

    const snoozeRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "💤", reactorRoleIds: [ROLE] });
    check("💤 triages snooze", snoozeRes.action === "snooze" && !snoozeRes.reason);
    const snoozed = await withTenant(A, (c) => c.query("SELECT snoozed_until FROM tickets WHERE id = $1", [t1]));
    check("💤 set a future snooze", snoozed.rows[0].snoozed_until !== null && new Date(snoozed.rows[0].snoozed_until as string).getTime() > Date.now());

    // 👀 assign-to-me: unmarked reactor → helpful in-thread hint, no assignment.
    calls.length = 0;
    const noSeat = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "👀", reactorRoleIds: [ROLE] });
    check("👀 without a linked seat refuses", noSeat.action === "assign_me" && noSeat.reason === "no_seat");
    check("👀 refusal hints at Settings → Members", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("Settings → Members")));

    // Link the reactor to a real seat (snapshot/restore that seat's live mark — shared demo DB).
    const { upsertAgentChannelIdentity, removeAgentChannelIdentity, resolveTeammate } = await import("../src/discord-classify.js");
    const seat = await withTenant(A, (c) => c.query("SELECT id FROM users ORDER BY name ASC LIMIT 1"));
    const seatId = seat.rows[0].id as string;
    const prevMark = await withTenant(A, (c) => c.query(
      "SELECT external_id FROM agent_channel_identities WHERE user_id = $1 AND channel_type = 'discord'", [seatId]));
    await upsertAgentChannelIdentity(A, seatId, "mirtest-user-bob");
    check("teammate mark resolves the seat", (await resolveTeammate(A, "mirtest-user-bob")) === seatId);
    // No role passed — the explicit mark alone must clear the responder gate.
    const assignRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "👀", reactorRoleIds: [] });
    check("👀 assigns to the linked seat (mark bypasses role gate)", assignRes.action === "assign_me" && !assignRes.reason);
    const asg = await withTenant(A, (c) => c.query("SELECT assignee_id FROM tickets WHERE id = $1", [t1]));
    check("assignee persisted", asg.rows[0].assignee_id === seatId);

    // Removing a triage reaction undoes 👀 and 💤. The 🆗 goes once no reaction that triggers an action is left.
    const unreact = (reactorId: string, emoji: string, held: string[], discordMessageId = thread1) =>
      handleMirrorUnreaction({ guildId: GUILD, threadId: thread1, discordMessageId, reactorId, emoji, reactorRoleIds: [ROLE], heldEmojis: async () => held });
    const assignee = async () => (await withTenant(A, (c) => c.query("SELECT assignee_id, snoozed_until FROM tickets WHERE id = $1", [t1]))).rows[0];
    check("removing 👀 on a mid-thread message is ignored", (await unreact("mirtest-user-bob", "👀", [], "mirtest-dm-1")).reason === "not_starter_message" && (await assignee()).assignee_id === seatId);
    await unreact("mirtest-user-eve", "👀", ["💤"]);
    check("removing someone else's 👀 keeps the assignee", (await assignee()).assignee_id === seatId);
    calls.length = 0;
    const un = await unreact("mirtest-user-bob", "👀", ["💤"]);
    await drainDiscordRelay();
    check("removing 👀 unassigns the reactor", un.action === "assign_me" && !un.reason && (await assignee()).assignee_id === null);
    check("🆗 stays while 💤 is still on the message", !calls.some((c) => c.fn === "unreact" && c.args[2] === "🆗"));
    await unreact("mirtest-user-bob", "💤", ["💤"]);
    check("removing one of two 💤 keeps the snooze", (await assignee()).snoozed_until !== null);
    await unreact("mirtest-user-bob", "💤", ["👍"]);
    await drainDiscordRelay();
    check("removing the last 💤 unsnoozes", (await assignee()).snoozed_until === null);
    check("🆗 is removed once no triage reaction is left", calls.some((c) => c.fn === "unreact" && c.args[1] === thread1 && c.args[2] === "🆗"));
    // A click and an unclick before the relay drains deliver only the unclick.
    calls.length = 0;
    await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "👀", reactorRoleIds: [] });
    await unreact("mirtest-user-bob", "👀", []);
    await drainDiscordRelay();
    check("a quick 👀 click and unclick leaves it unassigned and without 🆗",
      (await assignee()).assignee_id === null && !calls.some((c) => c.fn === "react" && c.args[2] === "🆗") && calls.some((c) => c.fn === "unreact" && c.args[2] === "🆗"));
    await removeAgentChannelIdentity(A, seatId, "discord");
    if (prevMark.rowCount) await upsertAgentChannelIdentity(A, seatId, prevMark.rows[0].external_id as string);
    await sleep(300); // let close-event automations settle before cleanup

    // 🚫 spam triage — the reaction path must reach markConversationSpam. Regression guard for the
    // 0112 backfill of no_entry_sign->spam onto tenants seeded before it was a built-in default:
    // without the mapping the reaction resolved to `unmapped_emoji` and was silently dropped.
    check("tenant reaction map carries the spam default (0112 backfill)", liveMap["no_entry_sign"] === "spam");
    if (liveMap["no_entry_sign"] === "spam") {
      calls.length = 0;
      const spamRes = await handleMirrorReaction({ guildId: GUILD, threadId: thread1, discordMessageId: thread1, reactorId: "mirtest-user-bob", emoji: "🚫", reactorRoleIds: [ROLE] });
      check("🚫 triages spam", spamRes.action === "spam" && !spamRes.reason);
      const spammed = await withTenant(A, (c) => c.query("SELECT spam_at FROM tickets WHERE id = $1", [t1]));
      check("🚫 marked the ticket spam", spammed.rows[0].spam_at !== null);
      await drainDiscordRelay();
      check("🆗 confirmation react on spam", calls.some((c) => c.fn === "react" && c.args[2] === "🆗"));
      await unmarkConversationSpam(A, t1); // restore so the downstream direct-hook spam checks start clean
    }
  }

  // ── spam → Discord: a spammed conversation gets a notice + archive; restore reopens ────────
  // Direct hook (deterministic): onConversationSpam posts the notice then archives the post.
  calls.length = 0;
  archived.set(thread1, false);
  await onConversationSpam(A, t1, { actorId: null, blocked: true });
  check("spam posts a 'Marked as spam' notice", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("Marked as spam")));
  check("spam notice reports the sender was blocked", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("blocked")));
  check("spam archives the mirror post", archived.get(thread1) === true);

  calls.length = 0;
  await onConversationUnspam(A, t1);
  check("restore unarchives the mirror post", archived.get(thread1) === false);
  check("restore posts a 'Restored from spam' notice", calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("Restored from spam")));

  // End-to-end: markConversationSpam (shared by the web route AND the 🚫 reaction) reflects onto
  // Discord via the fire-and-forget hook — a settle-sleep like the promotion/close paths above.
  calls.length = 0;
  archived.set(thread1, false);
  await markConversationSpam(A, t1, { block: false, dropLead: false });
  await sleep(300);
  check("markConversationSpam reflects spam onto Discord (notice + archive)",
    calls.some((c) => c.fn === "postToThread" && String(c.args[1]).includes("Marked as spam")) && archived.get(thread1) === true);
  const lastTags = () => [...calls].reverse().find((c) => c.fn === "applyTags")?.args[1] as string[] | undefined;
  check("a spam post gets the spam tag in place of its status", lastTags()?.[0] === "spam");
  await syncMirrorState(A, t1);
  check("a sync keeps a spam post archived", archived.get(thread1) === true && lastTags()?.[0] === "spam");
  calls.length = 0;
  await unmarkConversationSpam(A, t1); // leave the ticket un-hidden for teardown
  await sleep(200);
  await flushMirrorSyncs();
  check("a restored post gets its status tag back", await waitFor(() => lastTags()?.[0] === "open"));

  // ── binding removal cascades its mirrors ───────────────────────────────────
  await replaceMirrorBindings(A, []);
  check("bindings cleared", (await listMirrorBindings(A)).length === 0);
  check("mirror rows cascade with the binding", (await getTicketMirror(A, t1)) === null);

  // Restore the owner's real bindings (see snapshot note above).
  if (realMirrorBindings.length) {
    await replaceMirrorBindings(A, realMirrorBindings.map((b) => ({
      guildId: b.guild_id, forumChannelId: b.forum_channel_id, enabled: b.enabled,
      responderRoleId: b.responder_role_id, attributionMode: (b.attribution_mode as "team" | "collaborator") ?? "team",
      attributionName: b.attribution_name ?? undefined, filter: b.filter ?? {},
    })));
  }

  await clean();
  await superPool.end();
  console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
