import { withTenant } from "@repo/db";
import { ingestInbound } from "../src/ingest.js";
import { sendAgentReply } from "../src/agent-reply.js";
import { getTranslationSettings, outboundLanguage, processInboundLanguage, putTranslationSettings, translateOutboundReply } from "../src/translate.js";
import { hasHostedModel, useBuiltInModel, useHostedModel } from "./model-support.js";

// Customer messages in a language the team doesn't read are translated for the team, and replies to those customers into their language.
// A stubbed model "translates" by tagging the text with the target language. TestCo's settings are restored at the end.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const ENDPOINT = "https://llm.tlflow.invalid/v1";
const RUN = Date.now();

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` - got: ${JSON.stringify(got)}` : ""}`); }
}

const GERMAN = "Hallo, ich kann mich seit gestern nicht mehr in mein Konto einloggen. Könnt ihr bitte helfen?";
const CZECH = "Dobrý den, nemůžu se přihlásit ke svému účtu, děkuji";
const SWEDISH = "Hej, jag kan inte logga in på mitt konto sedan i går.";

async function main() {
  if (await hasHostedModel(A)) throw new Error("TestCo has a hosted model, which this test would overwrite");
  const before = await getTranslationSettings(A);
  const requests: { system: string; user: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith(ENDPOINT)) return realFetch(url, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: { role: string; content: string }[] };
    const system = body.messages[0].content;
    const user = body.messages[1].content;
    requests.push({ system, user });
    if (user.includes("FAILME")) return new Response("bad", { status: 400 });
    const target = /into (\w+)\./.exec(system)?.[1] ?? "?";
    const content = system.startsWith("Name the language") ? "sv" : `[${target}] ${user}`;
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  }) as typeof fetch;

  const ticket = async (locale: string | null = null) =>
    (await withTenant(A, (c) =>
      c.query("INSERT INTO tickets (tenant_id, subject, channel_type, locale) VALUES (current_tenant(), $1, 'synthetic', $2) RETURNING id", [`TLFLOW ${RUN}`, locale]),
    )).rows[0].id as string;
  const customer = async (ticketId: string, body: string, key: string) =>
    (await withTenant(A, (c) =>
      c.query("INSERT INTO messages (tenant_id, ticket_id, author_type, body, idempotency_key) VALUES (current_tenant(), $1, 'customer', $2, $3) RETURNING id", [ticketId, body, `tlflow:${RUN}:${key}`]),
    )).rows[0].id as string;
  const metaOf = async (messageId: string) =>
    (await withTenant(A, (c) => c.query("SELECT meta FROM messages WHERE id = $1", [messageId]))).rows[0]?.meta as Record<string, any> | null;

  try {
    await useHostedModel(A, { kind: "custom", endpoint: ENDPOINT, model: "tl-model" });
    const settings = { workspaceLocale: "en", teamLocales: ["cs", "sk"], translateInbound: true, translateOutbound: true };
    await putTranslationSettings(A, settings);

    // ---- Inbound ----
    const t1 = await ticket();
    const de = await customer(t1, GERMAN, "de");
    await processInboundLanguage(A, t1, de, GERMAN, "Konto gesperrt");
    const deMeta = await metaOf(de);
    check("a German message is translated into the workspace language", deMeta?.translation?.text === `[English] ${GERMAN}` && deMeta.translation.from === "de" && deMeta.translation.agentFacing === "text", deMeta);
    check("the subject of the ticket it opened is translated too", deMeta?.translation?.subject === "[English] Konto gesperrt", deMeta);
    check("the message's language is kept for the reply", deMeta?.language === "de", deMeta);

    const cs = await customer(t1, CZECH, "cs");
    requests.length = 0;
    await processInboundLanguage(A, t1, cs, CZECH);
    const csMeta = await metaOf(cs);
    check("a message in a language the team reads is not translated", csMeta?.language === "cs" && !csMeta.translation && requests.length === 0, csMeta);

    const t2 = await ticket();
    const sv = await customer(t2, SWEDISH, "sv");
    requests.length = 0;
    await processInboundLanguage(A, t2, sv, SWEDISH);
    const svMeta = await metaOf(sv);
    check("the model names a language the detector doesn't know", svMeta?.language === "sv" && requests[0]?.system.startsWith("Name the language"), svMeta);
    check("and the message is translated from it", svMeta?.translation?.text === `[English] ${SWEDISH}` && svMeta.translation.from === "sv", svMeta);
    const short = await customer(t2, "ok díky moc!!", "short");
    requests.length = 0;
    await processInboundLanguage(A, t2, short, "ok díky moc!!");
    check("a short message the detector can't name costs no request", requests.length === 0 && !(await metaOf(short))?.language);

    const t6 = await ticket();
    const ja = await customer(t6, "ログインできません", "ja");
    await processInboundLanguage(A, t6, ja, "ログインできません");
    check("a short message in a non-Latin script is still named and translated", (await metaOf(ja))?.translation?.from === "ja");
    const mixedBody = `ログインできません\n${"Error: the request to https://example.test/api/login failed with status 500 and the session expired. ".repeat(4)}`;
    const mixed = await customer(t6, mixedBody, "mixed");
    requests.length = 0;
    await processInboundLanguage(A, t6, mixed, mixedBody);
    check("a message mixing a script with a Latin log is named by the model", requests[0]?.system.startsWith("Name the language") === true, requests[0]?.system);

    const failing = await customer(t2, `FAILME ${GERMAN}`, "fail");
    await processInboundLanguage(A, t2, failing, `FAILME ${GERMAN}`);
    const failMeta = await metaOf(failing);
    check("a failed translation is recorded with its language", failMeta?.translationFailed === "de" && !failMeta.translation, failMeta);

    const long = Array.from({ length: 6 }, (_, i) => `Absatz ${i}: ${GERMAN} ${"und noch mehr ".repeat(30)}`).join("\n\n");
    const t5 = await ticket();
    const longId = await customer(t5, long, "long");
    requests.length = 0;
    await processInboundLanguage(A, t5, longId, long);
    const longText = (await metaOf(longId))?.translation?.text as string | undefined;
    check("a long message is translated in parts", requests.length > 1 && requests.every((r) => r.user.length <= 1500), requests.map((r) => r.user.length));
    check("and the parts are joined in order", !!longText && longText.indexOf("Absatz 0") < longText.indexOf("Absatz 5") && longText.split("\n\n").length === 6, longText?.slice(0, 120));

    await putTranslationSettings(A, { ...settings, translateInbound: false });
    const t3 = await ticket();
    const off = await customer(t3, GERMAN, "off");
    requests.length = 0;
    await processInboundLanguage(A, t3, off, GERMAN);
    const offMeta = await metaOf(off);
    check("with inbound translation off the language is still named, without a request", offMeta?.language === "de" && !offMeta.translation && requests.length === 0, offMeta);
    const svOut = await customer(t3, SWEDISH, "sv-outbound");
    requests.length = 0;
    await processInboundLanguage(A, t3, svOut, SWEDISH);
    const svOutMeta = await metaOf(svOut);
    check("with only outbound on, the model still names the language for the reply", svOutMeta?.language === "sv" && !svOutMeta.translation && requests.length === 1, svOutMeta);
    await putTranslationSettings(A, settings);

    // ---- The language of a reply ----
    check("a reply goes out in the language of the customer's latest message", (await outboundLanguage(A, t2)) === "de");
    const shortEn = await customer(t2, "no thanks", "short-en");
    await processInboundLanguage(A, t2, shortEn, "no thanks");
    check("a short message keeps the reply language", (await outboundLanguage(A, t2)) === "de" && !(await metaOf(shortEn))?.language);
    const t4 = await ticket("de");
    check("without a named message, the ticket's language counts", (await outboundLanguage(A, t4)) === "de");
    check("a reply to a customer who writes a language the team reads goes as written", (await outboundLanguage(A, await ticket("sk"))) === null);
    await putTranslationSettings(A, { ...settings, translateOutbound: false });
    check("with outbound translation off replies go as written", (await outboundLanguage(A, t4)) === null);
    await putTranslationSettings(A, settings);

    const asWritten = await translateOutboundReply(A, t4, "Your account is unlocked now.", { translate: false });
    check("a reply sent as written is not translated", asWritten.dispatchBody === "Your account is unlocked now." && asWritten.meta === null);
    const failedOut = await translateOutboundReply(A, t4, "FAILME Your account is unlocked now.");
    check("a failed reply translation sends the original and says so", failedOut.dispatchBody.startsWith("FAILME") && JSON.stringify(failedOut.meta) === JSON.stringify({ translationFailed: "de" }));

    // ---- Sending a reply ----
    requests.length = 0;
    const sent = await sendAgentReply(A, {
      ticketId: t4, body: "Your account is unlocked now.", idempotencyKey: `tlflow:${RUN}:reply`, author: { userId: null, name: "Tess", email: null },
    }, console);
    const sentMeta = await metaOf(sent.messageId);
    check("the reply is stored with its translation", sentMeta?.translation?.text === "[German] Your account is unlocked now." && sentMeta.translation.agentFacing === "body", sentMeta);
    const stored = await withTenant(A, (c) => c.query("SELECT body FROM messages WHERE id = $1", [sent.messageId]));
    check("the reply keeps the team's words", stored.rows[0].body === "Your account is unlocked now.");
    const envelope = await withTenant(A, (c) => c.query("SELECT payload FROM outbox WHERE payload->>'id' = $1", [sent.messageId]));
    check("the live update carries the customer's text", envelope.rows[0]?.payload?.data?.customerBody === "[German] Your account is unlocked now.", envelope.rows[0]?.payload?.data);
    const calls = requests.length;
    const again = await sendAgentReply(A, {
      ticketId: t4, body: "Your account is unlocked now.", idempotencyKey: `tlflow:${RUN}:reply`, author: { userId: null, name: "Tess", email: null },
    }, console);
    check("a repeated send is not translated again", again.replay && requests.length === calls);
    const plain = await sendAgentReply(A, {
      ticketId: t4, body: "One more note.", idempotencyKey: `tlflow:${RUN}:plain`, author: { userId: null, name: "Tess", email: null }, translate: false,
    }, console);
    check("a reply sent as written is stored without a translation", !(await metaOf(plain.messageId))?.translation);

    // ---- Ingest runs the language step for a new customer message ----
    const viaIngest = await ingestInbound({
      tenantId: A, body: GERMAN, authorType: "customer", channelType: "synthetic", externalChannelId: `tlflow-${RUN}`,
      identity: { externalId: `tlflow-${RUN}` }, idempotencyKey: `tlflow:${RUN}:ingest`, skipAutoreply: true,
    });
    let ingested: Record<string, any> | null = null;
    for (let i = 0; i < 50 && !ingested?.translation; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ingested = await metaOf(viaIngest.messageId);
    }
    check("an ingested customer message is translated", ingested?.translation?.text === `[English] ${GERMAN}`, ingested);
  } finally {
    globalThis.fetch = realFetch;
    await useBuiltInModel(A);
    await putTranslationSettings(A, before);
    await withTenant(A, (c) => c.query("DELETE FROM tickets WHERE subject = $1 OR external_channel_id = $2", [`TLFLOW ${RUN}`, `tlflow-${RUN}`]));
  }

  if (failures > 0) {
    console.error(`\nTRANSLATION FLOW: ${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nTRANSLATION FLOW: all checks passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
