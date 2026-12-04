import pg from "pg";
import { readFileSync } from "node:fs";
import {
  addModelProvider, clearModelSettings, deleteModelProvider, getModelSettings, listProviderModels, putModelJobs, resolveModelDriver, testModelConfig,
} from "../src/modelconfig.js";
import { suggestForQuery } from "../src/copilot.js";
import { hasHostedModel } from "./model-support.js";

// Each AI job runs on its own provider, model and thinking level, or on another job's settings when it has none.
// Hosted models answer from a stubbed endpoint, and TestCo's model settings are removed at the end.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const ENDPOINT = "https://llm.mjobs.invalid/v1";
const QUERY = "MJOBS how do I export my reports?";
const MIGRATIONS = new URL("../../../packages/db/migrations/", import.meta.url);

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` — got: ${JSON.stringify(got)}` : ""}`); }
}

async function rejects(fn: () => Promise<unknown>): Promise<number | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1;
  }
}

async function errorOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

const jobs = (answers: unknown, rest: Record<string, unknown> = {}) =>
  ({ answers, search: null, general: null, translation: null, ...rest }) as Parameters<typeof putModelJobs>[1];

async function main() {
  const superPool = new pg.Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME, user: process.env.DB_SUPER_USER, password: process.env.DB_SUPER_PASSWORD, max: 1,
  });
  superPool.on("error", () => {});
  if (await hasHostedModel(A)) throw new Error("TestCo has a hosted model, which this test would overwrite");

  const requests: Record<string, unknown>[] = [];
  const calls: Record<string, number> = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith(ENDPOINT)) return realFetch(url, init);
    if (String(url).endsWith("/models")) {
      const ids = ["models/gemini-4-hydrogen", "models/gemini-2.5-flash-preview-tts", "models/lyria-3.5", "models/gemini-4-live", "models/gemma-4-31b-it"];
      return Response.json({ data: ids.map((id) => ({ id })) });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push(body);
    const model = String(body.model);
    const n = (calls[model] = (calls[model] ?? 0) + 1);
    if (model === "rejects-effort" && (body.output_config || body.reasoning_effort)) {
      return new Response(JSON.stringify({ error: "effort not supported" }), { status: 400 });
    }
    if (model === "busy-once" && n === 1) return new Response("overloaded", { status: 503 });
    if (model === "always-busy") return new Response("overloaded", { status: 503 });
    if (model === "bad-request") return new Response("bad", { status: 400 });
    if (model === "long-wait") return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
    if (model === "google-wait" && n === 1) {
      return new Response(JSON.stringify([{ error: { code: 429, details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" }] } }]), { status: 429 });
    }
    if (model === "no-credit") {
      return new Response(JSON.stringify({ error: { type: "insufficient_quota", code: "insufficient_quota" } }), { status: 429 });
    }
    if (model === "daily-quota") {
      return new Response(JSON.stringify([{ error: { code: 429, details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }, { retryDelay: "1s" }] } }]), { status: 429 });
    }
    const anthropic = String(url).endsWith("/messages");
    const payload = anthropic
      ? { content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }
      : { choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const last = () => requests[requests.length - 1] ?? {};

  try {
    // ---- Providers ----
    check("a custom provider needs an endpoint", (await rejects(() => addModelProvider(A, { kind: "custom", apiKey: "k" }))) === 400);
    const claude = await addModelProvider(A, { kind: "anthropic", endpoint: ENDPOINT, apiKey: "k" });
    const gemini = await addModelProvider(A, { kind: "google", endpoint: ENDPOINT, apiKey: "k", label: "Gemini free" });
    const openai = await addModelProvider(A, { kind: "openai", endpoint: ENDPOINT, apiKey: "k" });
    const custom = await addModelProvider(A, { kind: "custom", endpoint: ENDPOINT, apiKey: "k" });
    check("a provider is named after its kind unless given a label", claude.label === "Anthropic" && gemini.label === "Gemini free", [claude, gemini]);
    const view = await getModelSettings(A);
    check("the settings never carry a key", !JSON.stringify(view).includes("cipher") && view.providers.length === 4, view);

    // ---- Saving the jobs ----
    check("a thinking level the provider doesn't know is a 400",
      (await rejects(() => putModelJobs(A, jobs({ providerId: claude.id, model: "m", effort: "extreme" }))) ) === 400);
    check("the levels above high are not offered", (await rejects(() => putModelJobs(A, jobs({ providerId: claude.id, model: "m", effort: "max" })))) === 400);
    check("a custom endpoint takes no thinking level", (await rejects(() => putModelJobs(A, jobs({ providerId: custom.id, model: "m", effort: "low" })))) === 400);
    check("a job on an unknown provider is a 400",
      (await rejects(() => putModelJobs(A, jobs({ providerId: "00000000-0000-4000-8000-000000000000", model: "m" })))) === 400);
    check("the other jobs need the answers job", (await rejects(() => putModelJobs(A, jobs(null, { search: { providerId: claude.id, model: "m" } })))) === 400);

    const saved = await putModelJobs(A, jobs({ providerId: claude.id, model: "answers-model", effort: "high" }, {
      search: { providerId: claude.id, model: "search-model", effort: "low" },
      translation: { providerId: gemini.id, model: "gemini-4-hydrogen", effort: null },
    }));
    check("saves each job's provider, model and level",
      saved.jobs.answers?.effort === "high" && saved.jobs.search?.model === "search-model" && saved.jobs.translation?.providerId === gemini.id && saved.jobs.general === null, saved.jobs);

    // ---- Resolving each job ----
    const answers = await resolveModelDriver(A);
    const search = await resolveModelDriver(A, { job: "search" });
    const general = await resolveModelDriver(A, { job: "general" });
    const translation = await resolveModelDriver(A, { job: "translation" });
    check("answers run on the answers model and level", answers.name === "anthropic:answers-model" && answers.effort === "high", [answers.name, answers.effort]);
    check("search runs on its own model and level", search.name === "anthropic:search-model" && search.effort === "low", [search.name, search.effort]);
    check("a job with no settings of its own uses the answers settings", general.name === "anthropic:answers-model" && general.effort === "high", [general.name, general.effort]);
    check("a job can run on another provider", translation.name === "google:gemini-4-hydrogen" && translation.effort === null, translation.name);
    await putModelJobs(A, jobs({ providerId: claude.id, model: "answers-model" }, { search: { providerId: openai.id, model: "gpt-search" } }));
    check("translation without settings uses the search settings", (await resolveModelDriver(A, { job: "translation" })).name === "openai:gpt-search");

    // ---- A model chosen for one automation step ----
    const onOther = await resolveModelDriver(A, { job: "general", model: "gemini-4-hydrogen", providerId: gemini.id });
    check("a step's model runs on the step's provider at the model's own level", onOther.name === "google:gemini-4-hydrogen" && onOther.effort === null, onOther.name);
    const onOwn = await resolveModelDriver(A, { job: "general", model: "other-claude" });
    check("a step's model without a provider runs on the general job's provider", onOwn.name === "anthropic:other-claude", onOwn.name);
    const gone = await resolveModelDriver(A, { job: "general", model: "other-claude", providerId: "00000000-0000-4000-8000-000000000000" });
    check("a step whose provider was removed runs on the general job's provider", gone.name === "anthropic:other-claude", gone.name);

    // ---- Removing a provider ----
    check("a provider that a job runs on can't be removed", (await rejects(() => deleteModelProvider(A, openai.id))) === 409);
    check("an unknown provider is a 404", (await rejects(() => deleteModelProvider(A, "not-a-uuid"))) === 404);
    await deleteModelProvider(A, custom.id);
    check("an unused provider is removed", !(await getModelSettings(A)).providers.some((p) => p.id === custom.id));

    // ---- What each provider receives ----
    await search.complete!("system", "user");
    check("Anthropic gets the level as output_config.effort", JSON.stringify(last().output_config) === JSON.stringify({ effort: "low" }), last());
    check("with a level Anthropic is also asked to think", JSON.stringify(last().thinking) === JSON.stringify({ type: "adaptive" }), last());
    await general.complete!("system", "user");
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("without a level Anthropic gets no output_config or thinking", !("output_config" in last()) && !("thinking" in last()), last());

    await putModelJobs(A, jobs({ providerId: openai.id, model: "answers-model", effort: "medium" }));
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("OpenAI gets the level as reasoning_effort", last().reasoning_effort === "medium" && !("output_config" in last()), last());
    check("with a level OpenAI gets the limits a reasoning model accepts", typeof last().max_completion_tokens === "number" && !("max_tokens" in last()) && !("temperature" in last()), last());
    await putModelJobs(A, jobs({ providerId: openai.id, model: "answers-model" }));
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("without a level OpenAI keeps max_tokens and temperature", typeof last().max_tokens === "number" && last().temperature === 0.3 && !("reasoning_effort" in last()), last());

    await putModelJobs(A, jobs({ providerId: gemini.id, model: "gemini-4-hydrogen", effort: "low" }));
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("Google gets the level as reasoning_effort", last().reasoning_effort === "low", last());
    await putModelJobs(A, jobs({ providerId: gemini.id, model: "gemini-4-hydrogen" }));
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("Google always gets the thinking model's limit and its own temperature",
      typeof last().max_completion_tokens === "number" && !("max_tokens" in last()) && !("temperature" in last()) && !("reasoning_effort" in last()), last());
    const listed = await listProviderModels(A, gemini.id);
    check("Google's model list has bare chat model ids", listed.join() === "gemini-4-hydrogen,gemma-4-31b-it", listed);

    const reCustom = await addModelProvider(A, { kind: "custom", endpoint: ENDPOINT, apiKey: "k" });
    await putModelJobs(A, jobs({ providerId: reCustom.id, model: "answers-model" }));
    await (await resolveModelDriver(A)).complete!("system", "user");
    check("a custom endpoint gets neither", !("reasoning_effort" in last()) && !("output_config" in last()), last());

    // ---- One retry when the provider is busy ----
    const driverFor = async (model: string) => {
      await putModelJobs(A, jobs({ providerId: gemini.id, model }));
      return resolveModelDriver(A);
    };
    const t0 = Date.now();
    const retried = await (await driverFor("busy-once")).complete!("system", "user");
    check("a busy provider is asked again after the default wait", retried === "OK" && calls["busy-once"] === 2 && Date.now() - t0 >= 1900, [calls["busy-once"], Date.now() - t0]);
    const busy = await errorOf(async () => (await driverFor("always-busy")).complete!("system", "user"));
    check("a provider that is still busy fails after one retry", /chat 503/.test(busy ?? "") && calls["always-busy"] === 2, [busy, calls["always-busy"]]);
    await (await driverFor("google-wait")).complete!("system", "user");
    check("Google's own retry delay is followed", calls["google-wait"] === 2);
    const long = await errorOf(async () => (await driverFor("long-wait")).complete!("system", "user"));
    check("a long requested wait fails at once", /chat 429/.test(long ?? "") && calls["long-wait"] === 1, [long, calls["long-wait"]]);
    const daily = await errorOf(async () => (await driverFor("daily-quota")).complete!("system", "user"));
    check("a used-up daily quota is not retried", /chat 429/.test(daily ?? "") && calls["daily-quota"] === 1, [daily, calls["daily-quota"]]);
    await errorOf(async () => (await driverFor("no-credit")).complete!("system", "user"));
    check("a used-up credit is not retried", calls["no-credit"] === 1);
    await errorOf(async () => (await driverFor("bad-request")).complete!("system", "user"));
    check("a rejected request is not retried", calls["bad-request"] === 1);

    // ---- Connection test per job ----
    await putModelJobs(A, jobs({ providerId: claude.id, model: "answers-model", effort: "high" }, {
      search: { providerId: claude.id, model: "rejects-effort", effort: "low" },
      general: { providerId: claude.id, model: "answers-model", effort: "high" },
      translation: { providerId: gemini.id, model: "gemini-4-hydrogen" },
    }));
    const tested = await testModelConfig(A);
    const searchTest = tested.jobs.find((j) => j.job === "search");
    check("the connection test tries a job with its own settings", !!searchTest && searchTest.ok === false && /400/.test(searchTest.error ?? ""), tested);
    check("a job on the same settings as an earlier job isn't tested twice", !tested.jobs.some((j) => j.job === "general"), tested.jobs);
    check("each result names its provider", tested.jobs.find((j) => j.job === "translation")?.provider === "Gemini free", tested.jobs);
    check("one failing job fails the whole test and names the error", tested.ok === false && /400/.test(tested.error ?? ""), tested);

    // ---- The trace keeps the level ----
    await putModelJobs(A, jobs({ providerId: claude.id, model: "answers-model", effort: "high" }));
    const s = await suggestForQuery(A, QUERY, { source: "eval" });
    const tr = await superPool.query("SELECT model, effort FROM draft_traces WHERE id = $1", [s.traceId]);
    check("the trace records the thinking level", tr.rows[0]?.effort === "high" && tr.rows[0]?.model === "anthropic:answers-model", tr.rows[0]);

    // ---- The single provider of earlier versions moves to the new tables ----
    await clearModelSettings(A);
    const sql = (file: string) => readFileSync(new URL(file, MIGRATIONS), "utf8");
    await superPool.query(sql("0008_model_config.sql") + sql("0136_model_jobs.sql") + sql("0144_model_providers.sql"));
    await superPool.query("DELETE FROM model_config WHERE tenant_id = $1", [A]);
    await superPool.query(
      `INSERT INTO model_config (tenant_id, provider, endpoint, model, key_cipher, effort, search_model, search_effort, general_effort)
         VALUES ($1, 'openai', $2, 'gpt-a', 'x', 'high', 'gpt-s', null, 'low')`,
      [A, ENDPOINT],
    );
    await superPool.query(sql("0144_model_providers.sql"));
    await superPool.query(sql("0144_model_providers.sql"));
    const moved = await getModelSettings(A);
    const p = moved.providers[0];
    check("the provider moves with its endpoint", moved.providers.length === 1 && p?.kind === "openai" && p.label === "OpenAI" && p.endpoint === ENDPOINT, moved.providers);
    check("the answers job moves with its level", moved.jobs.answers?.providerId === p?.id && moved.jobs.answers?.model === "gpt-a" && moved.jobs.answers?.effort === "high", moved.jobs);
    check("a job with only a model moves with that model", moved.jobs.search?.model === "gpt-s" && moved.jobs.search.effort === null, moved.jobs);
    check("a job with only a level runs the answers model at that level", moved.jobs.general?.model === "gpt-a" && moved.jobs.general.effort === "low", moved.jobs);
    const old = await superPool.query("SELECT moved_at FROM model_config WHERE tenant_id = $1", [A]);
    check("the old row stays for the previous release and is marked moved", old.rows[0]?.moved_at instanceof Date, old.rows[0]);
    // An older build after a rollback saves into model_config with its own upsert, which leaves moved_at as it is.
    await superPool.query(
      `INSERT INTO model_config (tenant_id, provider, model, key_cipher) VALUES ($1, 'anthropic', 'claude-old', 'x')
       ON CONFLICT (tenant_id) DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model, key_cipher = EXCLUDED.key_cipher`,
      [A],
    );
    await superPool.query(sql("0144_model_providers.sql"));
    const kept = await getModelSettings(A);
    check("a tenant that already moved keeps its settings after a rollback", kept.providers.length === 1 && kept.jobs.answers?.model === "gpt-a", kept);
    await clearModelSettings(A);
    await superPool.query(sql("0144_model_providers.sql"));
    check("a tenant that removed its providers doesn't get the old one back", (await getModelSettings(A)).providers.length === 0);
    await superPool.query("DELETE FROM model_config WHERE tenant_id = $1", [A]);
  } finally {
    globalThis.fetch = realFetch;
    await clearModelSettings(A);
    await superPool.query("DELETE FROM draft_traces WHERE tenant_id = $1 AND query = $2", [A, QUERY]);
    await superPool.end();
  }

  if (failures > 0) {
    console.error(`\nMODEL JOBS: ${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nMODEL JOBS: all checks passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
