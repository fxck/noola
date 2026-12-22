import { api } from "@/lib/api";

// Companies (account records) client. A company rolls up its contacts + email-channel tickets into a
// health signal, computed server-side.

export type HealthBand = "healthy" | "at_risk" | "critical";

export interface AccountHealth {
  score: number;
  band: HealthBand;
  openTickets: number;
  negativeOpen: number;
  totalTickets: number;
  avgCsat: number | null;
  lastActivity: string | null;
}

/** `lapsed` = the client has topped up before, but hasn't topped up or used paid credit in the last 3 months. */
export type PaymentStatus = "never_paid" | "paying" | "lapsed";

export const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  never_paid: "Never paid",
  paying: "Paying",
  lapsed: "Lapsed",
};

/** Balances can be negative. */
export interface AccountBilling {
  first_top_up_at: string | null;
  last_top_up_at: string | null;
  top_up_count: number;
  /** Without promo credit. */
  total_top_up: number | null;
  last_spend_at: string | null;
  auto_top_up: boolean | null;
  credit: number | null;
  promo_credit: number | null;
}

/** What a contact carries about each synced company it belongs to. */
export interface CompanyAccount {
  status: "customer" | "banned" | "former";
  registered_at: string | null;
  marketing_source: string | null;
  avg_monthly_spend: number | null;
  currency: string | null;
  /** Null when unknown, same as `billing`. */
  payment_status: PaymentStatus | null;
  billing: AccountBilling | null;
  project_count: number;
  service_count: number;
}

export interface Company {
  id: string;
  name: string;
  /** Your own identifier for this account (Intercom company `company_id`), or null. The dedup key for
   *  identify (external_id first, then name). */
  external_id: string | null;
  domain: string;
  plan: string;
  attributes: Record<string, unknown>;
  /** Average monthly spend from the account sync; null when unknown. */
  avg_monthly_spend: number | null;
  currency: string | null;
  /** customer = synced from your system and live; banned = banned there; former = removed there; other = never synced. */
  account_status: "customer" | "banned" | "former" | "other";
  synced_at: string | null;
  sync_removed_at: string | null;
  /** Signup in your system. `created_at` is when Noola first saw the company. */
  registered_at: string | null;
  marketing_source: string | null;
  /** Null when unknown, same as `billing`. */
  payment_status: PaymentStatus | null;
  billing: AccountBilling | null;
  contactCount: number;
  health: AccountHealth;
  created_at: string;
  updated_at: string;
}

export interface CompanyDetail extends Company {
  /** Every member (many-to-many), not only people whose primary company this is. */
  contacts: { id: string; name: string; email: string | null; role: string; is_primary: boolean; source: string }[];
  projects: CompanyProject[];
}

export interface CompanyProject {
  id: string;
  external_id: string;
  name: string;
  status: string;
  avg_monthly_spend: number | null;
  services: { hostname: string; raw_type: string; technology: string; version: string; os: string; mode: string }[];
}

/** Format a spend amount in the account's currency; a plain number when the currency is unknown
 *  (e.g. a sum across accounts). Below 10 it shows cents, because most spending clients spend less than 1 a month. */
export function formatSpend(amount: number | null, currency: string | null): string {
  if (amount == null) return "—";
  if (Math.abs(amount) < 10) return formatMoney(amount, currency);
  if (!currency) return amount.toLocaleString(undefined, { maximumFractionDigits: 0 });
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return amount.toLocaleString();
  }
}

/** Format a balance or a payment to the cent. A whole amount has no decimals. */
export function formatMoney(amount: number | null, currency: string | null): string {
  if (amount == null) return "—";
  // -0 + 0 is 0. Without it, a tiny negative amount shows as "-$0".
  const rounded = Math.round(amount * 100) / 100 + 0;
  const digits = Number.isInteger(rounded) ? 0 : 2;
  const precision = { minimumFractionDigits: digits, maximumFractionDigits: digits };
  if (!currency) return rounded.toLocaleString(undefined, precision);
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, ...precision }).format(rounded);
  } catch {
    return rounded.toLocaleString(undefined, precision);
  }
}

/** A member's role in a Zerops client, as the sync sends it. */
export const CLIENT_ROLE_LABEL: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  basic_user: "Basic user",
  read_only: "Read only",
  no_access: "No access",
};

/** What a member may do in a Zerops client, as the sync sends it. */
export const CLIENT_ACCESS_LABEL: Record<string, string> = {
  edit_finances: "Edit finances",
  view_finances: "View finances",
  create_projects: "Create projects",
};

export const COMPANY_ACCOUNT_STATUS_LABEL: Record<Company["account_status"], string> = {
  customer: "Client",
  banned: "Banned client",
  former: "Former client",
  other: "Not synced",
};

export interface CompanyInput {
  name?: string;
  /** External id (Intercom company_id). "" clears it; omitted leaves it unchanged. */
  external_id?: string;
  domain?: string;
  plan?: string;
  attributes?: Record<string, unknown>;
}

export interface CompanyFilter {
  field: string;
  op: string;
  value?: string;
}

export interface CompanyQuery {
  q?: string;
  band?: HealthBand;
  /** Filter-builder conditions (AND-combined); attribute fields use the `attr:<key>` prefix. */
  filters?: CompanyFilter[];
  /** OR-ed groups (conditions AND within a group, groups OR across). */
  filterGroups?: CompanyFilter[][];
  limit?: number;
  offset?: number;
  sort?: string;
  dir?: "asc" | "desc";
}

/** Resolve company names → ids (get-or-create), preserving order — the contact editor's
 *  "add a company that doesn't exist yet" primitive. De-duped by id server-side. */
export async function ensureCompanies(names: string[]): Promise<{ id: string; name: string }[]> {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (!clean.length) return [];
  const res = await api<{ companies: { id: string; name: string }[] }>("/companies/ensure", {
    method: "POST",
    body: JSON.stringify({ names: clean }),
  });
  return res.companies;
}

/** One page of companies + the total match count (server-side pagination/sort/filter). */
export async function fetchCompanies(opts: CompanyQuery = {}): Promise<{ companies: Company[]; total: number }> {
  const p = new URLSearchParams();
  if (opts.q) p.set("q", opts.q);
  if (opts.band) p.set("band", opts.band);
  const packFilter = (f: CompanyFilter) => ({ field: f.field, op: f.op, ...(f.value !== undefined ? { value: f.value } : {}) });
  if (opts.filters && opts.filters.length) p.set("filters", JSON.stringify(opts.filters.map(packFilter)));
  const groups = (opts.filterGroups ?? []).filter((g) => g.length > 0);
  if (groups.length) p.set("filterGroups", JSON.stringify(groups.map((g) => g.map(packFilter))));
  if (opts.limit != null) p.set("limit", String(opts.limit));
  if (opts.offset != null) p.set("offset", String(opts.offset));
  if (opts.sort) p.set("sort", opts.sort);
  if (opts.dir) p.set("dir", opts.dir);
  const qs = p.toString() ? `?${p}` : "";
  return api<{ companies: Company[]; total: number }>(`/companies${qs}`);
}
export async function fetchCompany(id: string): Promise<CompanyDetail> {
  return (await api<{ company: CompanyDetail }>(`/companies/${id}`)).company;
}
export async function createCompany(input: CompanyInput): Promise<Company> {
  return (await api<{ company: Company }>("/companies", { method: "POST", body: JSON.stringify(input) })).company;
}
export async function updateCompany(id: string, patch: CompanyInput): Promise<Company> {
  return (await api<{ company: Company }>(`/companies/${id}`, { method: "PATCH", body: JSON.stringify(patch) })).company;
}
export async function deleteCompany(id: string): Promise<void> {
  await api(`/companies/${id}`, { method: "DELETE" });
}

/** CSV import (Intercom migration): the api maps name/domain/plan + free-form attribute columns
 *  onto the idempotent upsert, keyed on lower(name). Returns per-outcome counts. */
export async function importCompaniesCsv(
  csv: string,
): Promise<{ created: number; updated: number; skipped: number }> {
  return api<{ created: number; updated: number; skipped: number }>("/companies/import", {
    method: "POST",
    body: JSON.stringify({ csv }),
  });
}

export const HEALTH_META: Record<HealthBand, { label: string; badge: "default" | "warning" | "muted"; dot: string }> = {
  healthy: { label: "Healthy", badge: "default", dot: "var(--success)" },
  at_risk: { label: "At risk", badge: "warning", dot: "var(--warning)" },
  critical: { label: "Critical", badge: "warning", dot: "var(--destructive)" },
};
