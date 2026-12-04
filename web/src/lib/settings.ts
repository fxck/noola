import { api } from "@/lib/api";

// AI & Model settings client: a workspace's model providers and the provider, model and level of each AI job.
// A provider's API key is write-only - the server never returns it, and every provider has one.

export type ProviderKind = "anthropic" | "openai" | "google" | "custom";

export type ModelJob = "answers" | "search" | "general" | "translation";

export const MODEL_JOBS: readonly ModelJob[] = ["answers", "search", "general", "translation"];

export const MODEL_JOB_LABELS: Record<ModelJob, string> = {
  answers: "Answers",
  search: "Search",
  general: "General",
  translation: "Translation",
};

export interface ModelProvider {
  id: string;
  kind: ProviderKind;
  label: string;
  /** The OpenAI-compatible base URL of a custom provider. */
  endpoint: string | null;
}

export interface ModelJobSetting {
  providerId: string;
  model: string;
  /** Null runs the model at its own default. */
  effort: string | null;
}

/** A null search or general job uses answers, a null translation job uses search, and a null answers job the built-in assistant. */
export type ModelJobs = Record<ModelJob, ModelJobSetting | null>;

export interface ModelSettings {
  providers: ModelProvider[];
  jobs: ModelJobs;
}

export interface ModelProviderInput {
  kind: ProviderKind;
  label?: string;
  endpoint?: string;
  apiKey: string;
}

/** An omitted field keeps its value. */
export interface ModelProviderPatch {
  label?: string;
  endpoint?: string;
  apiKey?: string;
}

export interface ModelJobTest {
  job: ModelJob;
  /** The provider's label. */
  provider: string;
  model: string;
  effort: string | null;
  ok: boolean;
  error?: string;
}

export interface ModelTestResult {
  ok: boolean;
  error?: string;
  /** One entry per distinct provider, model and level. Empty for the built-in assistant. */
  jobs: ModelJobTest[];
}

export interface AvailableProvider {
  id: string;
  label: string;
  kind: ProviderKind;
  models: string[];
}

/** The thinking levels each provider kind accepts. Mirrors the server's PROVIDER_EFFORTS. */
export const PROVIDER_EFFORTS: Record<ProviderKind, readonly string[]> = {
  anthropic: ["low", "medium", "high"],
  openai: ["low", "medium", "high"],
  google: ["low", "medium", "high"],
  custom: [],
};

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  custom: "Custom OpenAI-compatible",
};

/** The name the server gives a provider added without one. */
export const PROVIDER_DEFAULT_NAMES: Record<ProviderKind, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  custom: "Custom",
};

export const MODEL_PLACEHOLDER: Record<ProviderKind, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-4o-mini",
  google: "gemini-3.5-flash",
  custom: "e.g. llama-3.1-70b-instruct",
};

/** The model menu of a provider whose key lists no models. Typing any other id stays allowed. */
export const MODEL_SUGGESTIONS: Record<ProviderKind, string[]> = {
  anthropic: [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-1",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-8",
  ],
  openai: ["gpt-4o-mini", "gpt-4o", "gpt-4.1", "gpt-4.1-mini", "o4-mini", "o3"],
  google: ["gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash"],
  custom: [],
};

// ── Settings layout (D10) ─────────────────────────────────────────────────────
// One shared width contract so sibling settings panels stop jumping width as you move
// between them: list-style panels share the wider measure, pure narrow forms the tighter.
export const SETTINGS_PANEL = "mx-auto w-full max-w-3xl p-6";
export const SETTINGS_PANEL_NARROW = "mx-auto w-full max-w-2xl p-6";

export async function fetchModelSettings(): Promise<ModelSettings> {
  return api<ModelSettings>("/settings/model");
}

export async function addModelProvider(input: ModelProviderInput): Promise<ModelProvider> {
  return api<ModelProvider>("/settings/model/providers", { method: "POST", body: JSON.stringify(input) });
}

export async function updateModelProvider(id: string, patch: ModelProviderPatch): Promise<ModelProvider> {
  return api<ModelProvider>(`/settings/model/providers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** Refused with a 409 while a job runs on the provider. */
export async function removeModelProvider(id: string): Promise<void> {
  await api<{ ok: true }>(`/settings/model/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** The chat models that the provider's key can use. Empty when the key is wrong or the provider doesn't list them. */
export async function fetchProviderModels(id: string): Promise<string[]> {
  return (await api<{ models: string[] }>(`/settings/model/providers/${encodeURIComponent(id)}/models`)).models;
}

export async function saveModelJobs(jobs: ModelJobs): Promise<ModelSettings> {
  return api<ModelSettings>("/settings/model/jobs", { method: "PUT", body: JSON.stringify(jobs) });
}

/** Every provider with its models, for the model picker of an automation's AI agent step. */
export async function fetchAvailableModels(): Promise<AvailableProvider[]> {
  return (await api<{ providers: AvailableProvider[] }>("/settings/model/available")).providers;
}

/** Sends a short request on each saved job's model. */
export async function testModelSettings(): Promise<ModelTestResult> {
  return api<ModelTestResult>("/settings/model/test", { method: "POST", body: "{}" });
}

// ── Translation (Wave 4) ─────────────────────────────────────────────────────

export interface TranslationSettings {
  /** The language that customer messages are translated into (ISO-639-1). */
  workspaceLocale: string;
  /** Other languages the team reads. Messages in them are never translated. */
  teamLocales: string[];
  /** Translate customer messages that the team can't read. */
  translateInbound: boolean;
  /** Translate replies into the customer's language when the team can't read it. */
  translateOutbound: boolean;
  updatedAt: string | null;
}

export type TranslationSettingsInput = Omit<TranslationSettings, "updatedAt">;

/** The languages the detector can name — offered in the workspace-language picker. `null` names the
 *  "leave undetected" nothing; every value here maps 1:1 to the server's LANGUAGE_NAMES. */
export const WORKSPACE_LANGUAGES: { value: string; label: string }[] = [
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "pt", label: "Portuguese" },
  { value: "it", label: "Italian" },
  { value: "nl", label: "Dutch" },
  { value: "cs", label: "Czech" },
  { value: "sk", label: "Slovak" },
  { value: "pl", label: "Polish" },
  { value: "hu", label: "Hungarian" },
  { value: "ru", label: "Russian" },
  { value: "uk", label: "Ukrainian" },
  { value: "zh", label: "Chinese" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
  { value: "ar", label: "Arabic" },
];

// ISO-639-1 → display name (superset of the picker: also the script-detected languages a customer
// might write in but a workspace wouldn't be set to). Mirrors the server's LANGUAGE_NAMES.
const LANGUAGE_NAMES: Record<string, string> = {
  ...Object.fromEntries(WORKSPACE_LANGUAGES.map((l) => [l.value, l.label])),
  he: "Hebrew",
  el: "Greek",
};

/** Human-readable language name for an ISO code, falling back to the upper-cased code / "Unknown". */
export function localeName(code: string | null | undefined): string {
  if (!code) return "Unknown";
  return LANGUAGE_NAMES[code] ?? code.toUpperCase();
}

export async function fetchTranslationSettings(): Promise<TranslationSettings> {
  return api<TranslationSettings>("/settings/translation");
}

export async function saveTranslationSettings(input: TranslationSettingsInput): Promise<TranslationSettings> {
  return api<TranslationSettings>("/settings/translation", { method: "PUT", body: JSON.stringify(input) });
}

// ── Docs search ──────────────────────────────────────────────────────────────

export const DOCS_SEARCH_PRODUCT_MAX = 500;
export const DOCS_SEARCH_PROMPT_MAX = 4000;

export interface DocsSearchSettings {
  rewrite: boolean;
  product: string;
  /** Null uses the default prompt. */
  prompt: string | null;
}

export interface DocsSearchResponse {
  settings: DocsSearchSettings;
  defaultPrompt: string;
  /** Always added after the prompt, so the reply can be read. */
  replyFormat: string;
}

export async function fetchDocsSearchSettings(): Promise<DocsSearchResponse> {
  return api<DocsSearchResponse>("/settings/docs-search");
}

export async function saveDocsSearchSettings(input: DocsSearchSettings): Promise<DocsSearchResponse> {
  return api<DocsSearchResponse>("/settings/docs-search", { method: "PUT", body: JSON.stringify(input) });
}

// ── Replies ──────────────────────────────────────────────────────────────────

export const MAX_SEND_DELAY_SECONDS = 600;

/** How long a reply from the composer waits before it is sent, so it can still be cancelled. 0 sends at once. */
export async function fetchSendDelay(): Promise<number> {
  return (await api<{ sendDelaySeconds: number }>("/settings/replies")).sendDelaySeconds;
}

/** Admin only. Returns the stored value. */
export async function saveSendDelay(sendDelaySeconds: number): Promise<number> {
  return (
    await api<{ sendDelaySeconds: number }>("/settings/replies", { method: "PUT", body: JSON.stringify({ sendDelaySeconds }) })
  ).sendDelaySeconds;
}

/** A delay as the composer and settings name it: "30 s", "2 min", "90 s". */
export function formatDelay(seconds: number): string {
  return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

// ── Auto-tagging config (STUDIO-SEEDED-FLOWS.md #1) ───────────────────────────
// The keyword→tag rules + AI toggle that project into the managed 'autotag' Studio flows.
export interface TagRule {
  id: string;
  tag: string;
  keywords: string[];
  enabled: boolean;
  position: number;
}
export interface TagConfig {
  aiEnabled: boolean;
  rules: TagRule[];
}
export interface TagRuleInput {
  tag: string;
  keywords: string[];
  enabled: boolean;
}
export interface TagConfigInput {
  aiEnabled: boolean;
  rules: TagRuleInput[];
}

export async function fetchTagConfig(): Promise<TagConfig> {
  return api<TagConfig>("/settings/tag-rules");
}

export async function saveTagConfig(input: TagConfigInput): Promise<TagConfig> {
  return api<TagConfig>("/settings/tag-rules", { method: "PUT", body: JSON.stringify(input) });
}

// ── Classification config (0087) — topics + Slack reactions + additive risk ───────
export const SLACK_TRIAGE_ACTIONS = ["close", "reopen", "snooze", "assign_me", "unassign"] as const;
export type SlackTriageAction = (typeof SLACK_TRIAGE_ACTIONS)[number];

export interface TopicRule { id?: string; topic: string; keywords: string[]; enabled: boolean; position?: number }
export interface ReactionEntry { emoji: string; action: SlackTriageAction }
export interface RiskKeywordRule { id?: string; riskTag: string; keywords: string[]; enabled: boolean }

export interface ClassificationConfig {
  topicRules: TopicRule[];
  reactionMap: ReactionEntry[];
  riskKeywords: RiskKeywordRule[];
  /** Built-in risk tags that always fire (read-only reference for the additive UI). */
  builtinRiskTags: string[];
}
export interface ClassificationConfigInput {
  topicRules: { topic: string; keywords: string[]; enabled: boolean }[];
  reactionMap: { emoji: string; action: SlackTriageAction }[];
  riskKeywords: { riskTag: string; keywords: string[]; enabled: boolean }[];
}

export async function fetchClassificationConfig(): Promise<ClassificationConfig> {
  return api<ClassificationConfig>("/settings/classification");
}
export async function saveClassificationConfig(input: ClassificationConfigInput): Promise<ClassificationConfig> {
  return api<ClassificationConfig>("/settings/classification", { method: "PUT", body: JSON.stringify(input) });
}

// ── Discord ops-mirror (forum mirror) ────────────────────────────────────────

export interface MirrorFilter {
  priorities?: string[];
  tags?: string[];
  topics?: string[];
  teamIds?: string[];
  channels?: string[];
}
/** One extra link rendered in the Discord mirror-post header. `url` may carry
 *  {ticket_id}/{email}/{external_id}/{company}/{name} placeholders, filled per ticket. */
export interface QuickLink {
  label: string;
  url: string;
}
export interface DiscordMirrorBinding {
  id: string;
  guild_id: string;
  forum_channel_id: string;
  enabled: boolean;
  responder_role_id: string | null;
  attribution_mode: "team" | "collaborator";
  attribution_name: string | null;
  filter: MirrorFilter;
  quick_links: QuickLink[];
}
export interface DiscordMirrorGuild {
  id: string;
  forums: { id: string; name: string }[];
  roles: { id: string; name: string }[];
}
export interface DiscordMirrorConfig {
  bindings: DiscordMirrorBinding[];
  guilds: DiscordMirrorGuild[];
  botOnline: boolean;
}
export interface DiscordMirrorBindingInput {
  guildId: string;
  forumChannelId: string;
  enabled: boolean;
  responderRoleId?: string | null;
  attributionMode: "team" | "collaborator";
  attributionName?: string | null;
  filter: MirrorFilter;
  quickLinks?: QuickLink[];
}

export async function fetchDiscordMirrorConfig(): Promise<DiscordMirrorConfig> {
  return api<DiscordMirrorConfig>("/settings/discord-mirror");
}
export async function saveDiscordMirrorBindings(bindings: DiscordMirrorBindingInput[]): Promise<{ bindings: DiscordMirrorBinding[] }> {
  return api<{ bindings: DiscordMirrorBinding[] }>("/settings/discord-mirror", { method: "PUT", body: JSON.stringify({ bindings }) });
}

// ── Discord customer channels (VIP, D5) ──────────────────────────────────────

export interface DiscordChannelBinding {
  guild_id: string;
  channel_id: string;
  mode: "staffed" | "community" | "off";
  require_thread: boolean;
  thread_per_message: boolean;
  kind: string;
  autoreply_mode: "off" | "suggest" | "auto" | null;
  company_id: string | null;
  company_name: string | null;
  /** Per-forum close action: the tag NAME to apply as "resolved" (null = auto-detect), plus
   *  whether to archive / lock the post on a Noola-side close. */
  close_tag: string | null;
  close_archive: boolean;
  close_lock: boolean;
}
export interface DiscordChannelsConfig {
  bindings: DiscordChannelBinding[];
  guilds: {
    id: string;
    channels: { id: string; name: string; kind: "text" | "forum" }[];
    roles: { id: string; name: string }[];
    /** Members with these roles are the team — never treated as customers. */
    teamRoleIds: string[];
  }[];
  botOnline: boolean;
}

/** Save a guild's identity classification (team roles). Members holding any of these roles are
 *  internal teammates: their Discord messages never open tickets or count as customer turns. */
export async function saveDiscordTeamRoles(guildId: string, teamRoleIds: string[]): Promise<void> {
  await api("/discord/classification", { method: "POST", body: JSON.stringify({ guildId, teamRoleIds }) });
}

/** Link a Discord server (guild) to this workspace — writes the discord_links row that routes the
 *  server's messages here. The first-run onboarding step: without it the bot is in the server but
 *  its traffic maps to no tenant. Idempotent (re-links on conflict). */
export async function linkDiscordGuild(guildId: string): Promise<void> {
  await api("/discord/link", { method: "POST", body: JSON.stringify({ guildId }) });
}
export interface DiscordChannelBindingInput {
  guildId: string;
  channelId: string;
  /** "forum" = community-forum intake: every post becomes its own ticket. */
  kind?: "text" | "forum";
  mode: "staffed" | "community" | "off";
  requireThread: boolean;
  threadPerMessage: boolean;
  companyId?: string | null;
  /** Per-binding AI override — null inherits the workspace autoreply policy. */
  autoreplyMode?: "off" | "suggest" | "auto" | null;
  /** Per-forum close action (forum bindings): resolved tag NAME (null = auto-detect a
   *  Solved/Resolved/Closed-style tag), archive the post (default on), lock the post (default off). */
  closeTag?: string | null;
  closeArchive?: boolean;
  closeLock?: boolean;
}

export async function fetchDiscordChannelsConfig(): Promise<DiscordChannelsConfig> {
  return api<DiscordChannelsConfig>("/settings/discord-channels");
}
export async function saveDiscordChannelBindings(bindings: DiscordChannelBindingInput[]): Promise<{ bindings: DiscordChannelBinding[] }> {
  return api<{ bindings: DiscordChannelBinding[] }>("/settings/discord-channels", { method: "PUT", body: JSON.stringify({ bindings }) });
}

/** Available forum tag names for the per-forum "On close → tag" picker. [] when the bot is offline. */
export async function fetchDiscordForumTags(guildId: string, channelId: string): Promise<string[]> {
  const p = new URLSearchParams({ guildId, channelId });
  return (await api<{ tags: string[] }>(`/discord/forum-tags?${p.toString()}`)).tags;
}

// ── Channels catalog (Wave 4) ────────────────────────────────────────────────

export interface ChannelStatus {
  id: string;
  label: string;
  direction: "inbound" | "outbound" | "both";
  status: "live" | "stub";
  blurb: string;
  connections: number;
  connected: boolean;
  credentialed: boolean;
}

export async function fetchChannels(): Promise<ChannelStatus[]> {
  return (await api<{ channels: ChannelStatus[] }>("/channels")).channels;
}

// ── Email support/from address (email_routes) ────────────────────────────────
// The tenant's support address — the outbound From for ticket replies (so a reply
// round-trips back). Must be on a domain your ESP authorizes to send.

export async function fetchEmailRoute(): Promise<{ address: string | null }> {
  return api<{ address: string | null }>("/email/route");
}

export async function saveEmailRoute(address: string): Promise<void> {
  await api("/email/link", { method: "POST", body: JSON.stringify({ address }) });
}

// ── Model-B: branded sending domains (Intercom "custom email domain") ─────────
// A tenant verifies their OWN domain so replies send AS support@theirdomain with real DKIM. The
// provider (Resend) issues the DNS records to publish; we display them + poll for verification.
// Governs OUTBOUND identity only — inbound routing stays in the support-address (email_routes).

/** One DNS record to publish (SPF/DKIM/DMARC/MX), as returned by the provider. Public config. */
export interface DnsRecord {
  record?: string;
  type: string;
  name: string;
  value: string;
  ttl?: string;
  priority?: number;
  status?: string;
}

export interface SendingDomain {
  id: string;
  domain: string;
  provider: string;
  provider_id: string | null;
  /** pending | verifying | verified | failed | not_started (local-only, no provider object). */
  status: string;
  records: DnsRecord[];
  last_checked_at: string | null;
  created_at: string;
}

export async function fetchSendingDomains(): Promise<{ domains: SendingDomain[]; providerEnabled: boolean }> {
  return api<{ domains: SendingDomain[]; providerEnabled: boolean }>("/email/domains");
}

export async function addSendingDomain(domain: string): Promise<SendingDomain> {
  return (await api<{ domain: SendingDomain }>("/email/domains", { method: "POST", body: JSON.stringify({ domain }) })).domain;
}

export async function verifySendingDomain(id: string): Promise<SendingDomain> {
  return (await api<{ domain: SendingDomain }>(`/email/domains/${id}/verify`, { method: "POST", body: "{}" })).domain;
}

export async function deleteSendingDomain(id: string): Promise<void> {
  await api(`/email/domains/${id}`, { method: "DELETE" });
}

// ── BYO Resend: per-tenant email provider (0103) ─────────────────────────────
// A workspace brings their OWN Resend account so outbound (Resend SMTP), inbound (a per-tenant
// webhook URL), and the sending-domain wizard all run on THEIR key — deliverability isolation, their
// billing/quota, their key to rotate. Secrets are write-only: the API returns only the hasX flags +
// the inbound webhook URL to paste into Resend. Absent → the shared platform account.

export type EmailProviderName = "resend" | "sendgrid";

export interface EmailProvider {
  provider: EmailProviderName;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  inboundHandle: string;
  inboundWebhookUrl: string;
  active: boolean;
  updatedAt: string | null;
  /** Where customer replies route (on the inbound receiving domain), when it differs from the branded
   *  From/support address; null = replies stay on the support domain. */
  replyAddress: string | null;
}

export async function fetchEmailProvider(): Promise<EmailProvider | null> {
  return (await api<{ provider: EmailProvider | null }>("/email/provider")).provider;
}

/** Partial: omit a field to leave it as-is, pass "" to clear it. */
export async function saveEmailProvider(patch: { provider?: EmailProviderName; apiKey?: string; webhookSecret?: string; active?: boolean; replyAddress?: string }): Promise<EmailProvider> {
  return (await api<{ provider: EmailProvider }>("/email/provider", { method: "PUT", body: JSON.stringify(patch) })).provider;
}

// ── Email sending identity (teammate sending) ────────────────────────────────

export type EmailSenderMode = "shared" | "teammate";

export interface EmailSenderSettings {
  mode: EmailSenderMode;
  hasVerifiedDomain: boolean;
  workspace: string;
}

export async function fetchSenderMode(): Promise<EmailSenderSettings> {
  return api<EmailSenderSettings>("/email/sender-mode");
}

export async function saveSenderMode(mode: EmailSenderMode): Promise<EmailSenderSettings> {
  return api<EmailSenderSettings>("/email/sender-mode", { method: "PUT", body: JSON.stringify({ mode }) });
}

export async function rotateEmailProviderHandle(): Promise<EmailProvider> {
  return (await api<{ provider: EmailProvider }>("/email/provider/rotate-handle", { method: "POST", body: "{}" })).provider;
}

export async function deleteEmailProvider(): Promise<void> {
  await api("/email/provider", { method: "DELETE" });
}

// ── Self-serve channel connections (0092) ────────────────────────────────────

export interface ChannelConnection {
  id: string;
  channel: string;
  label: string;
  config: Record<string, unknown>;
  active: boolean;
  hasSecret: boolean;
  createdAt: string;
}

export async function fetchChannelConnections(): Promise<ChannelConnection[]> {
  return (await api<{ connections: ChannelConnection[] }>("/channel-connections")).connections;
}

export async function saveTelegramConnection(botToken: string, label?: string): Promise<ChannelConnection> {
  return (await api<{ connection: ChannelConnection }>("/channel-connections", {
    method: "POST",
    body: JSON.stringify({ channel: "telegram", botToken, ...(label ? { label } : {}) }),
  })).connection;
}

export async function saveWhatsAppConnection(input: { token: string; phoneId: string; verifyToken?: string; label?: string }): Promise<ChannelConnection> {
  return (await api<{ connection: ChannelConnection }>("/channel-connections", {
    method: "POST",
    body: JSON.stringify({ channel: "whatsapp", ...input }),
  })).connection;
}

export async function deleteChannelConnection(id: string): Promise<void> {
  await api(`/channel-connections/${id}`, { method: "DELETE" });
}

// ── Slack workspace connections (inbound events → tenant) ────────────────────

export interface SlackConnection {
  id: string;
  team_id: string;
  bot_token: string; // masked by the api
  active: boolean;
  answer_bot?: boolean;
}

export async function fetchSlackConnections(): Promise<SlackConnection[]> {
  return (await api<{ connections: SlackConnection[] }>("/slack/connections")).connections;
}

export async function saveSlackConnection(input: { team_id: string; bot_token: string; answer_bot?: boolean }): Promise<SlackConnection> {
  return (await api<{ connection: SlackConnection }>("/slack/connections", {
    method: "POST",
    body: JSON.stringify(input),
  })).connection;
}

export async function deleteSlackConnection(id: string): Promise<void> {
  await api(`/slack/connections/${id}`, { method: "DELETE" });
}

// ── Workspace governance policies (0092) ─────────────────────────────────────

export interface TenantPolicies {
  retentionDays: number | null;
  ipAllowlist: string[];
  require2fa: boolean;
  /** Days an AI draft trace is kept, 1-365. */
  traceRetentionDays: number;
}

export async function fetchPolicies(): Promise<TenantPolicies> {
  return api<TenantPolicies>("/settings/policies");
}

/** A null trace retention goes back to the default. */
export type TenantPoliciesPatch = Partial<Omit<TenantPolicies, "traceRetentionDays">> & { traceRetentionDays?: number | null };

export async function savePolicies(patch: TenantPoliciesPatch): Promise<TenantPolicies> {
  return api<TenantPolicies>("/settings/policies", { method: "PUT", body: JSON.stringify(patch) });
}

// ── Blocked senders (spam/block) ─────────────────────────────────────────────
// The senders dropped before a ticket is ever created. "Mark as spam" adds entries here
// automatically; admins can also manage the list by hand. A block is scoped to a single address, a pattern
// or a whole domain, per channel. Admin-only writes (a non-admin gets 403).

/** `pattern` is an address with `*` wildcards, e.g. shop*@gmail.com. */
export type BlockScope = "address" | "domain" | "pattern";

export interface BlockedSender {
  id: string;
  /** On `widget` the handle is the banned visitor's user id, or their e-mail when they have none. */
  channelType: string;
  scope: BlockScope;
  handle: string;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
}

export async function fetchBlocklist(): Promise<BlockedSender[]> {
  return (await api<{ blocked: BlockedSender[] }>("/blocklist")).blocked;
}

export async function addBlockedSender(input: {
  handle: string;
  scope?: BlockScope;
  channelType?: string;
  reason?: string | null;
}): Promise<BlockedSender> {
  return api<BlockedSender>("/blocklist", { method: "POST", body: JSON.stringify(input) });
}

export async function removeBlockedSender(id: string): Promise<void> {
  await api(`/blocklist/${id}`, { method: "DELETE" });
}

// ── Spam detection ───────────────────────────────────────────────────────────

export const SPAM_RULES_MAX = 4000;
export const SPAM_PROMPT_MAX = 8000;
export const SPAM_BLOCK_AFTER_MAX = 100;

export interface SpamSettings {
  aiEnabled: boolean;
  rules: string;
  /** Null uses the default prompt. */
  prompt: string | null;
  /** Spam conversations from one sender before they are blocked. 0 never blocks. */
  blockAfter: number;
}

export interface SpamSettingsResponse {
  settings: SpamSettings;
  defaultPrompt: string;
  /** Always added after the prompt and the extra rules, so the answer can be read. */
  replyFormat: string;
}

export async function fetchSpamSettings(): Promise<SpamSettingsResponse> {
  return api<SpamSettingsResponse>("/settings/spam");
}

/** Admin only. An omitted field keeps its saved value, and a null or empty prompt goes back to the default. */
export async function saveSpamSettings(input: Partial<SpamSettings>): Promise<SpamSettingsResponse> {
  return api<SpamSettingsResponse>("/settings/spam", { method: "PUT", body: JSON.stringify(input) });
}

// ── Knowledge gaps ───────────────────────────────────────────────────────────

export interface GapSettings {
  /** The General model reviews each closed conversation for questions that the docs or the help articles miss. */
  enabled: boolean;
}

export interface GapSettingsResponse {
  settings: GapSettings;
}

export async function fetchGapSettings(): Promise<GapSettingsResponse> {
  return api<GapSettingsResponse>("/settings/gaps");
}

/** Admin only. */
export async function saveGapSettings(input: GapSettings): Promise<GapSettingsResponse> {
  return api<GapSettingsResponse>("/settings/gaps", { method: "PUT", body: JSON.stringify(input) });
}
