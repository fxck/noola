import { PAYMENT_STATUS_LABEL, formatSpend, type PaymentStatus } from "@/lib/companies";
import { syncedClients, type Contact, type ContactClient } from "@/lib/contacts";

// Contact intelligence — turn the raw attribute firehose (the ~60-field Intercom + Zerops export)
// into the few things a support/CS person needs in two seconds: who, are they valuable, are they
// happy, what do they need. This is the page DOING the synthesis instead of dumping an alphabetical
// list. Every lookup is case-insensitive and tolerant of missing/garbage values — real imported data
// is partial and inconsistent. Field names track the real export (services_count, "Monthly Spend",
// "Web sessions", "Signed up (CEST)", "Conversation Rating", is_team, …).
//
// Spend, projects, services and the payment status come from the contact's synced client.
// Imported attributes don't change after the import, so they are used only for a contact without a synced client.

function lc(attrs: Record<string, string> | undefined): Map<string, string> {
  const m = new Map<string, string>();
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null) m.set(k.toLowerCase(), String(v));
  return m;
}
function pick(m: Map<string, string>, ...keys: string[]): string {
  for (const k of keys) {
    const v = m.get(k.toLowerCase());
    if (v != null && v.trim()) return v.trim();
  }
  return "";
}
/** Parse the first number out of a value like "$1,200", "41", "0.0" — null when there's none. */
function pickNum(m: Map<string, string>, ...keys: string[]): number | null {
  const raw = pick(m, ...keys);
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9.\-]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}
function pickDate(m: Map<string, string>, ...keys: string[]): Date | null {
  const raw = pick(m, ...keys);
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}
function pickBool(m: Map<string, string>, ...keys: string[]): boolean {
  return /^(true|yes|1)$/i.test(pick(m, ...keys));
}

const DAY = 86_400_000;
/** "3y", "7mo", "12d", "today" — a compact span from now. */
function since(d: Date | null): string {
  if (!d) return "";
  const days = Math.max(0, Math.floor((Date.now() - d.getTime()) / DAY));
  if (days >= 365) return `${Math.floor(days / 365)}y`;
  if (days >= 60) return `${Math.floor(days / 30)}mo`;
  if (days >= 1) return `${days}d`;
  return "today";
}
/** The same span in words, for a sentence. */
function sinceWords(d: Date): string {
  const days = Math.max(0, Math.floor((Date.now() - d.getTime()) / DAY));
  if (days >= 365) return plural(Math.floor(days / 365), "year");
  if (days >= 60) return plural(Math.floor(days / 30), "month");
  return plural(days, "day");
}
function plural(n: number, noun: string): string {
  return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
}
/** "a", "a and b", "a, b and c". */
function sentenceList(parts: string[]): string {
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join("");
}
function money(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return `$${n.toLocaleString()}`;
}

export type Tone = "default" | "opportunity" | "risk" | "success" | "info";

export interface StatTile {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  tone?: Tone;
}
export interface Verdict {
  text: string;
  tone: Tone;
}
export interface ContactIntel {
  verdict: Verdict | null;
  tiles: StatTile[];
  localTime: string | null; // from the self-reported timezone — the one honest "where/when"
  timezone: string;
  /** Lowercased attribute keys the hero already SURFACED (fed a rendered tile / the plan pin). The
   *  rail suppresses these so "Monthly Spend: $0" isn't printed twice — once as a tile, once in the
   *  flat dump. Only keys behind a *rendered* tile are added, so a value is never silently dropped.
   *  The exception is an imported value that the synced client replaces, because the import is out of date. */
  consumed: Set<string>;
}

/** The single most useful "where/when" fact — their local clock, from the browser-reported timezone. */
export function localTimeFor(timezone: string): string | null {
  if (!timezone) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timezone,
    }).format(new Date());
  } catch {
    return null; // an imported/garbage tz string — don't fake it
  }
}

const SPEND_KEYS = ["Monthly Spend", "monthly_spend", "MRR"];
const SERVICE_KEYS = ["services_count", "services_num", "currentServiceCount", "totalStackCount"];
const PROJECT_KEYS = ["projects_count", "projects_num", "currentProjectCount"];

const PAYMENT_TONE: Record<PaymentStatus, Tone> = { paying: "success", lapsed: "risk", never_paid: "default" };

/** The client that matters most to the contact: the highest spend, then a paying one, then the primary one. */
function mainClient(clients: ContactClient[]): ContactClient | null {
  const spend = (co: ContactClient) => co.account.avg_monthly_spend ?? 0;
  const paying = (co: ContactClient) => Number(co.account.payment_status === "paying");
  return [...clients].sort((a, b) => spend(b) - spend(a) || paying(b) - paying(a) || Number(b.is_primary) - Number(a.is_primary))[0] ?? null;
}

export function contactIntel(c: Contact): ContactIntel {
  const m = lc(c.attributes);
  const clients = syncedClients(c);
  const client = mainClient(clients);
  const account = client?.account ?? null;
  const clientName = client && clients.length > 1 ? client.name : null;

  const payment = account?.payment_status ?? null;
  const spend = account ? account.avg_monthly_spend : pickNum(m, ...SPEND_KEYS);
  const plan = pick(m, "Plan Name", "Plan", "plan");
  const services = account ? account.service_count : pickNum(m, ...SERVICE_KEYS);
  const projects = account ? account.project_count : pickNum(m, ...PROJECT_KEYS);
  const sessions = pickNum(m, "Web sessions", "web_sessions");
  const rating = pick(m, "Conversation Rating");
  const isTeam = pickBool(m, "is_team");
  const importedSignup = pickDate(m, "Signed up (CEST)", "Signed up", "First Seen (CEST)", "First Seen");
  const signedUp = c.registered_at ? new Date(c.registered_at) : importedSignup ?? new Date(c.created_at);
  const lastSeen = c.last_seen_at ? new Date(c.last_seen_at) : pickDate(m, "Last seen (CEST)", "Last seen");
  const timezone = pick(m, "Timezone");

  const activeNow = !!c.online || (!!lastSeen && Date.now() - lastSeen.getTime() < 15 * 60_000);
  const staleDays = lastSeen ? Math.floor((Date.now() - lastSeen.getTime()) / DAY) : null;
  const heavyUse = (services ?? 0) >= 8 || (projects ?? 0) >= 3 || (sessions ?? 0) >= 40 || isTeam;

  // ── the verdict: the page says the story out loud ──────────────────────────
  let verdict: Verdict | null = null;
  const subject = clientName ?? (client ? "This client" : "This contact");
  const usage =
    services != null && services >= 8 ? `has ${plural(services, "service")}`
    : projects != null && projects >= 3 ? `has ${plural(projects, "project")}`
    : (sessions ?? 0) >= 40 ? "is very active"
    : "has a team";
  const spends = spend != null && spend > 0;
  const spendText = spend == null ? "" : !account ? money(spend) : formatSpend(spend, account.currency);
  const pays = payment === "paying" || (payment === null && spends);
  const activeSuffix = activeNow ? " They're active right now." : "";
  if (c.account_status === "banned") {
    verdict = { text: "This user is banned.", tone: "risk" };
  } else if (payment === "lapsed") {
    const lastTopUp = account?.billing?.last_top_up_at;
    verdict = {
      text: `${subject} has stopped paying.${lastTopUp ? ` The last top-up was ${sinceWords(new Date(lastTopUp))} ago.` : ""}${activeSuffix}`,
      tone: "risk",
    };
  } else if (heavyUse && !pays && (payment === "never_paid" || spend === 0)) {
    const gap = payment === "never_paid" ? "has never paid" : "has no monthly spend";
    verdict = { text: `${subject} ${usage} but ${gap}. This is a sales opportunity.${activeSuffix}`, tone: "opportunity" };
  } else if (!account && spends && lastSeen && staleDays != null && staleDays >= 30) {
    // A synced client keeps paying while one of its people is quiet, so there only "lapsed" is a warning.
    verdict = { text: `This contact spends about ${spendText} a month, but hasn't been active for ${sinceWords(lastSeen)}. They may be leaving.`, tone: "risk" };
  } else if (/negativ|bad|1|2\b/i.test(rating) && rating) {
    verdict = { text: "They rated a recent conversation poorly, so handle this one with care.", tone: "risk" };
  } else if (heavyUse && pays) {
    const facts = [payment === "paying" ? "is paying" : null, usage, spends ? `spends about ${spendText} a month` : null].filter((f) => f !== null);
    verdict = { text: `${subject} ${sentenceList(facts)}.${activeSuffix}`, tone: "success" };
  } else if (activeNow) {
    verdict = { text: `Active right now.`, tone: "info" };
  }

  // A key the hero surfaces is marked consumed so the rail won't repeat it in the flat dump. Every
  // alias of a rendered field is added — only one exists in real data, and they mean the same thing.
  const consumed = new Set<string>();
  const consume = (...keys: string[]) => keys.forEach((k) => consumed.add(k.toLowerCase()));

  // ── stat tiles: only the ones with real data, tone-coded ───────────────────
  const tiles: StatTile[] = [];
  const withClient = (sub?: string) => [sub, clientName].filter(Boolean).join(" · ") || undefined;
  if (account) consume(...SPEND_KEYS, ...SERVICE_KEYS, ...PROJECT_KEYS);
  if (spend != null) {
    tiles.push({
      label: "Monthly spend",
      value: spendText,
      sub: account ? withClient(payment ? PAYMENT_STATUS_LABEL[payment] : undefined) : plan || undefined,
      tone: heavyUse && !pays && payment !== "lapsed" ? "opportunity" : payment ? PAYMENT_TONE[payment] : spends ? "success" : "default",
    });
    consume(...SPEND_KEYS);
    if (plan && !account) consume("Plan Name", "Plan", "plan");
  } else if (payment) {
    tiles.push({ label: "Payment", value: PAYMENT_STATUS_LABEL[payment], sub: withClient(), tone: PAYMENT_TONE[payment] });
  } else if (plan) {
    tiles.push({ label: "Plan", value: plan, tone: "default" });
    consume("Plan Name", "Plan", "plan");
  }
  if (services != null || projects != null) {
    tiles.push({
      label: "Footprint",
      value: services != null ? String(services) : String(projects),
      unit: services != null ? (services === 1 ? "service" : "services") : projects === 1 ? "project" : "projects",
      sub: withClient(services != null && projects != null ? plural(projects, "project") : isTeam ? "team account" : undefined),
      tone: heavyUse ? "info" : "default",
    });
    consume(...SERVICE_KEYS, ...PROJECT_KEYS);
    if (isTeam) consume("is_team");
  }
  if (sessions != null) {
    tiles.push({ label: "Web sessions", value: sessions.toLocaleString(), tone: sessions >= 40 ? "info" : "default" });
    consume("Web sessions", "web_sessions");
  }
  tiles.push({ label: "Customer for", value: since(signedUp) || "—", sub: "since signup", tone: "default" });
  consume("Signed up (CEST)", "Signed up", "First Seen (CEST)", "First Seen");
  if (lastSeen) {
    tiles.push({
      label: "Last seen",
      value: activeNow ? "now" : since(lastSeen),
      tone: activeNow ? "success" : staleDays != null && staleDays >= 30 ? "risk" : "default",
    });
    consume("Last seen (CEST)", "Last seen");
  }

  return { verdict, tiles: tiles.slice(0, 5), localTime: localTimeFor(timezone), timezone, consumed };
}
