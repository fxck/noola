// Client account facts from the account sync: the payment status, the JSON that contacts carry per company, and the filter fields
// that the contacts directory, broadcasts and the companies list share.

const PAYMENT_STATUSES = ["never_paid", "paying", "lapsed"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface CompanyBilling {
  first_top_up_at: string | null;
  last_top_up_at: string | null;
  top_up_count: number;
  /** Paid top-ups in total, without promo credit. */
  total_top_up: number;
  /** When the client last used paid credit. */
  last_spend_at: string | null;
  auto_top_up: boolean | null;
  credit: number | null;
  promo_credit: number | null;
}

export type AccountStatus = "customer" | "banned" | "former" | "other";

/** What a contact carries about each synced company it belongs to. */
export interface CompanyAccount {
  status: Exclude<AccountStatus, "other">;
  registered_at: string | null;
  marketing_source: string | null;
  avg_monthly_spend: number | null;
  currency: string | null;
  payment_status: PaymentStatus | null;
  billing: CompanyBilling | null;
  project_count: number;
  service_count: number;
}

/** SQL for a company's account_status over a `companies` row aliased `alias`. A ban outlasts the removal of the client. */
export function companyAccountStatusSql(alias: string): string {
  return `CASE WHEN ${alias}.banned_at IS NOT NULL THEN 'banned'
               WHEN ${alias}.sync_removed_at IS NOT NULL THEN 'former'
               WHEN ${alias}.synced_at IS NULL THEN 'other' ELSE 'customer' END`;
}

/** Null while the system of record hasn't sent any billing. */
export function paymentStatusSql(alias: string): string {
  return `CASE WHEN ${alias}.top_up_count IS NULL THEN NULL
               WHEN ${alias}.top_up_count = 0 THEN 'never_paid'
               WHEN GREATEST(${alias}.last_top_up_at, ${alias}.last_spend_at) > now() - interval '3 months' THEN 'paying'
               ELSE 'lapsed' END`;
}

export function billingJsonSql(alias: string): string {
  return `CASE WHEN ${alias}.top_up_count IS NOT NULL THEN json_build_object(
            'first_top_up_at', ${alias}.first_top_up_at, 'last_top_up_at', ${alias}.last_top_up_at,
            'top_up_count', ${alias}.top_up_count, 'total_top_up', ${alias}.total_top_up, 'last_spend_at', ${alias}.last_spend_at,
            'auto_top_up', ${alias}.auto_top_up, 'credit', ${alias}.credit, 'promo_credit', ${alias}.promo_credit) END`;
}

const projectCountSql = (alias: string) =>
  `(SELECT count(*)::int FROM company_projects acc_pc WHERE acc_pc.tenant_id = ${alias}.tenant_id AND acc_pc.company_id = ${alias}.id)`;

/** A CompanyAccount, or null for a company that the account sync doesn't know. */
export function companyAccountJsonSql(alias: string): string {
  return `CASE WHEN ${companyAccountStatusSql(alias)} <> 'other' THEN json_build_object(
            'status', ${companyAccountStatusSql(alias)},
            'registered_at', ${alias}.registered_at, 'marketing_source', ${alias}.marketing_source,
            'avg_monthly_spend', ${alias}.avg_monthly_spend, 'currency', ${alias}.currency,
            'payment_status', ${paymentStatusSql(alias)}, 'billing', ${billingJsonSql(alias)},
            'project_count', ${projectCountSql(alias)},
            'service_count', (SELECT count(*)::int FROM company_projects acc_pc
                                JOIN project_services acc_ps ON acc_ps.tenant_id = acc_pc.tenant_id AND acc_ps.project_id = acc_pc.id
                               WHERE acc_pc.tenant_id = ${alias}.tenant_id AND acc_pc.company_id = ${alias}.id)) END`;
}

type AccountField = { kind: "status" | "date" | "number" | "boolean" | "text"; sql: (alias: string) => string };
const column = (name: string) => (alias: string) => `${alias}.${name}`;

const ACCOUNT_FIELDS: Record<string, AccountField> = {
  "company.payment_status": { kind: "status", sql: paymentStatusSql },
  "company.first_top_up_at": { kind: "date", sql: column("first_top_up_at") },
  "company.last_top_up_at": { kind: "date", sql: column("last_top_up_at") },
  "company.registered_at": { kind: "date", sql: column("registered_at") },
  "company.avg_monthly_spend": { kind: "number", sql: column("avg_monthly_spend") },
  "company.project_count": { kind: "number", sql: projectCountSql },
  "company.top_up_count": { kind: "number", sql: column("top_up_count") },
  "company.total_top_up": { kind: "number", sql: column("total_top_up") },
  "company.credit": { kind: "number", sql: column("credit") },
  "company.promo_credit": { kind: "number", sql: column("promo_credit") },
  "company.auto_top_up": { kind: "boolean", sql: column("auto_top_up") },
  "company.marketing_source": { kind: "text", sql: column("marketing_source") },
};

export const isAccountField = (field: string): boolean => Object.hasOwn(ACCOUNT_FIELDS, field);

const NUMERIC_OP: Record<string, string> = { lt: "<", gt: ">", is: "=", is_not: "<>" };

export interface AccountPredicate {
  sql: string;
  /** The condition holds when the contact has a client and none of its clients match `sql`. */
  negate: boolean;
}

// A malformed value matches nobody. Skipping the condition would widen an e-mail audience.
const NO_MATCH: AccountPredicate = { sql: "false", negate: false };

/** One condition on a companies row aliased `alias`, or null when the value is missing or the op doesn't fit the field. */
export function accountPredicate(
  field: string, op: string, value: string | undefined, alias: string, params: unknown[],
): AccountPredicate | null {
  const def = ACCOUNT_FIELDS[field];
  if (!def) return null;
  const col = `(${def.sql(alias)})`;
  const v = (value ?? "").trim();
  const bind = (x: unknown): string => {
    params.push(x);
    return `$${params.length}`;
  };

  switch (def.kind) {
    case "status": {
      if (!v) return null;
      const status = PAYMENT_STATUSES.find((s) => s === v.toLowerCase());
      if (!status) return NO_MATCH;
      if (op === "is") return { sql: `${col} = ${bind(status)}`, negate: false };
      // An unknown status fails "is not" too, so "is not paying" never reaches a client that may be paying.
      if (op === "is_not") return { sql: `(${col} IS NULL OR ${col} = ${bind(status)})`, negate: true };
      return null;
    }
    case "date":
      if ((op !== "before" && op !== "after") || !v) return null;
      if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(Date.parse(v))) return NO_MATCH;
      return { sql: `${col} ${op === "before" ? "<" : ">"} ${bind(new Date(v).toISOString())}::timestamptz`, negate: false };
    case "number":
      if (!NUMERIC_OP[op] || !v) return null;
      if (!Number.isFinite(Number(v))) return NO_MATCH;
      return { sql: `${col} ${NUMERIC_OP[op]} ${bind(Number(v))}::numeric`, negate: false };
    case "boolean":
      if (op === "exists") return { sql: `${col} IS TRUE`, negate: false };
      if (op === "not_exists") return { sql: `${col} IS FALSE`, negate: false };
      return null;
    case "text": {
      if (op === "exists") return { sql: `${col} IS NOT NULL`, negate: false };
      if (op === "not_exists") return { sql: `${col} IS NULL`, negate: false };
      if (!v) return null;
      if (op === "is" || op === "is_not") return { sql: `COALESCE(lower(${col}) = lower(${bind(v)}), false)`, negate: op === "is_not" };
      if (op === "contains" || op === "not_contains") {
        const pattern = `%${v.replace(/[\\%_]/g, "\\$&")}%`;
        return { sql: `COALESCE(${col} ILIKE ${bind(pattern)}, false)`, negate: op === "not_contains" };
      }
      return null;
    }
  }
}
