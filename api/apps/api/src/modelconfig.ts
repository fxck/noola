import { withTenant } from "@repo/db";
import { MODEL_JOBS, type ModelJobsInput, type ModelProviderInput, type ModelProviderPatch } from "@repo/contracts";
import {
  modelDriver,
  HttpChatModelDriver,
  clip,
  type ModelServingDriver,
  type ChatProvider,
} from "./model.js";
import { encryptSecret, decryptSecret, encryptionAvailable } from "./crypto.js";

// A workspace's model providers, each with its own encrypted key, and the provider and model that each AI job runs on.
// resolveModelDriver() turns them into a live driver, and the rule baseline runs whenever no hosted model is set up.

/** What the model is used for. Search covers the docs-search query, translation the conversations and articles. */
export type ModelJob = (typeof MODEL_JOBS)[number];

/** Thinking levels each provider is offered. A custom OpenAI-compatible endpoint gets none, as its support is unknown. */
export const PROVIDER_EFFORTS: Record<ChatProvider, readonly string[]> = {
  anthropic: ["low", "medium", "high"],
  openai: ["low", "medium", "high"],
  google: ["low", "medium", "high"],
  custom: [],
};

const PROVIDER_LABELS: Record<ChatProvider, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", custom: "Custom" };

// A job without settings of its own uses the next job's settings in its list.
const FALLBACKS: Record<ModelJob, ModelJob[]> = {
  answers: ["answers"],
  search: ["search", "answers"],
  general: ["general", "answers"],
  translation: ["translation", "search", "answers"],
};

/** A provider as the client sees it. The key never leaves the server, and every provider has one. */
export interface ModelProviderView {
  id: string;
  kind: ChatProvider;
  label: string;
  endpoint: string | null;
}

export interface ModelJobSetting {
  providerId: string;
  model: string;
  /** Null runs the model at its own default. */
  effort: string | null;
}

export interface ModelSettingsView {
  providers: ModelProviderView[];
  /** Null uses another job's settings, as FALLBACKS lists. A null answers job runs the built-in assistant. */
  jobs: Record<ModelJob, ModelJobSetting | null>;
}

interface ProviderRow extends ModelProviderView {
  keyCipher: string;
}

interface Settings {
  providers: ProviderRow[];
  jobs: Record<ModelJob, ModelJobSetting | null>;
}

function fail(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkProviderId(id: string): void {
  if (!UUID.test(id)) throw fail(404, "provider not found");
}

async function readSettings(tenantId: string): Promise<Settings> {
  return withTenant(tenantId, async (c) => {
    const providers = await c.query(
      "SELECT id, kind, label, endpoint, key_cipher FROM model_providers WHERE tenant_id = current_tenant() ORDER BY created_at, id",
    );
    const jobs = await c.query("SELECT job, provider_id, model, effort FROM model_jobs WHERE tenant_id = current_tenant()");
    const settings: Settings = {
      providers: providers.rows.map((r) => ({ id: r.id, kind: r.kind, label: r.label, endpoint: r.endpoint, keyCipher: r.key_cipher })),
      jobs: { answers: null, search: null, general: null, translation: null },
    };
    for (const r of jobs.rows) settings.jobs[r.job as ModelJob] = { providerId: r.provider_id, model: r.model, effort: r.effort };
    return settings;
  });
}

function toView(s: Settings): ModelSettingsView {
  return { providers: s.providers.map(({ keyCipher: _, ...p }) => p), jobs: s.jobs };
}

export async function getModelSettings(tenantId: string): Promise<ModelSettingsView> {
  return toView(await readSettings(tenantId));
}

function encryptKey(apiKey: string): string {
  if (!encryptionAvailable()) throw fail(503, "key storage unavailable (MODEL_KEY_SECRET not set)");
  return encryptSecret(apiKey);
}

export async function addModelProvider(tenantId: string, input: ModelProviderInput): Promise<ModelProviderView> {
  const endpoint = input.endpoint?.trim() || null;
  if (input.kind === "custom" && !endpoint) throw fail(400, "endpoint is required for a custom (OpenAI-compatible) provider");
  const cipher = encryptKey(input.apiKey);
  return withTenant(tenantId, async (c) => {
    const r = await c.query(
      `INSERT INTO model_providers (tenant_id, kind, label, endpoint, key_cipher)
         VALUES (current_tenant(), $1, $2, $3, $4) RETURNING id, kind, label, endpoint`,
      [input.kind, input.label ?? PROVIDER_LABELS[input.kind], endpoint, cipher],
    );
    return r.rows[0] as ModelProviderView;
  });
}

export async function updateModelProvider(tenantId: string, id: string, patch: ModelProviderPatch): Promise<ModelProviderView> {
  checkProviderId(id);
  const cipher = patch.apiKey ? encryptKey(patch.apiKey) : null;
  return withTenant(tenantId, async (c) => {
    const r = await c.query(
      `UPDATE model_providers
          SET label = COALESCE($2, label), endpoint = COALESCE($3, endpoint), key_cipher = COALESCE($4, key_cipher)
        WHERE id = $1 RETURNING id, kind, label, endpoint`,
      [id, patch.label ?? null, patch.endpoint?.trim() || null, cipher],
    );
    if (!r.rowCount) throw fail(404, "provider not found");
    return r.rows[0] as ModelProviderView;
  });
}

/** Removes a provider that no job uses. */
export async function deleteModelProvider(tenantId: string, id: string): Promise<void> {
  checkProviderId(id);
  await withTenant(tenantId, async (c) => {
    const used = await c.query("SELECT job FROM model_jobs WHERE provider_id = $1 ORDER BY job", [id]);
    if (used.rowCount) throw fail(409, `the provider runs the ${used.rows.map((r) => r.job).join(", ")} job - pick another provider there first`);
    const r = await c.query("DELETE FROM model_providers WHERE id = $1", [id]);
    if (!r.rowCount) throw fail(404, "provider not found");
  });
}

/** Replaces every job's settings. The other jobs fall back to answers, so they need the answers job set. */
export async function putModelJobs(tenantId: string, input: ModelJobsInput): Promise<ModelSettingsView> {
  const { providers } = await readSettings(tenantId);
  if (!input.answers && MODEL_JOBS.some((job) => input[job])) throw fail(400, "set the answers job before the other jobs");
  for (const job of MODEL_JOBS) {
    const setting = input[job];
    if (!setting) continue;
    const provider = providers.find((p) => p.id === setting.providerId);
    if (!provider) throw fail(400, `the ${job} job's provider does not exist`);
    const allowed = PROVIDER_EFFORTS[provider.kind];
    if (setting.effort && !allowed.includes(setting.effort)) {
      throw fail(400, `thinking level must be one of: ${allowed.join(", ") || "none for this provider"}`);
    }
  }
  await withTenant(tenantId, async (c) => {
    await c.query("DELETE FROM model_jobs WHERE tenant_id = current_tenant()");
    for (const job of MODEL_JOBS) {
      const setting = input[job];
      if (!setting) continue;
      await c.query(
        "INSERT INTO model_jobs (tenant_id, job, provider_id, model, effort) VALUES (current_tenant(), $1, $2, $3, $4)",
        [job, setting.providerId, setting.model.trim(), setting.effort || null],
      );
    }
  });
  return getModelSettings(tenantId);
}

/** Removes every job setting and provider, so the workspace runs on the built-in assistant. */
export async function clearModelSettings(tenantId: string): Promise<void> {
  await withTenant(tenantId, async (c) => {
    await c.query("DELETE FROM model_jobs WHERE tenant_id = current_tenant()");
    await c.query("DELETE FROM model_providers WHERE tenant_id = current_tenant()");
  });
}

interface Choice {
  provider: ProviderRow;
  model: string;
  effort: string | null;
}

/**
 * The provider, model and level that `job` runs on, or null for the built-in assistant.
 * An override model runs on the override provider, or on the job's provider when none is given or it no longer exists.
 */
function choose(s: Settings, job: ModelJob, override?: { model?: string; providerId?: string }): Choice | null {
  const setting = FALLBACKS[job].map((j) => s.jobs[j]).find((x) => x) ?? null;
  if (!setting) return null;
  const own = s.providers.find((p) => p.id === setting.providerId);
  if (!own) return null;
  const model = override?.model?.trim();
  if (!model) return { provider: own, model: setting.model, effort: setting.effort };
  const other = override?.providerId ? s.providers.find((p) => p.id === override.providerId) : undefined;
  if (other && other.id !== own.id) return { provider: other, model, effort: null };
  return { provider: own, model, effort: setting.effort };
}

function driverFor(choice: Choice | null): ModelServingDriver {
  if (!choice) return modelDriver;
  const apiKey = decryptSecret(choice.provider.keyCipher);
  if (!apiKey) return modelDriver;
  return new HttpChatModelDriver({
    provider: choice.provider.kind,
    endpoint: choice.provider.endpoint,
    model: choice.model,
    apiKey,
    effort: choice.effort,
  });
}

/**
 * Resolve a tenant's settings into a live model driver for a job, answers unless given.
 * Falls back to the rule baseline when there is no hosted model for the job or its key won't decrypt.
 */
export async function resolveModelDriver(
  tenantId: string,
  override?: { model?: string; providerId?: string; job?: ModelJob },
): Promise<ModelServingDriver> {
  // Deterministic escape hatch for tests / CI / eval: force the rule baseline so runs
  // are reproducible and never spend a tenant's real key. Off in normal operation.
  if (process.env.FORCE_RULE_MODEL === "1") return modelDriver;
  const settings = await readSettings(tenantId).catch(() => null);
  return settings ? driverFor(choose(settings, override?.job ?? "answers", override)) : modelDriver;
}

/** The chat models a provider serves its key, for the model pickers. Empty when the provider doesn't list them. */
export async function listProviderModels(tenantId: string, providerId: string): Promise<string[]> {
  const provider = (await readSettings(tenantId)).providers.find((p) => p.id === providerId);
  if (!provider) throw fail(404, "provider not found");
  const driver = driverFor({ provider, model: "", effort: null });
  return driver instanceof HttpChatModelDriver ? driver.listModels() : [];
}

/** Every provider with its models, for the automation step's model picker. */
export async function listAllModels(tenantId: string): Promise<Array<{ id: string; label: string; kind: ChatProvider; models: string[] }>> {
  const { providers } = await readSettings(tenantId);
  return Promise.all(
    providers.map(async (p) => {
      const driver = driverFor({ provider: p, model: "", effort: null });
      return { id: p.id, label: p.label, kind: p.kind, models: driver instanceof HttpChatModelDriver ? await driver.listModels() : [] };
    }),
  );
}

export interface ModelJobTest {
  job: ModelJob;
  provider: string;
  model: string;
  effort: string | null;
  ok: boolean;
  error?: string;
}

/**
 * Runs a tiny request on each job's model.
 * A job on the same provider, model and level as an earlier job is skipped, to spare a free tier's daily quota.
 */
export async function testModelConfig(tenantId: string): Promise<{ ok: boolean; error?: string; jobs: ModelJobTest[] }> {
  if (process.env.FORCE_RULE_MODEL === "1") return { ok: true, jobs: [] };
  const settings = await readSettings(tenantId);
  const jobs: ModelJobTest[] = [];
  const tested = new Set<string>();
  for (const job of MODEL_JOBS) {
    const choice = choose(settings, job);
    if (!choice) continue;
    const key = `${choice.provider.id}\n${choice.model}\n${choice.effort ?? ""}`;
    if (tested.has(key)) continue;
    tested.add(key);
    const driver = driverFor(choice);
    const result: ModelJobTest = { job, provider: choice.provider.label, model: choice.model, effort: choice.effort, ok: false };
    if (!(driver instanceof HttpChatModelDriver)) {
      jobs.push({ ...result, error: "the provider's key can't be read - enter it again" });
      continue;
    }
    try {
      const out =
        job === "answers"
          ? (await driver.draftReply({
              customerMessage: "This is a connection test. Reply with a short greeting.",
              sources: [{ title: "Connection test", text: "Confirm the model responds." }],
            })).text
          : await driver.complete("You are a connection test.", "Reply with the single word OK.");
      jobs.push(out.trim() ? { ...result, ok: true } : { ...result, error: "empty response from model" });
    } catch (e) {
      jobs.push({ ...result, error: clip((e as Error).message, 200) });
    }
  }
  const failed = jobs.find((j) => !j.ok);
  return { ok: !failed, error: failed?.error, jobs };
}
