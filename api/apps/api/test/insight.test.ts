import { appPool, relayPool, withTenant } from "@repo/db";
import { handleMessageDelete } from "../src/discord.js";
import { ingestInbound } from "../src/ingest.js";
import { ruleTopic, assignTicketTopic, listTopics } from "../src/topics.js";
import { ruleScore, scoreTicket, listScores, qaSummary } from "../src/qa.js";
import { getPersona, putPersona, personaPrompt, DEFAULT_PERSONA } from "../src/persona.js";
import { DEFAULT_HANDOFF_RULES } from "../src/ai-outcome.js";
import { createSegment, deleteSegment } from "../src/segments.js";
import { createBroadcast, getBroadcast } from "../src/broadcasts.js";
import { createContact } from "../src/contacts.js";
import { bulkTickets, setTicketSpam, setTicketStatus } from "../src/tickets.js";
import { getOverview } from "../src/analytics.js";

// Wave-3 insight gate: deterministic topic + QA scorers (pure), then DB-backed topic assignment,
// QA scoring + review list, persona upsert/render, and broadcast-from-saved-segment. FORCE_RULE_MODEL
// keeps the model paths deterministic. Postgres only; tenant A (Acme), isolation checked against B.

const A = "33333333-3333-3333-3333-333333333333";
const B = "22222222-2222-2222-2222-222222222222";
const MARK = "INSIGHTTEST";
const RUN = Date.now().toString(36); // run-unique suffix so re-runs don't collide on unique emails

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}`); }
}

async function main() {
  // ---- pure: deterministic topic classifier ----
  check("ruleTopic → billing", ruleTopic("Invoice question", "I was charged twice on my subscription") === "billing");
  check("ruleTopic → account", ruleTopic("Can't log in", "password reset isn't working, I'm locked out") === "account");
  check("ruleTopic → refund beats billing", ruleTopic("refund please", "I want my money back for the invoice") === "refund");
  check("ruleTopic → general fallback", ruleTopic("hello", "zqxwv blorptth") === "general");

  // ---- pure: deterministic QA scorer ----
  const good = ruleScore(
    { subject: "s", status: "closed", sentiment: "positive", created_at: "", closed_at: "x" },
    [{ author_type: "customer", body: "help", auto: false }, { author_type: "agent", body: "x".repeat(220), auto: false }],
  );
  const bad = ruleScore(
    { subject: "s", status: "open", sentiment: "negative", created_at: "", closed_at: null },
    [{ author_type: "customer", body: "help", auto: false }],
  );
  check("ruleScore resolved+positive scores high", good.overall >= 80 && good.band === "excellent");
  check("ruleScore open+unanswered+negative scores low", bad.overall < 50 && bad.band === "poor");
  check("ruleScore sub-scores are 0..100", [good.resolution, good.tone, good.completeness].every((n) => n >= 0 && n <= 100));

  // ---- pure: persona render ----
  check("personaPrompt empty for default", personaPrompt(DEFAULT_PERSONA) === "");
  const rendered = personaPrompt({ tone: "formal", signature: "— Acme", guardrails: "promise refunds", instructions: "Be brief.", handoffRules: null });
  check("personaPrompt includes tone/instructions/guardrails/signature",
    rendered.includes("formal") && rendered.includes("Be brief.") && rendered.includes("promise refunds") && rendered.includes("— Acme"));

  // ---- DB: topic assignment + explorer ----
  const t1 = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} billing`, body: "I was charged twice on my invoice this month" });
  await assignTicketTopic(A, t1.ticketId, `${MARK} billing`, "I was charged twice on my invoice this month");
  const topics = await listTopics(A);
  const billing = topics.find((t) => t.topic === "billing");
  check("listTopics surfaces the billing topic", !!billing && billing.total >= 1);
  check("topic summary has a 14-length spark", !!billing && billing.spark.length === 14);

  // ---- DB: QA scoring + review list ----
  const t2 = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} qa`, body: "how do I export my data?" });
  await ingestInbound({ tenantId: A, authorType: "agent", ticketId: t2.ticketId, body: "You can export from Settings → Data. " + "x".repeat(200) });
  check("scoreTicket skips an open ticket", (await scoreTicket(A, t2.ticketId)) === null);
  await setTicketStatus(A, t2.ticketId, "closed");
  const score = await scoreTicket(A, t2.ticketId);
  check("scoreTicket returns a score row", !!score && score.overall >= 0 && score.overall <= 100);
  check("scoreTicket persists band", !!score && ["excellent", "good", "fair", "poor"].includes(score.band));
  const rescored = await scoreTicket(A, t2.ticketId);
  check("re-score upserts (one row, stable ticket_id)", rescored?.ticket_id === score?.ticket_id);
  const list = await listScores(A);
  check("listScores lists the newest score first", list.scores[0]?.ticket_id === t2.ticketId && list.scores[0].subject.includes(MARK));
  const lowest = (await listScores(A, { sort: "lowest" })).scores.map((s) => s.overall);
  check("listScores sorts by lowest score", lowest.every((v, i) => i === 0 || lowest[i - 1] <= v));
  const first = await listScores(A, { limit: 1 });
  const second = await listScores(A, { limit: 1, offset: 1 });
  check("listScores pages", first.scores.length === 1 && (!first.hasMore || (second.scores.length === 1 && second.scores[0].ticket_id !== first.scores[0].ticket_id)));
  const nobody = "00000000-0000-0000-0000-000000000000";
  check("listScores filters by assignee", (await listScores(A, { assigneeId: nobody })).scores.length === 0);
  const summary = await qaSummary(A);
  check("qaSummary counts at least one scored", summary.scored >= 1);
  check("qaSummary follows the assignee filter", (await qaSummary(A, nobody)).scored === 0);
  check("scoreTicket on unknown ticket → null", (await scoreTicket(A, "00000000-0000-0000-0000-000000000000")) === null);

  // ---- DB: spam and conversations without a reply are never scored ----
  const hasScore = (id: string) =>
    withTenant(A, async (c) => ((await c.query("SELECT 1 FROM conversation_scores WHERE ticket_id = $1", [id])).rowCount ?? 0) > 0);
  const closedNoReplyBefore = (await getOverview(A)).totals.closedWithoutReply;
  const unanswered = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} unanswered`, body: "is anyone there?" });
  await setTicketStatus(A, unanswered.ticketId, "closed");
  check("scoreTicket skips a conversation without a reply", (await scoreTicket(A, unanswered.ticketId)) === null && !(await hasScore(unanswered.ticketId)));
  check("overview counts a closed conversation without a reply", (await getOverview(A)).totals.closedWithoutReply === closedNoReplyBefore + 1);
  // A conversation answered only by the satisfaction survey has no reply.
  const surveyOnly = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} survey only`, body: "never mind" });
  await ingestInbound({ tenantId: A, authorType: "agent", ticketId: surveyOnly.ticketId, body: "How did we do?", meta: { survey: true } });
  await setTicketStatus(A, surveyOnly.ticketId, "closed");
  check("scoreTicket skips a conversation answered only by the survey", (await scoreTicket(A, surveyOnly.ticketId)) === null);
  check("overview counts it as closed without a reply", (await getOverview(A)).totals.closedWithoutReply === closedNoReplyBefore + 2);
  // A conversation that the team started and the customer never answered is not counted.
  const outbound = await ingestInbound({ tenantId: A, authorType: "agent", subject: `${MARK} outbound`, body: "Your server is down, we're on it." });
  await setTicketStatus(A, outbound.ticketId, "closed");
  check("overview leaves out a closed conversation that only the team wrote in", (await getOverview(A)).totals.closedWithoutReply === closedNoReplyBefore + 2);
  // A Discord thread whose author deleted their messages has no customer message left.
  const withdrawn = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} withdrawn`, body: "oops, wrong place" });
  await ingestInbound({ tenantId: A, authorType: "agent", ticketId: withdrawn.ticketId, body: "No problem!" });
  await withTenant(A, (c) => c.query("UPDATE messages SET deleted_at = now() WHERE ticket_id = $1 AND author_type = 'customer'", [withdrawn.ticketId]));
  await setTicketStatus(A, withdrawn.ticketId, "closed");
  check("scoreTicket skips a conversation whose customer messages were deleted", (await scoreTicket(A, withdrawn.ticketId)) === null);
  check("overview leaves out a conversation whose customer messages were deleted", (await getOverview(A)).totals.closedWithoutReply === closedNoReplyBefore + 2);
  // Bulk close scores in the background, like a single close.
  const bulk = await ingestInbound({ tenantId: A, authorType: "customer", subject: `${MARK} bulk`, body: "how do I add a domain?" });
  await ingestInbound({ tenantId: A, authorType: "agent", ticketId: bulk.ticketId, body: "Open the service, then Public access." });
  await bulkTickets(A, [bulk.ticketId], "close", null);
  let bulkScored = false;
  for (let i = 0; i < 20 && !bulkScored; i++) {
    await new Promise((r) => setTimeout(r, 250));
    bulkScored = await hasScore(bulk.ticketId);
  }
  check("bulk close scores the closed conversation", bulkScored);
  // Deleting the only reply in Discord removes the score, because the conversation no longer has a reply.
  const guildId = `${MARK}-${RUN}`;
  await relayPool.query("INSERT INTO discord_links (guild_id, tenant_id) VALUES ($1, $2)", [guildId, A]);
  try {
    await withTenant(A, (c) => c.query("UPDATE messages SET idempotency_key = $2 WHERE ticket_id = $1 AND author_type = 'agent'", [bulk.ticketId, `discord:${guildId}`]));
    await handleMessageDelete({ guildId, messageId: guildId });
    check("deleting the only reply removes the score", !(await hasScore(bulk.ticketId)));
  } finally {
    await relayPool.query("DELETE FROM discord_links WHERE guild_id = $1", [guildId]);
  }
  await setTicketSpam(A, t2.ticketId, true);
  check("marking as spam removes the score", !(await hasScore(t2.ticketId)));
  check("scoreTicket skips spam", (await scoreTicket(A, t2.ticketId)) === null && !(await hasScore(t2.ticketId)));
  await setTicketSpam(A, t2.ticketId, false);
  check("a restored conversation can be scored again", (await scoreTicket(A, t2.ticketId)) !== null);
  await withTenant(A, (c) => c.query("DELETE FROM tickets WHERE id = ANY($1)", [[unanswered.ticketId, surveyOnly.ticketId, outbound.ticketId, withdrawn.ticketId, bulk.ticketId]]));

  // ---- DB: persona upsert + isolation ----
  const before = await getPersona(A);
  const saved = await putPersona(A, { tone: "playful", signature: `${MARK}-sig` });
  check("putPersona sets tone", saved.tone === "playful" && saved.signature === `${MARK}-sig`);
  check("putPersona partial keeps other fields", saved.guardrails === before.guardrails);
  check("getPersona reads it back", (await getPersona(A)).tone === "playful");
  check("persona is tenant-isolated (B unaffected)", (await getPersona(B)).signature !== `${MARK}-sig`);
  check("the handoff rules default to null", (await getPersona(A)).handoffRules === before.handoffRules && saved.handoffRules === before.handoffRules);
  const custom = await putPersona(A, { handoffRules: "  Hand off billing questions.  " });
  check("custom handoff rules are saved trimmed", custom.handoffRules === "Hand off billing questions.", custom.handoffRules);
  check("the default text is saved as null", (await putPersona(A, { handoffRules: DEFAULT_HANDOFF_RULES })).handoffRules === null);
  check("empty handoff rules are saved as null", (await putPersona(A, { handoffRules: " " })).handoffRules === null);
  await putPersona(A, { tone: DEFAULT_PERSONA.tone, signature: "", handoffRules: before.handoffRules }); // reset

  // ---- DB: broadcast from a saved segment ----
  const co = `${MARK}Co${RUN}`;
  await createContact(A, { name: "Insight One", email: `insight-1-${RUN}@${MARK}.test`, company: co });
  await createContact(A, { name: "Insight Two", email: `insight-2-${RUN}@${MARK}.test`, company: co });
  const seg = await createSegment(A, { name: `${MARK} seg`, resource: "contacts", definition: { company: co } });
  const bc = await createBroadcast(A, { subject: `${MARK} bcast`, body: "hi", segmentId: seg.id });
  check("broadcast records segment_id provenance", bc.segment_id === seg.id);
  check("broadcast resolved the saved segment's audience", bc.recipient_count >= 2);
  const round = await getBroadcast(A, bc.id);
  check("saved-segment broadcast reads back with segment_id", round?.broadcast.segment_id === seg.id);
  const bogus = await createBroadcast(A, { subject: `${MARK} bcast2`, body: "hi", segmentId: "00000000-0000-0000-0000-000000000000" });
  check("unknown segmentId is dropped (null), broadcast still created", bogus.segment_id === null);
  await deleteSegment(A, seg.id);

  await appPool.end();
  await relayPool.end();
  if (failures > 0) { console.error(`\nINSIGHT: ${failures} check(s) FAILED`); process.exit(1); }
  console.log("\nINSIGHT: all checks green");
}

main().catch((e) => { console.error("insight seam ERROR", e); process.exit(1); });
