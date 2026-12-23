import pg from "pg";
import { appPool, withTenant } from "@repo/db";
import {
  handleInboundEmail,
  linkEmailRoute,
  broadcastReplyAddress,
  parseInboundAddress,
} from "../src/email.js";
import { listTickets } from "../src/tickets.js";
import { ingestInbound } from "../src/ingest.js";

// Replies to a broadcast. A broadcast email carries a signed `+b.<recipientRow>` Reply-To.
// A send opens an `outbound_pending` conversation per recipient (0117), and a reply with the token lands on it and promotes it once.
// A widget chat or a fresh email from the recipient opens its own ticket.
// For a send without that conversation, the reply opens a ticket by contact threading and is tagged with the broadcast (0116).
// A forged token routes by the base address only, and the first broadcast that a ticket answers stays its origin.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo

const ROUTE = "bcastpromo-support@route.test";
const CUST = "bcastpromo-cust@example.test";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}`); }
}

async function main() {
  const superPool = new pg.Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), database: process.env.DB_NAME,
    user: process.env.DB_SUPER_USER, password: process.env.DB_SUPER_PASSWORD, max: 1,
  });
  // Delete order matters: messages carry a composite (tenant_id, author_contact_id) FK to contacts
  // with ON DELETE SET NULL — dropping a still-referenced contact would try to null the NOT-NULL
  // tenant_id. Clear messages (then tickets) before contacts so nothing references them.
  // linkEmailRoute replaces a tenant's route, so the seeded one is put back afterwards.
  const savedRoutes = (await superPool.query("SELECT address, tenant_id FROM email_routes WHERE tenant_id = ANY($1::uuid[]) AND address <> $2", [[A], ROUTE])).rows;
  const clean = async () => {
    await superPool.query("DELETE FROM messages WHERE idempotency_key LIKE 'email:bcastpromo-%'");
    await superPool.query("DELETE FROM tickets WHERE external_channel_id LIKE 'bcastpromo-%'");
    await superPool.query("DELETE FROM broadcast_recipients WHERE handle LIKE 'bcastpromo-%'");
    await superPool.query("DELETE FROM broadcasts WHERE subject LIKE 'BCASTPROMO%'");
    await superPool.query("DELETE FROM contacts WHERE email LIKE 'bcastpromo-%'");
    await superPool.query("DELETE FROM email_routes WHERE address = $1", [ROUTE]);
    for (const r of savedRoutes) {
      await superPool.query("INSERT INTO email_routes (address, tenant_id) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING", [r.address, r.tenant_id]);
    }
  };
  await clean();

  await linkEmailRoute(ROUTE, A);

  // ── pure token round-trip ──────────────────────────────────────────────────
  {
    const rid = "11111111-2222-3333-4444-555555555555";
    const addr = broadcastReplyAddress(ROUTE, rid);
    const p = parseInboundAddress(addr);
    check("`+b.` token round-trips to the recipient id", p.broadcastRecipientId === rid && p.ticketId === null);
    check("`+b.` base strips the plus-tag back to the route address", p.base === ROUTE.toLowerCase());
    // forge: flip a hex char of the signature → must not verify
    const forged = addr.replace(/\.([0-9a-f])([0-9a-f]{9})@/i, (_m, a, rest) => `.${a === "0" ? "1" : "0"}${rest}@`);
    const pf = parseInboundAddress(forged);
    check("forged `+b.` signature yields no recipient id (routes by base only)", pf.broadcastRecipientId === null && pf.base === ROUTE.toLowerCase());
  }

  // seed a broadcast + recipient row (contact) under tenant A
  const seed = async (subject: string) => {
    const b = await superPool.query(
      "INSERT INTO broadcasts (tenant_id, subject, status, channel) VALUES ($1,$2,'sent','email') RETURNING id",
      [A, subject],
    );
    const broadcastId = b.rows[0].id as string;
    const co = await superPool.query(
      "INSERT INTO contacts (tenant_id, email, name) VALUES ($1,$2,'Promo Lead') RETURNING id",
      [A, CUST],
    );
    const contactId = co.rows[0].id as string;
    const rc = await superPool.query(
      "INSERT INTO broadcast_recipients (tenant_id, broadcast_id, contact_id, handle, status) VALUES ($1,$2,$3,$4,'sent') RETURNING id",
      [A, broadcastId, contactId, CUST],
    );
    return { broadcastId, recipientId: rc.rows[0].id as string };
  };

  // ── reply to a broadcast promotes to a tagged ticket ────────────────────────
  const { broadcastId, recipientId } = await seed("BCASTPROMO launch");
  {
    const to = broadcastReplyAddress(ROUTE, recipientId);
    const r = await handleInboundEmail({
      messageId: "bcastpromo-reply-1", from: CUST, to,
      subject: "Re: BCASTPROMO launch", body: "BCASTPROMO yes I'm interested",
    });
    check("reply to a broadcast ingests a ticket", r !== null && r?.replay === false && r?.ticketCreated === true);
    const tid = r?.ticketId ?? "";
    await withTenant(A, async (c) => {
      const t = await c.query(
        "SELECT source_broadcast_id, source_broadcast_recipient_id FROM tickets WHERE id = $1", [tid],
      );
      check(
        "materialized ticket is tagged with the broadcast origin",
        t.rowCount === 1 &&
          t.rows[0].source_broadcast_id === broadcastId &&
          t.rows[0].source_broadcast_recipient_id === recipientId,
      );
    });
  }

  // ── first-origin-wins: a reply to a SECOND broadcast onto the same open ticket does not clobber ──
  {
    // seed a second broadcast; reuse the same contact (its open ticket from above still exists)
    const b2 = await superPool.query(
      "INSERT INTO broadcasts (tenant_id, subject, status, channel) VALUES ($1,'BCASTPROMO second','sent','email') RETURNING id",
      [A],
    );
    const co = await superPool.query("SELECT id FROM contacts WHERE tenant_id=$1 AND email=$2", [A, CUST]);
    const rc2 = await superPool.query(
      "INSERT INTO broadcast_recipients (tenant_id, broadcast_id, contact_id, handle, status) VALUES ($1,$2,$3,$4,'sent') RETURNING id",
      [A, b2.rows[0].id, co.rows[0].id, CUST],
    );
    const to2 = broadcastReplyAddress(ROUTE, rc2.rows[0].id as string);
    const r2 = await handleInboundEmail({
      messageId: "bcastpromo-reply-2", from: CUST, to: to2,
      subject: "Re: BCASTPROMO second", body: "BCASTPROMO also this one",
    });
    check("second reply threads onto the SAME contact ticket", r2?.ticketId !== undefined);
    await withTenant(A, async (c) => {
      const t = await c.query(
        "SELECT source_broadcast_id FROM tickets WHERE id = $1", [r2?.ticketId ?? ""],
      );
      check("first broadcast origin is preserved (no clobber)", t.rows[0]?.source_broadcast_id === broadcastId);
    });
  }

  // ── forged `+b.` token in a live reply → normal ticket, NO stamp ────────────
  {
    const good = broadcastReplyAddress(ROUTE, recipientId);
    const forged = good.replace(/\.([0-9a-f])([0-9a-f]{9})@/i, (_m, a, rest) => `.${a === "0" ? "1" : "0"}${rest}@`);
    const r = await handleInboundEmail({
      messageId: "bcastpromo-reply-forged", from: "bcastpromo-other@example.test", to: forged,
      subject: "BCASTPROMO forged", body: "BCASTPROMO forged token",
    });
    check("forged token still ingests (routes by base)", r !== null);
    await withTenant(A, async (c) => {
      const t = await c.query("SELECT source_broadcast_id FROM tickets WHERE id = $1", [r?.ticketId ?? ""]);
      check("forged token leaves the ticket unstamped", t.rows[0]?.source_broadcast_id === null);
    });
  }

  // ── EAGER (0117): a broadcast opens a conversation per recipient AT SEND ─────
  // Seed an outbound_pending ticket + a recipient row pointing at it (as runSend would), then reply.
  {
    const b3 = await superPool.query(
      "INSERT INTO broadcasts (tenant_id, subject, status, channel) VALUES ($1,'BCASTPROMO eager','sent','email') RETURNING id",
      [A],
    );
    const eagerEmail = "bcastpromo-eager@example.test";
    const co = await superPool.query(
      "INSERT INTO contacts (tenant_id, email, name) VALUES ($1,$2,'Eager Lead') RETURNING id",
      [A, eagerEmail],
    );
    const eagerTicket = await superPool.query(
      `INSERT INTO tickets (tenant_id, subject, channel_type, external_channel_id, contact_id, whose_turn, outbound_pending, source_broadcast_id, support_mode)
       VALUES ($1,'BCASTPROMO eager','email',$2,$3,'customer',true,$4,'staffed') RETURNING id`,
      [A, eagerEmail, co.rows[0].id, b3.rows[0].id],
    );
    const eagerTicketId = eagerTicket.rows[0].id as string;
    await superPool.query(
      "INSERT INTO messages (tenant_id, ticket_id, author_type, body, channel_type, author_kind) VALUES ($1,$2,'agent','BCASTPROMO eager body','email','agent')",
      [A, eagerTicketId],
    );
    const rcE = await superPool.query(
      "INSERT INTO broadcast_recipients (tenant_id, broadcast_id, contact_id, handle, status, ticket_id) VALUES ($1,$2,$3,$4,'sent',$5) RETURNING id",
      [A, b3.rows[0].id, co.rows[0].id, eagerEmail, eagerTicketId],
    );

    // Before reply: the eager ticket is hidden from the active inbox, shown only in the Outbound view.
    const allBefore = await listTickets(A, "all");
    const outboundBefore = await listTickets(A, "outbound");
    check("eager conversation is HIDDEN from the active inbox", !allBefore.some((t) => t.id === eagerTicketId));
    check("eager conversation shows in the Outbound view", outboundBefore.some((t) => t.id === eagerTicketId));

    // A fresh email that doesn't carry the `+b.` token is not a reply to the broadcast, so it opens its own conversation.
    const e = await handleInboundEmail({
      messageId: "bcastpromo-eager-fresh", from: eagerEmail, to: ROUTE,
      subject: "BCASTPROMO another question", body: "BCASTPROMO a separate question",
    });
    check("a fresh email does not thread onto the eager conversation", !!e && e.ticketId !== eagerTicketId && e.ticketCreated);
    // The email's ticket would take the widget chat, so it is deleted before the widget check.
    if (e && e.ticketId !== eagerTicketId) await superPool.query("DELETE FROM tickets WHERE tenant_id=$1 AND id=$2", [A, e.ticketId]);
    // Neither does a widget chat.
    const w = await ingestInbound({
      tenantId: A, body: "BCASTPROMO my database backup is stuck", authorType: "customer", channelType: "widget",
      externalChannelId: "bcastpromo-widget-conv", subject: "BCASTPROMO my database backup is stuck",
      identity: { externalId: "bcastpromo-widget-conv", email: eagerEmail, name: "Eager Lead" }, skipAutoreply: true,
    });
    check("a widget chat does not thread onto the eager conversation", w.ticketId !== eagerTicketId && w.ticketCreated && !w.ticketPromoted);
    await withTenant(A, async (c) => {
      const t = await c.query("SELECT outbound_pending FROM tickets WHERE id=$1", [eagerTicketId]);
      check("the eager conversation stays in the Outbound lane", t.rows[0].outbound_pending === true);
    });
    if (w.ticketId !== eagerTicketId) await superPool.query("DELETE FROM tickets WHERE tenant_id=$1 AND id=$2", [A, w.ticketId]);

    // The recipient replies → routes onto the SAME eager ticket, clears outbound_pending.
    const r = await handleInboundEmail({
      messageId: "bcastpromo-eager-reply", from: eagerEmail, to: broadcastReplyAddress(ROUTE, rcE.rows[0].id as string),
      subject: "Re: BCASTPROMO eager", body: "BCASTPROMO eager reply",
    });
    check("reply routes onto the eager conversation (no new ticket)", r?.ticketId === eagerTicketId && r?.ticketCreated === false);
    check("the first reply promotes the conversation", r?.ticketPromoted === true);
    const allAfter = await listTickets(A, "all");
    check("after reply the conversation surfaces into the active inbox", allAfter.some((t) => t.id === eagerTicketId));
    await withTenant(A, async (c) => {
      const t = await c.query("SELECT outbound_pending FROM tickets WHERE id=$1", [eagerTicketId]);
      check("reply cleared outbound_pending", t.rows[0].outbound_pending === false);
    });
    const r2 = await handleInboundEmail({
      messageId: "bcastpromo-eager-reply-2", from: eagerEmail, to: broadcastReplyAddress(ROUTE, rcE.rows[0].id as string),
      subject: "Re: BCASTPROMO eager", body: "BCASTPROMO eager second reply",
    });
    check("a second reply does not promote it again", r2?.ticketId === eagerTicketId && r2?.ticketPromoted === false);
    await superPool.query("DELETE FROM messages WHERE ticket_id=$1", [eagerTicketId]);
    await superPool.query("DELETE FROM tickets WHERE id=$1", [eagerTicketId]);
    await superPool.query("DELETE FROM contacts WHERE email=$1", [eagerEmail]);
  }

  await clean();
  await superPool.end();
  await appPool.end();
  if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
  console.log("\nall broadcast-promotion checks passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
