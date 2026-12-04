import pg from "pg";
import { appPool, relayPool, withTenant } from "@repo/db";
import {
  handleInboundMessage,
  routeOutbound,
  linkGuild,
  handleThreadCreate,
  handleMessageUpdate,
  handleMessageDelete,
  handleMessageEmbeds,
  type InboundDiscordMessage,
} from "../src/discord.js";
import { claimAnswer } from "../src/answer-claims.js";
import {
  classifyDiscordAuthor,
  setDiscordClassification,
  upsertAgentChannelIdentity,
  refuseDiscordRelink,
} from "../src/discord-classify.js";
import { listTickets } from "../src/tickets.js";
import { putPolicy, evaluateAutoreply } from "../src/autoreply.js";
import { createArticle } from "../src/kb.js";
import { suggestReply } from "../src/copilot.js";
import { ensureChunksCollection, ensureKbCollection } from "../src/search.js";

// Discord rework Phase 1 gate: proves thread = ticket (keyed on the thread id, not the contact),
// per-message external author identity, channel scoping (bindings), content-union ingest,
// the message/thread lifecycle handlers, and single-answer arbitration — all WITHOUT a live gateway.
// Exit 1 on any fail. Runs against the shared dev/stage DB, so all data is DISCTEST/disctest- prefixed.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const B = "22222222-2222-2222-2222-222222222222"; // Globex

const GUILD_A = "DISCTEST-guild-acme";
const GUILD_B = "DISCTEST-guild-globex";
const GUILD_UN = "DISCTEST-guild-unmapped";
const PARENT_BOUND = "disctest-parent-bound";
const PARENT_UNBOUND = "disctest-parent-unbound";
const PARENT_COMMUNITY = "disctest-parent-community"; // GUILD_A, mode='community' (Phase 3)
const PARENT_B_COMM = "disctest-parent-b-comm";       // GUILD_B community (deflect-once isolation)
const PARENT_B_STAFF = "disctest-parent-b-staff";     // GUILD_B staffed control
const MARK = "disctestwidgetzarquon";                 // distinctive KB word for deterministic retrieval

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}${got !== undefined ? ` — got: ${JSON.stringify(got)}` : ""}`);
  }
}

/** A thread inbound with the common Discord shape filled in. */
function thread(over: Partial<InboundDiscordMessage> & { threadId: string; discordMessageId: string; authorId: string }): InboundDiscordMessage {
  return {
    guildId: GUILD_A,
    channelId: over.threadId,          // a thread message's channelId IS the thread id (discord.js)
    content: "DISCTEST question",
    parentId: PARENT_BOUND,
    threadKind: "text_thread",
    authorDisplayName: "Nova",
    ...over,
  };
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
    await superPool.query("DELETE FROM answer_claims WHERE message_id IN (SELECT id FROM messages WHERE body LIKE 'DISCTEST%')");
    // Phase 3 (deflect-once): autoreply rows keyed on the DISCTEST thread-tickets — purge before the
    // tickets so nothing dangles (the AI agent reply the deflect posts carries no DISCTEST body).
    const discTickets = "SELECT id FROM tickets WHERE external_thread_id LIKE 'disctest-%' OR external_channel_id LIKE 'disctest-%'";
    await superPool.query(`DELETE FROM answer_claims WHERE message_id IN (SELECT id FROM messages WHERE ticket_id IN (${discTickets}))`);
    await superPool.query(`DELETE FROM autoreply_jobs WHERE ticket_id IN (${discTickets})`);
    await superPool.query(`DELETE FROM autoreply_queue WHERE ticket_id IN (${discTickets})`);
    await superPool.query(`DELETE FROM autoreply_decisions WHERE ticket_id IN (${discTickets})`);
    // Autoreplies queue Discord reply rows that no gateway delivers here, and another suite's drainer must not pick them up.
    await superPool.query(`DELETE FROM discord_relay_outbox WHERE ticket_id IN (${discTickets})`);
    await superPool.query(`DELETE FROM messages WHERE ticket_id IN (${discTickets})`);
    await superPool.query("DELETE FROM message_attachments WHERE storage_key LIKE 'disctest-%'");
    await superPool.query("DELETE FROM messages WHERE body LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM messages WHERE idempotency_key LIKE 'discord:disctest-%'");
    await superPool.query("DELETE FROM ticket_mirror_messages WHERE discord_message_id LIKE 'disctest-%'");
    await superPool.query("DELETE FROM ticket_notes WHERE body LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM tickets WHERE external_channel_id LIKE 'disctest-%'");
    await superPool.query("DELETE FROM tickets WHERE external_thread_id LIKE 'disctest-%'");
    await superPool.query("DELETE FROM outbox WHERE payload->'data'->>'body' LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM discord_channel_bindings WHERE guild_id LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM discord_links WHERE guild_id LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM agent_channel_identities WHERE external_id LIKE 'disctest-%'");
    await superPool.query("DELETE FROM kb_articles WHERE title LIKE 'DISCTEST%'");
    await superPool.query("DELETE FROM draft_traces WHERE query LIKE 'DISCTEST%'");
    // The deflect-once test drives tenant B's autoreply policy to 'auto'; reset it so the shared
    // tenant isn't left auto-answering (mirrors autoreply.test's policy cleanup).
    await superPool.query("DELETE FROM autoreply_policy WHERE tenant_id = $1", [B]);
  };
  await clean();

  // link two servers to two tenants; explicitly bind ONE parent channel per guild (allow-list mode).
  await linkGuild(GUILD_A, A);
  await linkGuild(GUILD_B, B);
  await relayPool.query(
    "INSERT INTO discord_channel_bindings (guild_id, channel_id, tenant_id, mode) VALUES ($1,$2,$3,'staffed') ON CONFLICT DO NOTHING",
    [GUILD_A, PARENT_BOUND, A],
  );

  // 1 — unmapped guild creates nothing (no leak)
  {
    const r = await handleInboundMessage(thread({ guildId: GUILD_UN, parentId: "disctest-parent-un", threadId: "disctest-thread-un", authorId: "u1", discordMessageId: "disctest-un-1", content: "DISCTEST nowhere" }));
    check("unmapped guild → handleInboundMessage returns null", r === null);
  }

  // 2 — two threads from the SAME author → TWO tickets (thread key, not contact-collapse)
  let ticketA1 = "", ticketA2 = "";
  {
    const r1 = await handleInboundMessage(thread({ threadId: "disctest-thread-a1", authorId: "cust-same", discordMessageId: "disctest-a1", content: "DISCTEST thread one" }));
    const r2 = await handleInboundMessage(thread({ threadId: "disctest-thread-a2", authorId: "cust-same", discordMessageId: "disctest-a2", content: "DISCTEST thread two" }));
    ticketA1 = r1?.ticketId ?? ""; ticketA2 = r2?.ticketId ?? "";
    check("two threads → two distinct tickets", Boolean(ticketA1) && Boolean(ticketA2) && ticketA1 !== ticketA2);
    check("thread ticket typed discord + keyed on the thread id", r1?.channelType === "discord" && r1?.externalChannelId === "disctest-thread-a1");
  }

  // 3 — two DIFFERENT authors in ONE thread → ONE ticket, two distinct external authors
  {
    const r1 = await handleInboundMessage(thread({ threadId: "disctest-thread-multi", authorId: "cust-x", authorDisplayName: "Xander", discordMessageId: "disctest-m1", content: "DISCTEST from x" }));
    const r2 = await handleInboundMessage(thread({ threadId: "disctest-thread-multi", authorId: "cust-y", authorDisplayName: "Yara", discordMessageId: "disctest-m2", content: "DISCTEST from y" }));
    check("two authors, one thread → one ticket", r1?.ticketId === r2?.ticketId && Boolean(r1?.ticketId));
    await withTenant(A, async (c) => {
      const m = await c.query(
        "SELECT author_external_name FROM messages WHERE ticket_id = $1 AND body LIKE 'DISCTEST%' ORDER BY created_at ASC",
        [r1!.ticketId],
      );
      const names = m.rows.map((x) => x.author_external_name as string);
      check("both external authors captured distinctly", names.includes("Xander") && names.includes("Yara"));
    });
  }

  // 4 — a thread whose parent is UNBOUND (guild is in allow-list mode) → no ticket
  {
    const r = await handleInboundMessage(thread({ parentId: PARENT_UNBOUND, threadId: "disctest-thread-unbound", authorId: "cust-z", discordMessageId: "disctest-ub-1", content: "DISCTEST general chatter" }));
    check("unbound-parent message → no ticket (scoping)", r === null);
  }

  // 5 — content union: attachment-only, embed-only, forum-title-only each still create a ticket
  {
    const att = await handleInboundMessage(thread({ threadId: "disctest-thread-att", authorId: "cust-a", discordMessageId: "disctest-att-1", content: "", attachments: [{ url: "disctest-cdn/pic.png", filename: "pic.png", contentType: "image/png", size: 1234 }] }));
    check("attachment-only message → ticket created", att !== null && !att.replay);
    const emb = await handleInboundMessage(thread({ threadId: "disctest-thread-emb", authorId: "cust-b", discordMessageId: "disctest-emb-1", content: "", embeds: [{ title: "DISCTEST embed title", description: null, url: null }] }));
    check("embed-only message → ticket created", emb !== null);
    const forum = await handleInboundMessage(thread({ threadId: "disctest-thread-forum", authorId: "cust-c", discordMessageId: "disctest-thread-forum", content: "", threadKind: "forum_post", threadName: "DISCTEST forum starter", parentId: PARENT_BOUND }));
    check("forum-title-only starter → ticket created", forum !== null);
    const image = await handleInboundMessage(thread({ threadId: "disctest-thread-forum", authorId: "cust-c", discordMessageId: "disctest-forum-2", content: "", threadKind: "forum_post", threadName: "DISCTEST forum starter", parentId: PARENT_BOUND, attachments: [{ url: "disctest-cdn/later.png", filename: "later.png", contentType: "image/png", size: 10 }] }));
    check("an image-only reply in a forum post is not given the title", image?.body === "[image]", image?.body);
    const titled = await handleInboundMessage(thread({ threadId: "disctest-thread-titled", authorId: "cust-t", discordMessageId: "disctest-titled-1", content: "DISCTEST opening line\nmore", threadKind: "forum_post", threadName: "DISCTEST forum title", parentId: PARENT_BOUND }));
    check("a forum post's title is its ticket's subject", titled?.subject === "DISCTEST forum title", titled?.subject);
  }

  // 6 - handleThreadCreate seats the owner of a text thread on a pre-created ticket. A forum post waits for its opening message.
  {
    const forumPost = await handleThreadCreate({
      guildId: GUILD_A, threadId: "disctest-thread-forum-seed", parentId: PARENT_BOUND, ownerId: "owner-1",
      name: "DISCTEST forum title", kind: "forum_post", ownerDisplayName: "Owner One",
    });
    check("a new forum post stores no title message", forumPost === null);
    const r = await handleThreadCreate({
      guildId: GUILD_A, threadId: "disctest-thread-seed", parentId: PARENT_BOUND, ownerId: "owner-1",
      name: "DISCTEST seeded thread", kind: "text_thread", ownerDisplayName: "Owner One",
    });
    check("handleThreadCreate seats a ticket", r !== null);
    await withTenant(A, async (c) => {
      const m = await c.query(
        "SELECT author_external_name FROM messages WHERE ticket_id = $1 LIMIT 1",
        [r!.ticketId],
      );
      check("seated message carries the owner identity", m.rows[0]?.author_external_name === "Owner One");
    });
  }

  // 7 — MessageUpdate edits in place (no new row); retarget-gate keeps whose_turn='us'
  {
    const r = await handleInboundMessage(thread({ threadId: "disctest-thread-edit", authorId: "cust-e", discordMessageId: "disctest-edit-1", content: "DISCTEST original" }));
    const before = r!.messageId;
    const ok = await handleMessageUpdate({ guildId: GUILD_A, messageId: "disctest-edit-1", newContent: "DISCTEST edited body" });
    check("handleMessageUpdate returns true", ok === true);
    await withTenant(A, async (c) => {
      const m = await c.query("SELECT id, body FROM messages WHERE idempotency_key = 'discord:disctest-edit-1'");
      check("edit updates the SAME row in place", m.rowCount === 1 && m.rows[0].id === before && m.rows[0].body === "DISCTEST edited body");
      const t = await c.query("SELECT whose_turn FROM tickets WHERE id = $1", [r!.ticketId]);
      check("Discord customer reply → whose_turn='us' (retarget-gate kept)", t.rows[0].whose_turn === "us");
    });
    // An edit is stored readable, like a new message, and an edit without text keeps the stored body.
    await handleMessageUpdate({ guildId: GUILD_A, messageId: "disctest-edit-1", newContent: "DISCTEST edited <:pepe:123456789> at <t:1792954800>" });
    const blank = await handleMessageUpdate({ guildId: GUILD_A, messageId: "disctest-edit-1", newContent: "  " });
    await withTenant(A, async (c) => {
      const m = await c.query("SELECT body FROM messages WHERE idempotency_key = 'discord:disctest-edit-1'");
      check("an edit converts Discord tokens", m.rows[0].body === "DISCTEST edited :pepe: at 25 Oct 2026 19:00 UTC", m.rows[0].body);
      check("an edit without text is ignored", blank === false);
    });
  }

  // 7b — stickers and polls become readable lines instead of being dropped
  {
    const sticker = await handleInboundMessage(thread({ threadId: "disctest-thread-sticker", authorId: "cust-s", discordMessageId: "disctest-sticker-1", content: "", stickers: ["wave"] }));
    const poll = await handleInboundMessage(thread({ threadId: "disctest-thread-poll", authorId: "cust-p", discordMessageId: "disctest-poll-1", content: "DISCTEST vote please", poll: "Which plan?" }));
    await withTenant(A, async (c) => {
      const s = await c.query("SELECT body FROM messages WHERE idempotency_key = 'discord:disctest-sticker-1'");
      check("a sticker-only message is ingested as a placeholder", !!sticker && s.rows[0]?.body === "[sticker: wave]", s.rows[0]?.body);
      const p = await c.query("SELECT body FROM messages WHERE idempotency_key = 'discord:disctest-poll-1'");
      check("a poll keeps its text and adds its question", !!poll && p.rows[0]?.body === "DISCTEST vote please\n\n[poll: Which plan?]", p.rows[0]?.body);
    });
    // Adding text to a sticker-only message keeps its sticker line.
    await handleMessageUpdate({ guildId: GUILD_A, messageId: "disctest-sticker-1", newContent: "DISCTEST hello", stickers: ["wave"] });
    await withTenant(A, async (c) => {
      const s = await c.query("SELECT body FROM messages WHERE idempotency_key = 'discord:disctest-sticker-1'");
      check("an edit keeps the sticker line", s.rows[0]?.body === "DISCTEST hello\n\n[sticker: wave]", s.rows[0]?.body);
    });
  }

  // 7c — a GIF preview is stored once on its message, also when Discord sends it again or adds it later
  {
    // A host outside the copy allowlist keeps the test off the network, and the row keeps the URL.
    const gif = { url: "https://example.invalid/a.mp4", filename: "gif.mp4", contentType: "video/mp4", size: 0, embedUrl: "https://tenor.com/view/disctest-gif" };
    const r = await handleInboundMessage(thread({ threadId: "disctest-thread-gif", authorId: "cust-g", discordMessageId: "disctest-gif-1", content: gif.embedUrl, attachments: [gif] }));
    await handleMessageEmbeds(GUILD_A, "disctest-gif-1", [gif]);
    const late = await handleInboundMessage(thread({ threadId: "disctest-thread-gif2", authorId: "cust-g2", discordMessageId: "disctest-gif-2", content: "https://tenor.com/view/disctest-late" }));
    await handleMessageEmbeds(GUILD_A, "disctest-gif-2", [{ ...gif, embedUrl: "https://tenor.com/view/disctest-late" }]);
    await withTenant(A, async (c) => {
      const once = await c.query("SELECT embed_url FROM message_attachments WHERE message_id = $1", [r!.messageId]);
      check("a GIF preview is stored once with the page it previews", once.rowCount === 1 && once.rows[0].embed_url === gif.embedUrl, once.rows);
      const added = await c.query("SELECT embed_url FROM message_attachments WHERE message_id = $1", [late!.messageId]);
      check("a preview that arrives in an update is added to its message", added.rowCount === 1 && added.rows[0].embed_url === "https://tenor.com/view/disctest-late", added.rows);
    });
  }

  // 8 — MessageDelete tombstones + closes a sole-customer-message ticket
  {
    const r = await handleInboundMessage(thread({ threadId: "disctest-thread-del", authorId: "cust-d", discordMessageId: "disctest-del-1", content: "DISCTEST to be deleted" }));
    const ok = await handleMessageDelete({ guildId: GUILD_A, messageId: "disctest-del-1" });
    check("handleMessageDelete returns true", ok === true);
    await withTenant(A, async (c) => {
      const m = await c.query("SELECT deleted_at FROM messages WHERE idempotency_key = 'discord:disctest-del-1'");
      check("deleted message is soft-tombstoned (row kept)", m.rowCount === 1 && m.rows[0].deleted_at !== null);
      const t = await c.query("SELECT status FROM tickets WHERE id = $1", [r!.ticketId]);
      check("sole-message delete closes the ticket", t.rows[0].status === "closed");
    });
  }

  // 9 — redelivery of the same discord message id dedupes
  {
    const r = await handleInboundMessage(thread({ threadId: "disctest-thread-a1", authorId: "cust-same", discordMessageId: "disctest-a1", content: "DISCTEST thread one" }));
    check("replayed discord message id → replay=true", r?.replay === true);
  }

  // 10 — cross-tenant isolation holds
  {
    await relayPool.query(
      "INSERT INTO discord_channel_bindings (guild_id, channel_id, tenant_id, mode) VALUES ($1,$2,$3,'staffed') ON CONFLICT DO NOTHING",
      [GUILD_B, "disctest-parent-b", B],
    );
    const r = await handleInboundMessage(thread({ guildId: GUILD_B, parentId: "disctest-parent-b", threadId: "disctest-thread-b", authorId: "gcust", discordMessageId: "disctest-b-1", content: "DISCTEST globex only" }));
    check("globex guild resolves + ingests", r !== null && r?.channelType === "discord");
    await withTenant(A, async (c) => {
      const t = await c.query("SELECT count(*)::int AS n FROM tickets WHERE external_thread_id = 'disctest-thread-b'");
      check("Acme cannot see Globex's discord thread-ticket (isolation)", t.rows[0].n === 0);
    });
  }

  // 11 — arbitration primitive: exactly one claimant wins a turn
  {
    const mid = "00000000-0000-0000-0000-0000000000aa";
    await superPool.query("DELETE FROM answer_claims WHERE message_id = $1", [mid]); // super: app_user has no DELETE on answer_claims (prune is event_relay's job)
    const first = await claimAnswer(A, mid, "autoreply");
    const second = await claimAnswer(A, mid, "automations");
    check("first claimant wins the turn", first === true);
    check("second claimant stands down (already claimed)", second === false);
    await superPool.query("DELETE FROM answer_claims WHERE message_id = $1", [mid]); // super: app_user has no DELETE on answer_claims (prune is event_relay's job)
  }

  // 12 — outbound routing seam is unchanged (mock sender)
  {
    const cap: { channelId: string; content: string }[] = [];
    const send = async (channelId: string, content: string) => { cap.push({ channelId, content }); };
    const okd = await routeOutbound({ channelType: "discord", externalChannelId: "disctest-thread-a1" }, "DISCTEST agent reply", send);
    check("routeOutbound delivers to the thread channel", okd.delivered === true && cap.length === 1 && cap[0].channelId === "disctest-thread-a1");
    const nond = await routeOutbound({ channelType: "synthetic", externalChannelId: null }, "hi", send);
    check("routeOutbound no-ops for non-discord", nond.delivered === false && cap.length === 1);
    const disc = await routeOutbound({ channelType: "discord", externalChannelId: "disctest-thread-a1" }, "hi", null);
    check("routeOutbound reports disconnected when the gateway is off", disc.delivered === false && disc.reason === "discord-disconnected");
  }

  // ── Phase 2 — identity classification ──────────────────────────────────────
  const TEAM_ROLE = "disctest-role-team";
  const RESP_ROLE = "disctest-role-resp";
  const IGN_ROLE = "disctest-role-ignore";
  await setDiscordClassification(GUILD_A, A, {
    teamRoleIds: [TEAM_ROLE],
    responderRoleIds: [RESP_ROLE],
    ignoreRoleIds: [IGN_ROLE],
  });

  // 13 — a community responder (responder role) → author_kind 'community', NO phantom contact, AI
  //      stands down (whose_turn flips to 'customer'); still a first-class message identity.
  {
    const r = await handleInboundMessage(thread({
      threadId: "disctest-thread-comm", authorId: "mod-1", authorDisplayName: "ModMona",
      discordMessageId: "disctest-comm-1", content: "DISCTEST mod answer", roleIds: [RESP_ROLE],
    }));
    check("community responder → ingested (not dropped)", r !== null);
    await withTenant(A, async (c) => {
      const m = await c.query(
        "SELECT author_type, author_kind, author_contact_id, author_external_name FROM messages WHERE idempotency_key = 'discord:disctest-comm-1'",
      );
      check("community message is author_kind='community'", m.rows[0]?.author_kind === "community");
      check("community message is author_type='agent' (an answer)", m.rows[0]?.author_type === "agent");
      check("community responder mints NO phantom contact", m.rows[0]?.author_contact_id === null);
      check("community responder kept as a message-level identity", m.rows[0]?.author_external_name === "ModMona");
      const t = await c.query("SELECT whose_turn, contact_id FROM tickets WHERE external_thread_id = 'disctest-thread-comm'");
      check("community answer stands the AI down (whose_turn='customer')", t.rows[0]?.whose_turn === "customer");
      check("mod-first community thread ticket has no customer contact", t.rows[0]?.contact_id === null);
    });
  }

  // 14 — a team-role member (no registered seat) → author_type 'agent'/author_kind 'agent', no seat id.
  {
    const r = await handleInboundMessage(thread({
      threadId: "disctest-thread-team", authorId: "staff-noseat", authorDisplayName: "StaffSam",
      discordMessageId: "disctest-team-1", content: "DISCTEST team reply", roleIds: [TEAM_ROLE],
    }));
    check("team-role member → ingested as agent", r !== null);
    await withTenant(A, async (c) => {
      const m = await c.query("SELECT author_kind, author_id, author_contact_id FROM messages WHERE idempotency_key = 'discord:disctest-team-1'");
      check("team-role message is author_kind='agent'", m.rows[0]?.author_kind === "agent");
      check("team-role member with no seat has null author_id", m.rows[0]?.author_id === null);
      check("team-role member mints no phantom contact", m.rows[0]?.author_contact_id === null);
    });
  }

  // 15 — an ignore-role author is dropped entirely.
  {
    const r = await handleInboundMessage(thread({
      threadId: "disctest-thread-ign", authorId: "botlike", discordMessageId: "disctest-ign-1",
      content: "DISCTEST noise", roleIds: [IGN_ROLE],
    }));
    check("ignore-role author → dropped (null)", r === null);
  }

  // 16 — explicit teammate mark (agent_channel_identities) resolves the Noola seat, and OUTRANKS a
  //      role (precedence explicit-mark > role): even carrying the responder role, they stay a seated agent.
  {
    const u = await superPool.query("SELECT id FROM users WHERE tenant_id = $1 LIMIT 1", [A]);
    const seatId = u.rows[0]?.id as string | undefined;
    check("a Noola user exists to seat the teammate", Boolean(seatId));
    if (seatId) {
      await upsertAgentChannelIdentity(A, seatId, "disctest-teammate-1");
      const r = await handleInboundMessage(thread({
        threadId: "disctest-thread-seat", authorId: "disctest-teammate-1", authorDisplayName: "SeatedSue",
        discordMessageId: "disctest-seat-1", content: "DISCTEST seated reply", roleIds: [RESP_ROLE],
      }));
      check("registered teammate → ingested as agent", r !== null);
      await withTenant(A, async (c) => {
        const m = await c.query("SELECT author_kind, author_id FROM messages WHERE idempotency_key = 'discord:disctest-seat-1'");
        check("teammate mark resolves the Noola seat (author_id set)", m.rows[0]?.author_id === seatId);
        check("explicit mark outranks the responder role (author_kind='agent')", m.rows[0]?.author_kind === "agent");
      });
    }
  }

  // 16b - a teammate who links their Discord id later gets their earlier messages, which were stored as a customer's.
  {
    const u = await superPool.query("SELECT id FROM users WHERE tenant_id = $1 LIMIT 1", [A]);
    const seatId = u.rows[0]?.id as string | undefined;
    if (seatId) {
      const asked = await handleInboundMessage(thread({
        threadId: "disctest-thread-late", authorId: "disctest-customer-late", authorDisplayName: "Asker",
        discordMessageId: "disctest-late-1", content: "DISCTEST late question",
      }));
      await handleInboundMessage(thread({
        threadId: "disctest-thread-late", authorId: "disctest-teammate-late", authorDisplayName: "LateLinker",
        discordMessageId: "disctest-late-2", content: "DISCTEST late teammate answer",
      }));
      const ticketId = asked!.ticketId;
      const before = await superPool.query("SELECT author_type FROM messages WHERE idempotency_key = 'discord:disctest-late-2'");
      check("an unlinked teammate without a team role is stored as a customer", before.rows[0]?.author_type === "customer");
      await superPool.query("INSERT INTO gap_reviews (tenant_id, ticket_id, conversation) VALUES ($1, $2, 'questions')", [A, ticketId]);
      const gapId = (await superPool.query(
        "INSERT INTO knowledge_gaps (tenant_id, question, kind) VALUES ($1, 'DISCTEST late gap', 'docs_missing') RETURNING id", [A],
      )).rows[0].id as string;
      await superPool.query("INSERT INTO knowledge_gap_questions (tenant_id, gap_id, ticket_id, question, kind) VALUES ($1, $2, $3, 'DISCTEST late gap', 'docs_missing')", [A, gapId, ticketId]);
      // In a second conversation the customer writes after the teammate, so it still waits on the team.
      await handleInboundMessage(thread({
        threadId: "disctest-thread-late2", authorId: "disctest-teammate-late", authorDisplayName: "LateLinker",
        discordMessageId: "disctest-late2-1", content: "DISCTEST late teammate first",
      }));
      const later = await handleInboundMessage(thread({
        threadId: "disctest-thread-late2", authorId: "disctest-customer-late", authorDisplayName: "Asker",
        discordMessageId: "disctest-late2-2", content: "DISCTEST late customer last",
      }));
      // A team-role reply that has no seat yet, and a note that the teammate wrote in the mirror post.
      await superPool.query(
        `INSERT INTO messages (tenant_id, ticket_id, author_type, author_kind, author_external_id, author_external_name, body, idempotency_key, channel_type, created_at)
         VALUES ($1, $2, 'agent', 'agent', 'disctest-teammate-late', 'LateLinker', 'DISCTEST seatless team reply', 'discord:disctest-late-3', 'discord', now() - interval '1 hour')`,
        [A, ticketId],
      );
      const noteId = (await superPool.query(
        "INSERT INTO ticket_notes (tenant_id, ticket_id, author_name, body) VALUES ($1, $2, 'LateLinker (Discord)', 'DISCTEST mirror note') RETURNING id", [A, ticketId],
      )).rows[0].id as string;
      await superPool.query(
        `INSERT INTO ticket_mirror_messages (discord_message_id, tenant_id, ticket_id, post_thread_id, author_discord_id, author_display_name, body, note_id)
         VALUES ('disctest-late-note', $1, $2, 'disctest-post-late', 'disctest-teammate-late', 'LateLinker', 'DISCTEST mirror note', $3)`,
        [A, ticketId, noteId],
      );
      await upsertAgentChannelIdentity(A, seatId, "disctest-teammate-late");
      const after = await superPool.query(
        "SELECT idempotency_key, author_type, author_kind, author_id, author_contact_id FROM messages WHERE ticket_id = $1 ORDER BY created_at", [ticketId],
      );
      const teammate = after.rows.find((m) => m.idempotency_key === "discord:disctest-late-2");
      const customer = after.rows.find((m) => m.idempotency_key === "discord:disctest-late-1");
      check("linking the id turns the earlier message into the teammate's reply",
        teammate?.author_type === "agent" && teammate.author_kind === "agent" && teammate.author_id === seatId && teammate.author_contact_id !== null, teammate);
      check("the customer's own message stays the customer's", customer?.author_type === "customer", customer);
      const t = await superPool.query("SELECT whose_turn FROM tickets WHERE id = $1", [ticketId]);
      check("the conversation now waits on the customer", t.rows[0]?.whose_turn === "customer", t.rows[0]);
      const t2 = await superPool.query("SELECT whose_turn FROM tickets WHERE id = $1", [later!.ticketId]);
      check("a conversation where the customer wrote last still waits on the team", t2.rows[0]?.whose_turn === "us", t2.rows[0]);
      const reviews = await superPool.query("SELECT 1 FROM gap_reviews WHERE ticket_id = $1", [ticketId]);
      const filed = await superPool.query("SELECT 1 FROM knowledge_gap_questions WHERE ticket_id = $1", [ticketId]);
      check("the conversation's gap review starts over", reviews.rowCount === 0 && filed.rowCount === 0);
      await superPool.query("DELETE FROM knowledge_gaps WHERE id = $1", [gapId]);
      const seated = await superPool.query("SELECT author_id, author_kind FROM messages WHERE idempotency_key = 'discord:disctest-late-3'");
      check("a team reply without a seat gets the teammate", seated.rows[0]?.author_id === seatId && seated.rows[0]?.author_kind === "agent", seated.rows[0]);
      const note = await superPool.query("SELECT author_id FROM ticket_notes WHERE id = $1", [noteId]);
      check("a mirror note that the teammate wrote gets the teammate", note.rows[0]?.author_id === seatId, note.rows[0]);
      await upsertAgentChannelIdentity(A, seatId, "disctest-teammate-late");
      const again = await superPool.query("SELECT author_id FROM messages WHERE idempotency_key = 'discord:disctest-late-2'");
      check("linking the same id again changes nothing", again.rows[0]?.author_id === seatId);
    }
  }

  // 16c - an id that another member holds moves only when the caller manages that member.
  {
    const members = (await superPool.query(`SELECT "userId" AS id, role FROM "member" WHERE "organizationId" = $1`, [A])).rows as Array<{ id: string; role: string }>;
    const owner = members.find((m) => m.role === "owner");
    const other = members.find((m) => m.role !== "owner");
    if (owner && other) {
      await upsertAgentChannelIdentity(A, owner.id, "disctest-owner-id");
      const byAdmin = await refuseDiscordRelink(A, { userId: other.id, role: "admin" }, other.id, "disctest-owner-id");
      check("an admin cannot take an owner's Discord id", byAdmin?.status === 409, byAdmin);
      check("an owner can move it", (await refuseDiscordRelink(A, { userId: owner.id, role: "owner" }, other.id, "disctest-owner-id")) === null);
      check("linking the id to its own holder is fine", (await refuseDiscordRelink(A, { userId: other.id, role: "admin" }, owner.id, "disctest-owner-id")) === null);
      check("an id nobody holds is free", (await refuseDiscordRelink(A, { userId: other.id, role: "admin" }, other.id, "disctest-free-id")) === null);
    }
  }

  // 17 — classifier unit: default (no roles) → customer/seeker; unconfigured guild → customer.
  {
    const seeker = await classifyDiscordAuthor({ tenantId: A, guildId: GUILD_A, authorId: "rando", roleIds: [] });
    check("no-role author classifies as a customer/seeker", seeker.authorType === "customer" && seeker.authorKind === "customer");
    const resp = await classifyDiscordAuthor({ tenantId: A, guildId: GUILD_A, authorId: "mod-2", roleIds: [RESP_ROLE] });
    check("responder role classifies as community", resp.authorKind === "community" && resp.authorType === "agent");
  }

  // ── Phase 3 — operating modes (staffed / community) ────────────────────────────────────────
  // Flipping a binding to mode='community' turns on the community contract: the thread is still
  // ingested (record + KB + analytics) with support_mode='community' frozen at create, but it is
  // NOT agent work (excluded from the needs-reply queue) and the AI "deflects once" (§5.1/§5.5).
  await relayPool.query(
    "INSERT INTO discord_channel_bindings (guild_id, channel_id, tenant_id, mode) VALUES ($1,$2,$3,'community') ON CONFLICT DO NOTHING",
    [GUILD_A, PARENT_COMMUNITY, A],
  );

  // 18 — community activation: a community-bound channel is INGESTED (not dropped, as in Phase 1),
  //      the ticket freezes support_mode='community', and whose_turn stays 'us' (deflect-eligible).
  let commTicketId: string | null = null;
  {
    const comm = await handleInboundMessage(thread({
      parentId: PARENT_COMMUNITY, threadId: "disctest-thread-commmode", authorId: "seeker-c",
      discordMessageId: "disctest-commmode-1", content: "DISCTEST community question", skipAutoreply: true,
    }));
    check("community-bound channel → still ingested (Phase 3, not dropped)", comm !== null);
    commTicketId = comm?.ticketId ?? null;
    await withTenant(A, async (c) => {
      const t = await c.query("SELECT support_mode, whose_turn FROM tickets WHERE external_thread_id = 'disctest-thread-commmode'");
      check("community thread freezes support_mode='community'", t.rows[0]?.support_mode === "community");
      check("community thread keeps whose_turn='us' (deflect-eligible, §5.1)", t.rows[0]?.whose_turn === "us");
    });
  }

  // 19 — read-site sweep: a staffed thread shows in the needs-reply queue; a community thread does NOT.
  {
    const staffed = await handleInboundMessage(thread({
      threadId: "disctest-thread-staffnr", authorId: "seeker-s",
      discordMessageId: "disctest-staffnr-1", content: "DISCTEST staffed needs-reply", skipAutoreply: true,
    }));
    const rows = await listTickets(A, "needs_reply");
    const ids = rows.map((r) => r.id);
    check("staffed thread appears in the needs-reply queue", staffed !== null && ids.includes(staffed!.ticketId));
    check("community thread EXCLUDED from the needs-reply queue (read-site sweep)", commTicketId !== null && !ids.includes(commTicketId));
  }

  // 20 — deflect once (§5.5): on tenant B, a community thread auto-answers AT MOST once — the second
  //      customer turn is capped even though max_auto_per_thread is 3; a staffed control still answers
  //      the second turn (the clamp is community-specific). Uses real retrieval (KB-corroborated).
  {
    await ensureChunksCollection();
    await ensureKbCollection();
    await relayPool.query(
      "INSERT INTO discord_channel_bindings (guild_id, channel_id, tenant_id, mode) VALUES ($1,$2,$3,'community'),($1,$4,$3,'staffed') ON CONFLICT DO NOTHING",
      [GUILD_B, PARENT_B_COMM, B, PARENT_B_STAFF],
    );
    await createArticle(B, "DISCTEST Widgets guide", `The ${MARK} dashboard widget shows recent activity; drag its corner to resize and the layout saves per user.`, null, { visibility: "public" });
    // auto mode, discord channel auto, configured thread cap 3 → only the community clamp limits to 1.
    await putPolicy(B, {
      mode: "auto", channel_modes: { discord: "auto", synthetic: "auto" },
      min_agreement: 1, min_top_score: 0, min_confidence: null, max_auto_per_thread: 3, kill_switch: false,
    }, { sweep: false });

    const strong = `DISCTEST how do I set up the ${MARK} dashboard widget on my home screen?`;
    const bComm = (dm: string, tid: string) => thread({
      guildId: GUILD_B, parentId: PARENT_B_COMM, threadId: tid, authorId: "seeker-bc",
      discordMessageId: dm, content: strong, skipAutoreply: true,
    });
    // Ingest turn 1 (skipAutoreply → no hook race), then warm retrieval before evaluating.
    const c1 = await handleInboundMessage(bComm("disctest-deflect-1", "disctest-thread-bdeflect"));
    let agreement = 0;
    for (let i = 0; i < 25 && c1; i++) {
      const s = await suggestReply(B, c1.ticketId);
      agreement = s.retrieval.agreement;
      if (agreement >= 1 && s.citations.length >= 1) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    check("deflect-once: retrieval corroborates the seeded KB (agreement >= 1)", agreement >= 1);
    const first = c1 ? await evaluateAutoreply(B, c1.ticketId, c1.messageId) : null;
    check("deflect-once: first community turn auto-sends", first?.outcome === "auto_sent");
    // Turn 2 in the SAME community thread → the community clamp (effective cap 1) suppresses it.
    const c2 = await handleInboundMessage(bComm("disctest-deflect-2", "disctest-thread-bdeflect"));
    const second = c2 ? await evaluateAutoreply(B, c2.ticketId, c2.messageId) : null;
    check("deflect-once: second community turn suppressed by the thread cap", second?.outcome === "suppressed");
    check("deflect-once: suppression reason is thread_cap (clamped to 1)", second?.reason === "thread_cap");

    // Staffed control: same policy (cap 3), a second turn is NOT capped at 1 → the clamp is community-only.
    const bStaff = (dm: string) => thread({
      guildId: GUILD_B, parentId: PARENT_B_STAFF, threadId: "disctest-thread-bstaff", authorId: "seeker-bs",
      discordMessageId: dm, content: strong, skipAutoreply: true,
    });
    const s1 = await handleInboundMessage(bStaff("disctest-staff-1"));
    const sr1 = s1 ? await evaluateAutoreply(B, s1.ticketId, s1.messageId) : null;
    check("staffed control: first turn auto-sends", sr1?.outcome === "auto_sent");
    const s2 = await handleInboundMessage(bStaff("disctest-staff-2"));
    const sr2 = s2 ? await evaluateAutoreply(B, s2.ticketId, s2.messageId) : null;
    check("staffed control: second turn is NOT capped at 1 (community clamp is mode-specific)", sr2?.reason !== "thread_cap");
  }

  await clean();
  await superPool.end();
  await appPool.end();
  await relayPool.end();

  if (failures > 0) {
    console.error(`\nDISCORD PHASE 1-3: ${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nDISCORD PHASE 1-3: all checks green");
}

main().catch((e) => {
  console.error("discord test ERROR", e);
  process.exit(1);
});
