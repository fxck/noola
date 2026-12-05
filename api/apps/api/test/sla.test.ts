import { withTenant } from "@repo/db";
import { computeSla, getSlaPolicy, upsertSlaPolicy, type SlaPolicy, type SlaTicketInput } from "../src/sla.js";
import { SLA_PAUSES_SQL } from "../src/sla-sql.js";
import { queryTickets } from "../src/tickets.js";

// The resolution clock stops while a ticket waits on the customer, and a ticket closed while waiting meets its target at the last reply.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` - got: ${JSON.stringify(got)}` : ""}`); }
}

const MIN = 60_000;
// Monday 2026-11-30 08:00 UTC.
const T0 = Date.UTC(2026, 10, 30, 8, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const at = (mins: number) => iso(T0 + mins * MIN);

const calendar: SlaPolicy = {
  firstResponseMins: 30, resolutionMins: 60, enabled: true, businessHoursEnabled: false,
  businessHours: { tzOffsetMins: 0, workdays: [1, 2, 3, 4, 5], dayStartMin: 540, dayEndMin: 1020 },
};
const business: SlaPolicy = { ...calendar, businessHoursEnabled: true };

function sla(t: Partial<SlaTicketInput>, nowMins: number, policy = calendar) {
  return computeSla(policy, { created_at: at(0), ...t }, T0 + nowMins * MIN)!;
}

async function main() {
  // ---- Without replies the clock runs as before ----
  check("ok early", sla({}, 30).resolution.state === "ok");
  check("at risk in the last 20%", sla({}, 50).resolution.state === "at_risk");
  check("breached after the target", sla({}, 70).resolution.state === "breached");

  // ---- Waiting on the customer ----
  const waiting = sla({ first_response_at: at(10), sla_pauses: [[at(10), null]] }, 300);
  check("paused while waiting on the customer", waiting.resolution.state === "paused", waiting.resolution);
  check("paused due time assumes the clock starts now", waiting.resolution.dueAt === at(350), waiting.resolution.dueAt);
  check("first response stays met", waiting.firstResponse.state === "met" && waiting.firstResponse.metAt === at(10), waiting.firstResponse);

  const resumed = sla({ first_response_at: at(10), sla_pauses: [[at(10), at(180)]] }, 220);
  check("the wait does not count: 10 + 40 minutes is at risk", resumed.resolution.state === "at_risk", resumed.resolution);
  check("due time moves by the wait", resumed.resolution.dueAt === at(230), resumed.resolution.dueAt);

  const lateFirst = sla({ first_response_at: at(90), sla_pauses: [[at(90), null]] }, 300);
  check("a target missed before the wait stays breached", lateFirst.resolution.state === "breached", lateFirst.resolution);

  // ---- Closing ----
  const closedWaiting = sla({ first_response_at: at(10), sla_pauses: [[at(10), null]], closed_at: at(3 * 24 * 60) }, 5 * 24 * 60);
  check("closed while waiting is met at the last reply", closedWaiting.resolution.state === "met" && closedWaiting.resolution.metAt === at(10), closedWaiting.resolution);

  const closedAfterReplyToClose = sla({ first_response_at: at(10), sla_pauses: [[at(10), at(5000)]], closed_at: at(4000) }, 6000);
  check("a customer message after the close does not count", closedAfterReplyToClose.resolution.metAt === at(10), closedAfterReplyToClose.resolution);

  const closedOurTurn = sla({ first_response_at: at(10), sla_pauses: [[at(10), at(1440)]], closed_at: at(1500) }, 2000);
  check("closed on our turn is met at the close", closedOurTurn.resolution.metAt === at(1500), closedOurTurn.resolution);
  check("10 + 60 minutes on our turn breaches 60", closedOurTurn.resolution.state === "breached", closedOurTurn.resolution);

  const closedNoReply = sla({ closed_at: at(45) }, 100);
  check("closed without a reply is met at the close", closedNoReply.resolution.state === "met" && closedNoReply.resolution.metAt === at(45), closedNoReply.resolution);

  // ---- Business hours (Mon-Fri 9:00-17:00 UTC) ----
  // Opened Friday 16:30, answered 16:40, the customer writes Monday 10:00, now Monday 10:20: 10 + 20 business minutes.
  const fri = (h: number, m: number) => iso(Date.UTC(2026, 11, 4, h, m));
  const mon = (h: number, m: number) => iso(Date.UTC(2026, 11, 7, h, m));
  const bh = computeSla(business, { created_at: fri(16, 30), first_response_at: fri(16, 40), sla_pauses: [[fri(16, 40), mon(10, 0)]] }, Date.parse(mon(10, 20)))!;
  check("business hours: 30 of 60 minutes is ok", bh.resolution.state === "ok", bh.resolution);
  check("business hours: due 30 business minutes later", bh.resolution.dueAt === mon(10, 50), bh.resolution.dueAt);

  check("spam has no SLA", computeSla(calendar, { created_at: at(0), spam_at: at(1) }) === null);

  // ---- The pauses from a ticket's messages ----
  const ticketId = await withTenant(A, async (c) => {
    const t = await c.query<{ id: string }>(
      "INSERT INTO tickets (tenant_id, subject, channel_type, created_at) VALUES (current_tenant(), 'SLA pauses', 'synthetic', $1) RETURNING id",
      [at(0)],
    );
    const id = t.rows[0].id;
    const msgs: Array<["customer" | "agent", number]> = [["customer", 0], ["agent", 10], ["agent", 20], ["customer", 60], ["customer", 120], ["agent", 180]];
    for (const [author, mins] of msgs) {
      await c.query("INSERT INTO messages (tenant_id, ticket_id, author_type, body, created_at) VALUES (current_tenant(), $1, $2, 'x', $3)", [id, author, at(mins)]);
    }
    return id;
  });
  try {
    const pauses = await withTenant(A, async (c) => {
      const r = await c.query<{ sla_pauses: Array<[string, string | null]> }>(`SELECT ${SLA_PAUSES_SQL} AS sla_pauses FROM tickets t WHERE t.id = $1`, [ticketId]);
      return r.rows[0].sla_pauses.map(([s, e]) => [Date.parse(s), e === null ? null : Date.parse(e)]);
    });
    const want = [[T0 + 10 * MIN, T0 + 60 * MIN], [T0 + 180 * MIN, null]];
    check("a wait runs from the first reply to the next customer message, and the last one is open", JSON.stringify(pauses) === JSON.stringify(want), pauses);
  } finally {
    await withTenant(A, async (c) => {
      await c.query("DELETE FROM messages WHERE ticket_id = $1", [ticketId]);
      await c.query("DELETE FROM tickets WHERE id = $1", [ticketId]);
    });
  }

  // ---- The SLA sort ----
  // 60-minute resolution target. Minutes are counted back from now.
  const before = await getSlaPolicy(A);
  const tag = `sla-sort-${Date.now()}`;
  const now = Date.now();
  const ago = (mins: number) => iso(now - mins * MIN);
  const sortIds: string[] = [];
  try {
    await upsertSlaPolicy(A, { enabled: true, firstResponseMins: 30, resolutionMins: 60, businessHoursEnabled: false });
    const make = (subject: string, created: number, msgs: Array<["customer" | "agent", number]>) =>
      withTenant(A, async (c) => {
        const t = await c.query<{ id: string }>(
          "INSERT INTO tickets (tenant_id, subject, channel_type, created_at, tags) VALUES (current_tenant(), $1, 'synthetic', $2, $3) RETURNING id",
          [subject, ago(created), [tag]],
        );
        for (const [author, mins] of msgs) {
          await c.query("INSERT INTO messages (tenant_id, ticket_id, author_type, body, created_at) VALUES (current_tenant(), $1, $2, 'x', $3)", [t.rows[0].id, author, ago(mins)]);
        }
        sortIds.push(t.rows[0].id);
        return t.rows[0].id;
      });
    // Answered after 90 minutes, then waiting on the customer: breached before the wait.
    const breachedThenWaiting = await make("breached then waiting", 300, [["customer", 300], ["agent", 210]]);
    // Answered after 10 minutes, waiting on the customer.
    const waiting = await make("waiting", 300, [["customer", 300], ["agent", 290]]);
    // Answered after 10 minutes, waited 200 minutes, the customer wrote back 10 minutes ago: due in 40 minutes.
    const resumed = await make("resumed", 300, [["customer", 300], ["agent", 290], ["customer", 10]]);
    // Due 340 minutes ago and answered 40 minutes late. The 200-minute wait after that must not move the due time.
    const lateWait = await make("late wait", 400, [["customer", 400], ["agent", 300], ["customer", 100]]);
    const { rows } = await queryTickets(A, { tags: [tag], sortBy: "sla", sortDir: "desc", limit: 10 });
    const order = rows.map((r) => r.id);
    check(
      "sla sort: breached by how long ago, then due soon, then waiting on the customer",
      JSON.stringify(order) === JSON.stringify([lateWait, breachedThenWaiting, resumed, waiting]),
      rows.map((r) => [r.subject, (r as { sla_due?: unknown }).sla_due]),
    );
  } finally {
    await upsertSlaPolicy(A, before);
    await withTenant(A, async (c) => {
      await c.query("DELETE FROM messages WHERE ticket_id = ANY($1)", [sortIds]);
      await c.query("DELETE FROM tickets WHERE id = ANY($1)", [sortIds]);
    });
  }

  if (failures) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall SLA checks passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
