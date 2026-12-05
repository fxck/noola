import { useEffect, useRef, useState } from "react";
import { Sparkles, KeyRound, Check, AlertTriangle, Loader2, Plug, Plus, Trash2 } from "lucide-react";
import { SettingsRail } from "@/components/settings-rail";
import { ModelCombobox } from "@/components/model-combobox";
import {
  type ModelJob,
  type ModelJobs,
  type ModelProvider,
  type ModelSettings,
  type ModelTestResult,
  type ProviderKind,
  MODEL_JOBS,
  MODEL_JOB_LABELS,
  MODEL_PLACEHOLDER,
  MODEL_SUGGESTIONS,
  PROVIDER_DEFAULT_NAMES,
  PROVIDER_EFFORTS,
  PROVIDER_KIND_LABELS,
  addModelProvider,
  effortLabel,
  fetchModelSettings,
  fetchProviderModels,
  removeModelProvider,
  saveModelJobs,
  testModelSettings,
  updateModelProvider,
} from "@/lib/settings";
import type { ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PopoverSelect } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toaster";
import { cn } from "@/lib/utils";

// Input-mirroring trigger for PopoverSelect in settings forms (matches ui/input.tsx).
const SELECT_TRIGGER =
  "my-0 h-9 w-full justify-between rounded-md border border-input bg-background px-3 py-1 text-sm font-normal shadow-sm hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed";

const PROVIDER_KINDS: ProviderKind[] = ["anthropic", "openai", "google", "custom"];

/** The server's `{ error }` as a sentence, or the fallback. */
function errorMessage(e: unknown, fallback: string): string {
  const detail = (e as ApiError | undefined)?.detail?.trim();
  if (!detail) return fallback;
  return detail.charAt(0).toUpperCase() + detail.slice(1) + (/[.!?]$/.test(detail) ? "" : ".");
}

// An empty provider means the job has no settings of its own, and an empty level runs the model at its default.
type JobForm = { providerId: string | null; model: string; effort: string };
type JobsForm = Record<ModelJob, JobForm>;

function formFrom(jobs: ModelJobs): JobsForm {
  const out = {} as JobsForm;
  for (const job of MODEL_JOBS) {
    const j = jobs[job];
    out[job] = { providerId: j?.providerId ?? null, model: j?.model ?? "", effort: j?.effort ?? "" };
  }
  return out;
}

// A level that the provider kind doesn't take counts as unset.
const levelFor = (kind: ProviderKind, v: string) => (PROVIDER_EFFORTS[kind].includes(v) ? v : "");

/** The PUT body for the form. Without an answers provider every job runs the built-in assistant, so the others are sent as null. */
function jobsFrom(f: JobsForm, providers: ModelProvider[]): ModelJobs {
  const find = (id: string | null) => providers.find((p) => p.id === id);
  const answersSet = !!find(f.answers.providerId);
  const out = {} as ModelJobs;
  for (const job of MODEL_JOBS) {
    const j = f[job];
    const provider = find(j.providerId);
    out[job] =
      provider && answersSet
        ? { providerId: provider.id, model: j.model.trim(), effort: levelFor(provider.kind, j.effort) || null }
        : null;
  }
  return out;
}

const sameJobs = (a: ModelJobs, b: ModelJobs) =>
  MODEL_JOBS.every((job) => {
    const x = a[job];
    const y = b[job];
    if (!x || !y) return x === y;
    return x.providerId === y.providerId && x.model === y.model && (x.effort ?? null) === (y.effort ?? null);
  });

const JOB_BLURBS: Record<ModelJob, string> = {
  answers:
    "The replies the AI writes on the widget, by e-mail and on Discord, and Draft with AI. The other jobs use these settings unless you set their own.",
  search: "The docs-search query that finds the right docs for a customer's question.",
  general: "Auto-tags, topics, thread summaries, conversation QA, the article draft from a ticket, and automations.",
  translation: "Translating conversations for your team, the replies sent to customers, and Translate in the article editor.",
};

const FALLBACK_LABELS: Record<ModelJob, string> = {
  answers: "Built-in assistant",
  search: "Same as answers",
  general: "Same as answers",
  translation: "Same as search",
};

function ProviderRow({
  provider,
  models,
  onReplaced,
  onRemove,
}: {
  provider: ModelProvider;
  /** Undefined while the list loads. */
  models: string[] | undefined;
  onReplaced: (p: ModelProvider) => void;
  onRemove: () => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);

  async function replace() {
    if (!key.trim()) return;
    setBusy(true);
    try {
      onReplaced(await updateModelProvider(provider.id, { apiKey: key.trim() }));
      setReplacing(false);
      setKey("");
      toast.success("Key replaced.");
    } catch (e) {
      toast.error(errorMessage(e, "Couldn't replace the key. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="space-y-3 rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">{provider.label}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {PROVIDER_KIND_LABELS[provider.kind]}
            {models === undefined ? " · Checking models…" : models.length > 0 && ` · ${models.length} models`}
          </p>
          {provider.endpoint && <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{provider.endpoint}</p>}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
          onClick={onRemove}
          aria-label={`Remove ${provider.label}`}
          title="Remove provider"
        >
          <Trash2 className="size-4" />
        </Button>
      </div>

      {replacing ? (
        <div className="flex items-center gap-2">
          <Input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void replace();
            }}
            placeholder="Enter a new key to replace the saved one"
            aria-label={`New API key for ${provider.label}`}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <Button size="sm" onClick={() => void replace()} disabled={busy || !key.trim()}>
            {busy ? <Loader2 className="animate-spin" /> : "Save"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setReplacing(false);
              setKey("");
            }}
            disabled={busy}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3 py-2 text-sm">
          <span className="flex items-center gap-2 text-muted-foreground">
            <KeyRound className="size-4" /> Key saved ••••
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => setReplacing(true)}>
            Replace key
          </Button>
        </div>
      )}

      {models !== undefined && models.length === 0 && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          No models listed. The key may be wrong, or the provider doesn't list its models - you can still type a model id below.
        </p>
      )}
    </li>
  );
}

function AddProviderForm({ onAdded, onCancel }: { onAdded: (p: ModelProvider) => void; onCancel?: () => void }) {
  const [kind, setKind] = useState<ProviderKind>("anthropic");
  const [label, setLabel] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const custom = kind === "custom";
  const ready = !!apiKey.trim() && (!custom || !!endpoint.trim());

  async function add() {
    if (!ready) return;
    setBusy(true);
    try {
      const added = await addModelProvider({
        kind,
        apiKey: apiKey.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(custom ? { endpoint: endpoint.trim() } : {}),
      });
      toast.success(`${added.label} added.`);
      onAdded(added);
    } catch (e) {
      toast.error(errorMessage(e, custom ? "Couldn't add the provider. Check the endpoint URL and key." : "Couldn't add the provider. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="group" aria-label="Add provider" className="space-y-3 rounded-lg border border-dashed p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Label className="flex flex-col gap-1.5">
          <span>Provider</span>
          <PopoverSelect
            value={kind}
            align="start"
            options={PROVIDER_KINDS.map((k) => ({ value: k, label: PROVIDER_KIND_LABELS[k] }))}
            onChange={(v) => {
              if (v !== null) setKind(v as ProviderKind);
            }}
            buttonClassName={SELECT_TRIGGER}
          />
        </Label>
        <div className="space-y-1.5">
          <Label htmlFor="provider-name">
            Name <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id="provider-name"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={PROVIDER_DEFAULT_NAMES[kind]}
            maxLength={60}
            autoComplete="off"
          />
        </div>
      </div>
      {custom && (
        <div className="space-y-1.5">
          <Label htmlFor="provider-endpoint">Endpoint</Label>
          <Input
            id="provider-endpoint"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            placeholder="https://api.your-provider.com/v1"
            autoComplete="off"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">OpenAI-compatible base URL. We'll call its chat-completions endpoint.</p>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="provider-key">API key</Label>
        <Input
          id="provider-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Paste your API key"
          autoComplete="off"
          spellCheck={false}
        />
        <p className="text-xs text-muted-foreground">Stored encrypted and never shown again.</p>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => void add()} disabled={busy || !ready}>
          {busy ? (
            <>
              <Loader2 className="animate-spin" /> Adding…
            </>
          ) : (
            "Add provider"
          )}
        </Button>
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

/** One job's provider, model and thinking level. The model and level are hidden while the job uses another job's settings. */
function JobFields({
  job,
  form,
  providers,
  models,
  disabled,
  onProvider,
  onModel,
  onEffort,
}: {
  job: ModelJob;
  form: JobForm;
  providers: ModelProvider[];
  models: Record<string, string[]>;
  /** Set while answers runs on the built-in assistant, which then runs every job. */
  disabled: boolean;
  onProvider: (id: string | null) => void;
  onModel: (v: string) => void;
  onEffort: (v: string) => void;
}) {
  const provider = disabled ? undefined : providers.find((p) => p.id === form.providerId);
  const levels = provider ? PROVIDER_EFFORTS[provider.kind] : [];
  const listed = provider ? models[provider.id] : undefined;
  const suggestions = listed?.length ? listed : provider ? MODEL_SUGGESTIONS[provider.kind] : [];
  const id = `${job}-model`;
  return (
    <div role="group" aria-labelledby={`${job}-title`} className="space-y-3 rounded-lg border p-4">
      <div>
        <p id={`${job}-title`} className="text-sm font-medium text-foreground">
          {MODEL_JOB_LABELS[job]}
          {job === "answers" && <span className="text-muted-foreground"> (default)</span>}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">{JOB_BLURBS[job]}</p>
      </div>
      <div
        className={cn(
          "grid gap-3",
          provider && (levels.length > 0 ? "sm:grid-cols-[10rem_minmax(0,1fr)_8.5rem]" : "sm:grid-cols-[10rem_minmax(0,1fr)]"),
        )}
      >
        <Label className={cn("flex flex-col gap-1.5", !provider && "sm:w-60")}>
          <span>Provider</span>
          <PopoverSelect
            value={provider?.id ?? null}
            align="start"
            disabled={disabled}
            options={[{ value: null, label: FALLBACK_LABELS[job] }, ...providers.map((p) => ({ value: p.id, label: p.label }))]}
            onChange={onProvider}
            buttonClassName={SELECT_TRIGGER}
          />
        </Label>
        {provider && (
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={id}>Model</Label>
            <ModelCombobox
              id={id}
              value={form.model}
              onChange={(v) => onModel(v)}
              groups={[{ id: provider.id, models: suggestions }]}
              placeholder={MODEL_PLACEHOLDER[provider.kind]}
            />
          </div>
        )}
        {provider && levels.length > 0 && (
          <Label className="flex flex-col gap-1.5">
            <span>Thinking level</span>
            <PopoverSelect
              value={levels.includes(form.effort) ? form.effort : null}
              align="start"
              options={[{ value: null, label: "Model default" }, ...levels.map((l) => ({ value: l, label: effortLabel(l) }))]}
              onChange={(v) => onEffort(v ?? "")}
              buttonClassName={SELECT_TRIGGER}
            />
          </Label>
        )}
      </div>
    </div>
  );
}

// A failed job carries its own error in the list, so the summary repeats none of them.
function testSummary(r: ModelTestResult): string {
  if (r.jobs.length === 0) {
    return r.ok ? "Connection succeeded." : r.error || "Connection failed. Check the providers and their keys.";
  }
  return r.ok ? "Connection succeeded. Every job's model responded." : "Connection failed. Check the jobs marked below.";
}

export function SettingsModelPage() {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [jobs, setJobs] = useState<JobsForm | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ModelProvider | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  // Each provider's model list, keyed by provider id. Listing models costs no generation quota.
  const [models, setModels] = useState<Record<string, string[]>>({});
  const requested = useRef(new Set<string>());
  // The number of the latest request per provider, so an older response never overwrites a newer list.
  const latest = useRef(new Map<string, number>());
  const loadModels = useRef((id: string) => {
    requested.current.add(id);
    const seq = (latest.current.get(id) ?? 0) + 1;
    latest.current.set(id, seq);
    const settle = (list: string[]) => {
      if (latest.current.get(id) === seq) setModels((m) => ({ ...m, [id]: list }));
    };
    fetchProviderModels(id).then(settle, () => settle([]));
  }).current;
  useEffect(() => {
    for (const p of settings?.providers ?? []) if (!requested.current.has(p.id)) loadModels(p.id);
  }, [settings, loadModels]);

  const load = useRef(async () => {
    setLoadError(false);
    try {
      const s = await fetchModelSettings();
      setSettings(s);
      setJobs(formFrom(s.jobs));
      setAdding(s.providers.length === 0);
    } catch {
      setLoadError(true);
    }
  }).current;

  useEffect(() => {
    void load();
  }, [load]);

  const providers = settings?.providers ?? [];
  const kindOf = (id: string | null) => providers.find((p) => p.id === id)?.kind;
  const input = jobs ? jobsFrom(jobs, providers) : null;
  const dirty = !!input && !!settings && !sameJobs(input, settings.jobs);
  const answersOff = !input?.answers;
  const anyLevels = providers.some((p) => PROVIDER_EFFORTS[p.kind].length > 0);

  function patchJob(job: ModelJob, p: Partial<JobForm>) {
    setJobs((f) => (f ? { ...f, [job]: { ...f[job], ...p } } : f));
    setTestResult(null);
  }

  // Another kind's model ids don't run here, so a switch clears the model, and a switch back restores the saved one.
  function switchProvider(job: ModelJob, providerId: string | null) {
    setJobs((f) => {
      if (!f || f[job].providerId === providerId) return f;
      const saved = settings?.jobs[job];
      const cur = f[job];
      const back = !!saved && saved.providerId === providerId;
      const model = back ? saved.model : kindOf(cur.providerId) === kindOf(providerId) ? cur.model : "";
      return { ...f, [job]: { providerId, model, effort: back ? (saved.effort ?? "") : cur.effort } };
    });
    setTestResult(null);
  }

  function providerAdded(p: ModelProvider) {
    setSettings((s) => (s ? { ...s, providers: [...s.providers, p] } : s));
    setAdding(false);
    loadModels(p.id);
  }

  function providerReplaced(p: ModelProvider) {
    setSettings((s) => (s ? { ...s, providers: s.providers.map((x) => (x.id === p.id ? p : x)) } : s));
    setModels((m) => {
      const { [p.id]: _, ...rest } = m;
      return rest;
    });
    loadModels(p.id);
    setTestResult(null);
  }

  async function confirmRemove() {
    if (!removing) return;
    const gone = removing;
    setRemoveBusy(true);
    try {
      await removeModelProvider(gone.id);
      setSettings((s) => (s ? { ...s, providers: s.providers.filter((p) => p.id !== gone.id) } : s));
      setJobs((f) => {
        if (!f) return f;
        const next = { ...f };
        for (const job of MODEL_JOBS) if (next[job].providerId === gone.id) next[job] = { providerId: null, model: "", effort: "" };
        return next;
      });
      toast.success(`${gone.label} removed.`);
    } catch (e) {
      toast.error(errorMessage(e, "Couldn't remove the provider. Please try again."));
    } finally {
      setRemoveBusy(false);
      setRemoving(null);
    }
  }

  async function save() {
    if (!input) return;
    const blank = MODEL_JOBS.find((job) => input[job] && !input[job].model);
    if (blank) {
      toast.error(`Enter a model for the ${MODEL_JOB_LABELS[blank]} job.`);
      return;
    }
    setSaving(true);
    setTestResult(null);
    try {
      const saved = await saveModelJobs(input);
      setSettings(saved);
      setJobs(formFrom(saved.jobs));
      toast.success("Model settings saved.");
    } catch (e) {
      toast.error(errorMessage(e, "Couldn't save settings. Please try again."));
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await testModelSettings());
    } catch {
      setTestResult({ ok: false, error: "The test request failed to reach the server.", jobs: [] });
    } finally {
      setTesting(false);
    }
  }

  return (
    <>
      <div className="flex min-h-0 flex-1">
        <SettingsRail active="model" />

        {/* ── page body ─────────────────────────────────────────── */}
        <div className="min-w-0 flex-1 overflow-y-auto">
          {jobs === null && !loadError ? (
            <div className="grid h-full place-items-center py-10">
              <Spinner />
            </div>
          ) : loadError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <AlertTriangle className="size-7 text-muted-foreground/50" />
              <p className="text-sm text-muted-foreground">Couldn't load your AI &amp; Model settings.</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                Try again
              </Button>
            </div>
          ) : jobs && settings ? (
            <>
              <header className="flex h-12 shrink-0 items-center gap-2 px-6">
                <h1 className="text-sm font-semibold tracking-tight">AI &amp; Model</h1>
                <Button size="sm" className="ml-auto" onClick={() => void save()} disabled={saving || !dirty}>
                  {saving ? (
                    <>
                      <Loader2 className="animate-spin" /> Saving…
                    </>
                  ) : (
                    "Save changes"
                  )}
                </Button>
              </header>
              <p className="px-6 text-small text-muted-foreground">
                Add your AI providers, then choose the model that runs each job and how much it thinks. Without a
                provider, the built-in assistant answers.
              </p>

              <div className="max-w-2xl px-6 pb-10 pt-4">
                {/* Providers */}
                <div className="space-y-4 rounded-xl border bg-card p-6 shadow-sm">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <h2 className="text-sm font-semibold">Providers</h2>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Each provider has its own API key, stored encrypted and never shown again. Changes here save
                        right away.
                      </p>
                    </div>
                    {!adding && (
                      <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
                        <Plus /> Add provider
                      </Button>
                    )}
                  </div>
                  {providers.length > 0 && (
                    <ul className="space-y-3">
                      {providers.map((p) => (
                        <ProviderRow
                          key={p.id}
                          provider={p}
                          models={models[p.id]}
                          onReplaced={providerReplaced}
                          onRemove={() => setRemoving(p)}
                        />
                      ))}
                    </ul>
                  )}
                  {adding ? (
                    <AddProviderForm onAdded={providerAdded} onCancel={providers.length > 0 ? () => setAdding(false) : undefined} />
                  ) : (
                    providers.length === 0 && (
                      <p className="text-sm text-muted-foreground">No providers yet. Add one to run the AI on your own model.</p>
                    )
                  )}
                </div>

                {/* Model per job */}
                <div className="mt-5 space-y-4 rounded-xl border bg-card p-6 shadow-sm">
                  <div>
                    <h2 className="text-sm font-semibold">Model per job</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Pick a listed model or type any id the provider serves. A typo breaks the job, so test after
                      saving.
                      {anyLevels &&
                        " Only some models accept a thinking level (OpenAI reasoning models, Claude 4.6 and newer, Gemini thinking models). Test connection checks it."}
                    </p>
                  </div>
                  {answersOff && (
                    <div className="flex items-start gap-2 rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                      <Sparkles className="mt-0.5 size-4 shrink-0 text-signal-text" />
                      <p>
                        Every job runs on the built-in assistant.
                        {providers.length > 0
                          ? " Pick a provider for Answers for full LLM-written replies."
                          : " Add a provider above for full LLM-written replies."}
                      </p>
                    </div>
                  )}
                  {MODEL_JOBS.map((job) => (
                    <JobFields
                      key={job}
                      job={job}
                      form={jobs[job]}
                      providers={providers}
                      models={models}
                      disabled={job !== "answers" && answersOff}
                      onProvider={(id) => switchProvider(job, id)}
                      onModel={(v) => patchJob(job, { model: v })}
                      onEffort={(v) => patchJob(job, { effort: v })}
                    />
                  ))}
                </div>

                {/* Actions */}
                <div className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button
                    variant="outline"
                    onClick={() => void test()}
                    disabled={testing || saving || dirty || !settings.jobs.answers}
                    title={
                      !settings.jobs.answers
                        ? "The built-in assistant is always available."
                        : dirty
                          ? "Save your changes before testing."
                          : "Send a short request on each job's saved model"
                    }
                  >
                    {testing ? (
                      <>
                        <Loader2 className="animate-spin" /> Testing…
                      </>
                    ) : (
                      <>
                        <Plug /> Test connection
                      </>
                    )}
                  </Button>
                  {dirty && <span className="text-xs text-muted-foreground">Unsaved changes - save before testing.</span>}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  The test sends one short request per distinct provider, model and level, and each counts against
                  that provider's daily quota. A free Gemini key allows 20 requests a day.
                </p>

                {/* Inline test result */}
                {testResult && (
                  <div
                    className={cn(
                      "mt-4 flex items-start gap-2 rounded-lg border p-3 text-sm",
                      testResult.ok
                        ? "border-primary/25 bg-primary/5 text-foreground"
                        : "border-destructive/30 bg-destructive/5 text-foreground",
                    )}
                  >
                    {testResult.ok ? (
                      <Check className="mt-0.5 size-4 shrink-0 text-signal-text" />
                    ) : (
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
                    )}
                    <div className="min-w-0 flex-1 space-y-2">
                      <p>{testSummary(testResult)}</p>
                      {testResult.jobs.length > 0 && (
                        <ul className="space-y-1 text-xs">
                          {testResult.jobs.map((j) => (
                            <li key={j.job} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              {j.ok ? (
                                <Check className="size-3.5 shrink-0 text-signal-text" />
                              ) : (
                                <AlertTriangle className="size-3.5 shrink-0 text-destructive" />
                              )}
                              <span className="font-medium">{MODEL_JOB_LABELS[j.job]}</span>
                              <span className="text-muted-foreground">
                                {j.provider} · <span className="font-mono">{j.model}</span>
                                {j.effort && ` · ${effortLabel(j.effort)}`}
                              </span>
                              {j.error && <span className="basis-full text-destructive sm:basis-auto">{j.error}</span>}
                            </li>
                          ))}
                          {testResult.jobs.length < MODEL_JOBS.length && (
                            <li className="text-muted-foreground">
                              Jobs not listed run on the same provider, model and level as a job above.
                            </li>
                          )}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={removing !== null}
        title="Remove this provider?"
        message={
          removing ? (
            <>
              <span className="font-medium text-foreground">{removing.label}</span> and its key will be deleted. This
              can't be undone.
            </>
          ) : undefined
        }
        confirmLabel="Remove"
        destructive
        busy={removeBusy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
      />
    </>
  );
}
