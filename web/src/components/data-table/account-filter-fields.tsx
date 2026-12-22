import { useEffect, useMemo, useState } from "react";
import {
  AppWindow,
  BadgeCheck,
  Briefcase,
  CalendarDays,
  Coins,
  Cpu,
  CreditCard,
  FolderKanban,
  Gift,
  KeyRound,
  MailCheck,
  Megaphone,
  Receipt,
  RefreshCw,
  Tag,
  TriangleAlert,
  Wallet,
} from "lucide-react";
import type { BuilderFieldDef } from "@/components/data-table/filter-builder";
import type { FilterOp } from "@/components/data-table/types";
import { CLIENT_ACCESS_LABEL, CLIENT_ROLE_LABEL, COMPANY_ACCOUNT_STATUS_LABEL, PAYMENT_STATUS_LABEL } from "@/lib/companies";
import { ACCOUNT_STATUS_LABEL, fetchContactTags } from "@/lib/contacts";
import { fetchTechnologyUsage, compareVersionsDesc, type TechnologyVersionUsage } from "@/lib/technologies";

// Filter-builder fields over synced client accounts (account sync, 0121), shared by the contacts
// directory and the broadcast composer so a segment means the same thing in both. Technology
// fields are built from what's actually in use (GET /technologies): `tech:<key>` with version
// ops, suggesting the versions in use. A `Role is …` or `Access includes …` condition in the same row scopes the account
// conditions to that membership (server-side), e.g. "Role is owner AND PostgreSQL version < 16".

const TECH_OPS: FilterOp[] = ["exists", "not_exists", "lt", "gt", "is", "is_not"];
const TECH_OP_LABEL: Partial<Record<FilterOp, string>> = {
  exists: "is used",
  not_exists: "is not used",
  lt: "version below",
  gt: "version above",
  is: "version is",
  is_not: "version is not",
};

const optionsFrom = (labels: Record<string, string>) => Object.entries(labels).map(([value, label]) => ({ value, label }));

const choice = (labels: Record<string, string>) =>
  ({ type: "text", ops: ["is", "is_not"], options: optionsFrom(labels), optionsOnly: true }) satisfies Partial<BuilderFieldDef>;
const NUMBER = { type: "text", ops: ["gt", "lt", "is", "is_not"], numeric: true } satisfies Partial<BuilderFieldDef>;
const DATE = { type: "date", ops: ["after", "before"], icon: CalendarDays } satisfies Partial<BuilderFieldDef>;

/** Fields of a synced client. The Companies page filters by them too, on the company itself. */
export const CLIENT_FILTER_FIELDS: BuilderFieldDef[] = [
  { key: "company.payment_status", label: "Client payment", ...choice(PAYMENT_STATUS_LABEL), icon: CreditCard },
  { key: "company.avg_monthly_spend", label: "Client spend / month", ...NUMBER, icon: Wallet },
  { key: "company.last_top_up_at", label: "Client's last top-up", ...DATE },
  { key: "company.first_top_up_at", label: "Client's first top-up", ...DATE },
  { key: "company.top_up_count", label: "Client top-ups", ...NUMBER, icon: Receipt },
  { key: "company.total_top_up", label: "Total paid by client", ...NUMBER, icon: Receipt },
  { key: "company.credit", label: "Client credit", ...NUMBER, icon: Coins },
  { key: "company.promo_credit", label: "Client promo credit", ...NUMBER, icon: Gift },
  {
    key: "company.auto_top_up",
    label: "Client auto top-up",
    type: "text",
    ops: ["exists", "not_exists"],
    opLabels: { exists: "is on", not_exists: "is off" },
    icon: RefreshCw,
  },
  { key: "company.registered_at", label: "Client registered", ...DATE },
  {
    key: "company.marketing_source",
    label: "Client source",
    type: "text",
    ops: ["is", "is_not", "contains", "not_contains", "exists", "not_exists"],
    icon: Megaphone,
  },
  { key: "company.project_count", label: "Client projects", ...NUMBER, icon: FolderKanban },
];

export const COMPANY_ACCOUNT_STATUS_FIELD: BuilderFieldDef = {
  key: "account_status",
  label: "Account",
  ...choice(COMPANY_ACCOUNT_STATUS_LABEL),
  icon: BadgeCheck,
};

/** The contact fields from the account sync that are the same in every workspace. A sent broadcast takes its labels from here. */
export const SYNCED_CONTACT_FILTER_FIELDS: BuilderFieldDef[] = [
  { key: "account_status", label: "Account", ...choice(ACCOUNT_STATUS_LABEL), icon: BadgeCheck },
  { key: "registered_at", label: "Registered", ...DATE },
  {
    key: "email_verified",
    label: "E-mail verification",
    type: "text",
    ops: ["exists", "not_exists"],
    opLabels: { exists: "is done", not_exists: "is not done" },
    icon: MailCheck,
  },
  { key: "signup_app", label: "Signup app", type: "text", ops: ["is", "is_not"], icon: AppWindow },
  { key: "company_role", label: "Role at client", ...choice(CLIENT_ROLE_LABEL), ops: ["is", "is_not", "exists", "not_exists"], icon: Briefcase },
  {
    key: "company_permission",
    label: "Access at client",
    ...choice(CLIENT_ACCESS_LABEL),
    opLabels: { is: "includes", is_not: "doesn't include" },
    icon: KeyRound,
  },
  ...CLIENT_FILTER_FIELDS,
];

export function useAccountFilterFields(): BuilderFieldDef[] {
  const [usage, setUsage] = useState<TechnologyVersionUsage[]>([]);
  useEffect(() => {
    fetchTechnologyUsage().then(setUsage).catch(() => setUsage([]));
  }, []);

  return useMemo<BuilderFieldDef[]>(() => {
    const techs = new Map<string, { name: string; versions: TechnologyVersionUsage[] }>();
    for (const u of usage) {
      const t = techs.get(u.technology) ?? { name: u.name, versions: [] };
      t.versions.push(u);
      techs.set(u.technology, t);
    }
    return [
      ...SYNCED_CONTACT_FILTER_FIELDS,
      {
        key: "tech_eol",
        label: "EOL technology",
        type: "text",
        ops: ["exists", "not_exists"],
        opLabels: { exists: "is in use", not_exists: "is not in use" },
        icon: TriangleAlert,
      },
      ...[...techs.entries()]
        .sort(([, a], [, b]) => a.name.localeCompare(b.name))
        .map(([key, t]): BuilderFieldDef => ({
          key: `tech:${key}`,
          label: t.name,
          type: "text",
          ops: TECH_OPS,
          opLabels: TECH_OP_LABEL,
          icon: Cpu,
          options: t.versions
            .slice()
            .sort((a, b) => compareVersionsDesc(a.version, b.version))
            .filter((v) => v.version)
            .map((v) => ({ value: v.version, label: v.version, hint: `${v.contacts} people${v.status === "eol" ? " · EOL" : ""}` })),
        })),
    ];
  }, [usage]);
}

/** The contact Tag field (0123): exact tag (case-insensitive), contains, has any / none —
 *  suggesting the tags in use with their counts. */
export function useTagFilterField(): BuilderFieldDef {
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([]);
  useEffect(() => {
    fetchContactTags().then(setTags).catch(() => setTags([]));
  }, []);
  return useMemo<BuilderFieldDef>(
    () => ({
      key: "tag",
      label: "Tag",
      type: "text",
      ops: ["is", "is_not", "contains", "exists", "not_exists"],
      opLabels: { exists: "has any", not_exists: "has none" },
      icon: Tag,
      options: tags.map((t) => ({ value: t.tag, label: t.tag, hint: t.count })),
    }),
    [tags],
  );
}
