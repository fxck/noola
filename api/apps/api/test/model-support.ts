import type { ChatProvider } from "../src/model.js";

// Sets up a tenant's hosted model for a test. modelconfig is imported on first use, so a test can set its env before.

/** Whether the tenant has a model provider, which a test must not overwrite. */
export async function hasHostedModel(tenantId: string): Promise<boolean> {
  const { getModelSettings } = await import("../src/modelconfig.js");
  return (await getModelSettings(tenantId)).providers.length > 0;
}

/** Makes `model` on a new provider the only model the tenant runs, for every job. */
export async function useHostedModel(tenantId: string, opts: { kind: ChatProvider; endpoint: string; model: string; apiKey?: string }) {
  const { addModelProvider, clearModelSettings, putModelJobs } = await import("../src/modelconfig.js");
  await clearModelSettings(tenantId);
  const provider = await addModelProvider(tenantId, { kind: opts.kind, endpoint: opts.endpoint, apiKey: opts.apiKey ?? "k" });
  await putModelJobs(tenantId, { answers: { providerId: provider.id, model: opts.model }, search: null, general: null, translation: null });
  return provider;
}

/** Removes the tenant's providers, so it runs on the built-in assistant. */
export async function useBuiltInModel(tenantId: string): Promise<void> {
  const { clearModelSettings } = await import("../src/modelconfig.js");
  await clearModelSettings(tenantId);
}
