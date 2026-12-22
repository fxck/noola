import { readFileSync } from "node:fs";
import pg from "pg";
import { appPool, relayPool } from "@repo/db";
import { createContact, getContact, listContacts, mergeContacts, updateContact, upsertContact } from "../src/contacts.js";
import { getCompany, listCompanies, bulkUpsertCompanies, ensureCompaniesByName } from "../src/companies.js";
import { publicGetContact, publicUpsertContact, publicRemoveContact, publicSetTopic } from "../src/public-contacts.js";
import {
  parseServiceType, publicSyncCompany, publicSyncCompaniesBulk, publicGetCompany, publicRemoveCompany,
  publicPutTechnologies, technologyOverview,
} from "../src/public-accounts.js";
import { createTopic, deleteTopic, setTopicOptout } from "../src/subscription-topics.js";
import { setSubscription } from "../src/unsubscribe.js";
import { previewRecipients, previewSegment } from "../src/broadcasts.js";
import { syncZeropsCatalog, disableZeropsCatalog, buildZeropsCatalog, getCatalogState } from "../src/zerops-catalog.js";

// Account sync seam (0121): service-type parsing; company snapshots keyed by external_id only
// (same-name clients coexist; id-less name dedup still works for CSV/identify); sync-owned
// memberships replaced per snapshot without touching manual links, with primary re-pinning;
// projects/services replace + move; customer/user/former/lead status; membership-aware company
// filter and rollups; technology catalog aliases + usage overview; topic opt-outs. Postgres only.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}`); }
}

async function publicGetContactStatus(externalId: string) {
  return (await publicGetContact(A, externalId))?.account_status;
}

async function main() {
  const superPool = new pg.Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), database: process.env.DB_NAME,
    user: process.env.DB_SUPER_USER, password: process.env.DB_SUPER_PASSWORD, max: 1,
  });
  const clean = async () => {
    await superPool.query("DELETE FROM contacts WHERE external_id LIKE 'pa-%' OR email LIKE 'pa-%'");
    await superPool.query("DELETE FROM companies WHERE external_id LIKE 'pa-%' OR name LIKE 'PA Co%'");
    await superPool.query("DELETE FROM technologies WHERE tenant_id = $1", [A]);
    await superPool.query("DELETE FROM technology_catalog WHERE tenant_id = $1", [A]);
    await superPool.query("DELETE FROM subscription_topics WHERE name LIKE 'PA topic%'");
  };
  await clean();

  // ---- parser ----
  {
    const p = (t: string) => { const x = parseServiceType(t); return `${x.technology}|${x.version}|${x.os}|${x.mode}`; };
    check("parse ubuntu/php-nginx@8.4+1.22", p("ubuntu/php-nginx@8.4+1.22") === "php-nginx|8.4|ubuntu|");
    check("parse postgresql:ha@16", p("postgresql:ha@16") === "postgresql|16||ha");
    check("parse alpine@3.24 (OS-only base)", p("alpine@3.24") === "alpine|3.24||");
    check("parse object-storage", p("object-storage") === "object-storage|||");
    check("parse alpine/static", p("alpine/static") === "static||alpine|");
    check("parse alias golang → go", parseServiceType("alpine/golang@1.22", new Map([["golang", "go"]])).technology === "go");
  }

  // ---- people first ----
  for (const [id, email] of [["pa-u1", "pa-u1@x.example"], ["pa-u2", "pa-u2@x.example"], ["pa-u3", "pa-u3@x.example"]]) {
    await publicUpsertContact(A, { external_id: id, email, name: id });
  }
  const lead = await createContact(A, { email: "pa-lead@x.example", name: "Conference Lead" });

  // ---- company snapshot: members + projects ----
  const s1 = await publicSyncCompany(A, {
    external_id: "pa-c1", name: "PA Co Same", avg_monthly_spend: 120.5, currency: "EUR",
    members: [{ external_id: "pa-u1", role: "owner" }, { external_id: "pa-u2", role: "admin" }, { external_id: "pa-ghost" }],
    projects: [
      { external_id: "pa-p1", name: "Shop", avg_monthly_spend: 80, services: [
        { type: "ubuntu/nodejs@22", hostname: "api" }, { type: "postgresql:ha@14", hostname: "db" }, { type: "alpine/golang@1.22", hostname: "worker" },
      ] },
      { external_id: "pa-p2", name: "Blog", avg_monthly_spend: 40, services: [{ type: "php-nginx@8.1+1.22", hostname: "app" }] },
    ],
  });
  check("snapshot created", s1.created && s1.company.name === "PA Co Same" && s1.company.avg_monthly_spend === 120.5);
  check("unknown member reported", s1.unknown_members.length === 1 && s1.unknown_members[0] === "pa-ghost");
  check("members synced with roles", s1.company.members.length === 2 && s1.company.members.some((m) => m.external_id === "pa-u1" && m.role === "owner" && m.source === "sync"));
  check("projects + services stored", s1.company.projects.length === 2 && s1.company.projects.find((p) => p.external_id === "pa-p1")?.services.length === 3);

  // ---- same-name clients coexist; id-less name dedup intact ----
  {
    const s2 = await publicSyncCompany(A, { external_id: "pa-c2", name: "PA Co Same", members: [{ external_id: "pa-u1", role: "admin" }] });
    check("second client with the same name is a separate company", s2.created && s2.company.id !== s1.company.id);
    const m1 = await ensureCompaniesByName(A, ["PA Co Idless"]);
    const m2 = await ensureCompaniesByName(A, ["pa co idless"]);
    check("id-less companies still dedup by name", m1.get("pa co idless") === m2.get("pa co idless"));
    const csv = await bulkUpsertCompanies(A, [{ name: "PA Co Idless", plan: "pro" }, { name: "PA Co Same" }]);
    check("CSV row matching only synced names creates an id-less company (never adopts a client)", csv.updated === 1 && csv.created === 1);
  }

  // ---- identify path (widget): company external id adopts an id-less same-name company ----
  {
    const ids = await ensureCompaniesByName(A, ["PA Co Adopt"]);
    const { contact } = await upsertContact(A, { email: "pa-w@x.example", company: "PA Co Adopt", company_external_id: "pa-wc" });
    check("identify adopts the id-less company and stamps its id", contact.company_id === ids.get("pa co adopt"));
    const again = await upsertContact(A, { email: "pa-w2@x.example", company: "Renamed", company_external_id: "pa-wc" });
    check("identify by company id reuses it", again.contact.company_id === ids.get("pa co adopt"));
  }

  // ---- account status ----
  {
    const u1 = (await listContacts(A, { q: "pa-u1@" })).contacts[0];
    check("synced member of a live synced company → customer", u1?.account_status === "customer");
    check("u1 belongs to both same-named clients", (u1?.companies ?? []).length === 2);
    const u3 = (await listContacts(A, { q: "pa-u3@" })).contacts[0];
    check("synced person without company → user", u3?.account_status === "user");
    check("never-synced contact → lead", (await getContact(A, lead.id))?.account_status === "lead");
    const customers = await listContacts(A, { q: "pa-", conditions: [{ field: "account_status", op: "is", value: "customer" }] });
    check("filter account_status = customer", customers.contacts.length === 2 && customers.contacts.every((c) => c.account_status === "customer"));
  }

  // ---- manual link to a synced company doesn't make a lead a customer; members sync leaves it ----
  {
    await updateContact(A, lead.id, { company_ids: [s1.company.id] });
    check("manually linked lead stays a lead", (await getContact(A, lead.id))?.account_status === "lead");
    const s = await publicSyncCompany(A, { external_id: "pa-c1", members: [{ external_id: "pa-u1", role: "owner" }] });
    check("members sync drops the removed sync member, keeps the manual link",
      s.company.members.length === 2 && !s.company.members.some((m) => m.external_id === "pa-u2") && s.company.members.some((m) => m.source === "manual"));
    const u2 = (await listContacts(A, { q: "pa-u2@" })).contacts[0];
    check("dropped member: no companies, primary cleared, status user",
      (u2?.companies ?? []).length === 0 && u2?.company_id === null && u2?.account_status === "user");
    check("members omitted → unchanged", (await publicSyncCompany(A, { external_id: "pa-c1", avg_monthly_spend: 130 })).company.members.length === 2);
  }

  // ---- membership-aware company filter + company detail/rollup ----
  {
    // u1's primary is pa-c1 (first); make sure a filter on a NON-primary company still reaches them.
    await superPool.query("UPDATE companies SET name = 'PA Co Second' WHERE external_id = 'pa-c2'");
    const byCompany = await listContacts(A, { company: "PA Co Second" });
    check("company filter matches a non-primary membership", byCompany.contacts.some((c) => c.external_id === "pa-u1"));
    const cond = await listContacts(A, { q: "pa-", conditions: [{ field: "company", op: "contains", value: "second" }] });
    check("company condition (contains) over memberships", cond.contacts.length === 1 && cond.contacts[0].external_id === "pa-u1");
    const c2 = (await publicGetCompany(A, "pa-c2"))!;
    const detail = await getCompany(A, c2.id);
    check("company detail lists members via junction (non-primary too)", detail?.contacts.some((c) => c.email === "pa-u1@x.example") === true && detail?.contactCount === 1);
    const list = await listCompanies(A, { q: "PA Co Second", conditions: [{ field: "account_status", op: "is", value: "customer" }] });
    check("company list filter account_status", list.length === 1 && list[0].account_status === "customer");
  }

  // ---- projects: replace, move between companies ----
  {
    const s = await publicSyncCompany(A, { external_id: "pa-c2", projects: [{ external_id: "pa-p2", name: "Blog (moved)", services: [{ type: "php-nginx@8.3" }] }] });
    check("project moved to another company", s.company.projects.length === 1 && s.company.projects[0].services[0].version === "8.3");
    const c1 = (await publicGetCompany(A, "pa-c1"))!;
    check("…and left the original", c1.projects.length === 1 && c1.projects[0].external_id === "pa-p1");
  }

  // ---- technology catalog: aliases re-resolve, overview ----
  {
    const r = await publicPutTechnologies(A, { technologies: [
      { key: "go", name: "Go", category: "runtime", aliases: ["golang"], versions: [{ version: "1.22", status: "supported" }] },
      { key: "postgresql", name: "PostgreSQL", category: "database", aliases: [], versions: [
        { version: "14", status: "eol" }, { version: "16", status: "supported" }] },
    ] });
    check("catalog re-resolves stored alias services", r.services_reresolved >= 1);
    const usage = await technologyOverview(A);
    const pg14 = usage.find((u) => u.technology === "postgresql" && u.version === "14");
    check("overview: postgresql 14 eol, 1 project, 1 company, 1 synced contact, spend 80",
      pg14?.status === "eol" && pg14.projects === 1 && pg14.companies === 1 && pg14.contacts === 1 && pg14.project_spend === 80);
    check("overview: golang counted as go", usage.some((u) => u.technology === "go" && u.version === "1.22") && !usage.some((u) => u.technology === "golang"));
    check("overview: uncatalogued version → unknown", usage.find((u) => u.technology === "nodejs")?.status === "unknown");
  }

  // ---- account filters (tech / version / eol / role / spend / project count) ----
  {
    // State: u1 = owner of pa-c1 (nodejs 22, postgresql:ha 14 [eol], go 1.22; spend 130, 1 project)
    //        and admin of pa-c2 (php-nginx 8.3; no spend).
    const who = async (...conditions: { field: string; op: string; value?: string }[]) =>
      (await listContacts(A, { q: "pa-", conditions: conditions as never })).contacts.map((c) => c.external_id).sort().join(",");
    check("tech exists", (await who({ field: "tech:postgresql", op: "exists" })) === "pa-u1");
    check("tech not_exists excludes users", !(await who({ field: "tech:postgresql", op: "not_exists" })).includes("pa-u1"));
    check("tech version lt 16", (await who({ field: "tech:postgresql", op: "lt", value: "16" })) === "pa-u1");
    check("tech version gt 14 → none", (await who({ field: "tech:postgresql", op: "gt", value: "14" })) === "");
    check("tech version is 14", (await who({ field: "tech:postgresql", op: "is", value: "14" })) === "pa-u1");
    check("tech version is major matches minor (go is 1 → 1.22)", (await who({ field: "tech:go", op: "is", value: "1" })) === "pa-u1");
    check("tech version compare minor (php-nginx lt 8.4)", (await who({ field: "tech:php-nginx", op: "lt", value: "8.4" })) === "pa-u1");
    check("uses an EOL version", (await who({ field: "tech_eol", op: "exists" })) === "pa-u1");
    check("role + tech on the SAME membership: owner of a php client → none",
      (await who({ field: "company_role", op: "is", value: "Owner" }, { field: "tech:php-nginx", op: "exists" })) === "");
    check("role + tech on the same membership: admin of a php client → u1",
      (await who({ field: "company_role", op: "is", value: "admin" }, { field: "tech:php-nginx", op: "exists" })) === "pa-u1");
    check("client spend gt 100", (await who({ field: "company.avg_monthly_spend", op: "gt", value: "100" })) === "pa-u1");
    check("client spend lt 100 → none", (await who({ field: "company.avg_monthly_spend", op: "lt", value: "100" })) === "");
    check("project count is 1", (await who({ field: "company.project_count", op: "is", value: "1" })) === "pa-u1");
    const grouped = await listContacts(A, { q: "pa-", conditionGroups: [
      [{ field: "company_role", op: "is", value: "owner" }, { field: "tech:php-nginx", op: "exists" }],
      [{ field: "tech:postgresql", op: "lt", value: "16" }],
    ] as never });
    check("OR groups keep role folding per group", grouped.contacts.map((c) => c.external_id).join(",") === "pa-u1");
    const preview = await previewSegment(A, { q: "pa-", conditions: [{ field: "tech:postgresql", op: "lt", value: "16" }] });
    check("broadcast preview compiles the tech filter", preview.total === 1 && preview.reachable.email === 1);
  }

  // ---- member permissions: stored, filtered, scoped to the same membership ----
  {
    const who = async (...conditions: { field: string; op: string; value?: string }[]) =>
      (await listContacts(A, { q: "pa-", conditions: conditions as never })).contacts.map((c) => c.external_id).sort().join(",");
    const c1 = await publicSyncCompany(A, { external_id: "pa-c1", members: [
      { external_id: "pa-u1", role: "owner", permissions: ["View_Finances", "edit_finances", "edit_finances"] },
    ] });
    await publicSyncCompany(A, { external_id: "pa-c2", members: [{ external_id: "pa-u1", role: "admin", permissions: ["create_projects"] }] });
    const stored = c1.company.members.find((m) => m.external_id === "pa-u1");
    check("permissions are stored lower-cased and once", [...(stored?.permissions ?? [])].sort().join(",") === "edit_finances,view_finances");
    check("access includes edit_finances", (await who({ field: "company_permission", op: "is", value: "edit_finances" })) === "pa-u1");
    check("access + tech on the SAME membership: finances at a php client → none",
      (await who({ field: "company_permission", op: "is", value: "edit_finances" }, { field: "tech:php-nginx", op: "exists" })) === "");
    check("access + tech on the same membership: create projects at a php client → u1",
      (await who({ field: "company_permission", op: "is", value: "create_projects" }, { field: "tech:php-nginx", op: "exists" })) === "pa-u1");
    check("role + access on the same membership: admin with finances → none",
      (await who({ field: "company_role", op: "is", value: "admin" }, { field: "company_permission", op: "is", value: "edit_finances" })) === "");
    check("role + access on the same membership: owner with finances → u1",
      (await who({ field: "company_role", op: "is", value: "owner" }, { field: "company_permission", op: "is", value: "edit_finances" })) === "pa-u1");
    check("two permissions must be on one membership: view finances + create projects → none",
      (await who({ field: "company_permission", op: "is", value: "view_finances" }, { field: "company_permission", op: "is", value: "create_projects" })) === "");
    check("two permissions on one membership: view + edit finances → u1",
      (await who({ field: "company_permission", op: "is", value: "view_finances" }, { field: "company_permission", op: "is", value: "edit_finances" })) === "pa-u1");
    check("access doesn't include edit_finances excludes a person who has it in some client",
      !(await who({ field: "company_permission", op: "is_not", value: "edit_finances" })).includes("pa-u1"));
    const u1 = (await listContacts(A, { q: "pa-u1@" })).contacts[0];
    check("a contact's clients carry the permissions",
      (u1?.companies ?? []).some((co) => (co as { permissions?: string[] }).permissions?.includes("create_projects")));
    await publicSyncCompany(A, { external_id: "pa-c1", members: [{ external_id: "pa-u1", role: "owner" }] });
    check("permissions omitted → unchanged", (await who({ field: "company_permission", op: "is", value: "edit_finances" })) === "pa-u1");
    await publicSyncCompany(A, { external_id: "pa-c2", members: [{ external_id: "pa-u1", role: "admin", permissions: [] }] });
    check("an empty list clears them", (await who({ field: "company_permission", op: "is", value: "create_projects" })) === "");
    const preview = await previewSegment(A, { q: "pa-", conditions: [
      { field: "company_permission", op: "is", value: "edit_finances" }, { field: "company.avg_monthly_spend", op: "gt", value: "100" },
    ] as never });
    check("broadcast preview compiles the access filter", preview.total === 1);
  }

  // ---- Zerops catalog import: unlisted in-use versions are EOL ----
  {
    const types = [
      "postgresql:ha@16", "postgresql@17", "ubuntu/nodejs@22", "ubuntu/nodejs@latest", "go@1", "go@1.22", "alpine/golang@1.22",
      "php-nginx@8.4+1.22", "object-storage", "objectstorage",
    ];
    const cat = buildZeropsCatalog(types);
    check("zerops catalog folds aliases", cat.technologies.some((t) => t.key === "go") && !cat.technologies.some((t) => t.key === "golang" || t.key === "objectstorage"));
    check("zerops catalog drops rolling tags", !cat.technologies.find((t) => t.key === "nodejs")?.versions.some((v) => v.version === "latest"));
    const state = await syncZeropsCatalog(A, types);
    check("catalog source = zerops, synced", state.source === "zerops" && !!state.synced_at && state.technologies === cat.technologies.length);
    const status = async (tech: string, version: string) =>
      (await technologyOverview(A)).find((u) => u.technology === tech && u.version === version)?.status;
    check("unlisted in-use version → eol (postgresql 14)", (await status("postgresql", "14")) === "eol");
    check("unlisted in-use version → eol (php-nginx 8.3)", (await status("php-nginx", "8.3")) === "eol");
    check("listed version → supported (nodejs 22)", (await status("nodejs", "22")) === "supported");
    await publicSyncCompany(A, { external_id: "pa-c1", projects: [{ external_id: "pa-p1", name: "Shop", avg_monthly_spend: 80, services: [
      { type: "postgresql@16.4" }, { type: "go@1.21" }, { type: "ubuntu/nodejs@latest" }, { type: "object-storage" }, { type: "postgresql:ha@14" },
    ] }] });
    check("patch version covered by its leaf (16.4 → 16)", (await status("postgresql", "16.4")) === "supported");
    check("family alias doesn't vouch for an unlisted minor (go 1.21)", (await status("go", "1.21")) === "eol");
    check("rolling tag → supported", (await status("nodejs", "latest")) === "supported");
    check("versionless catalogued service → supported", (await status("object-storage", "")) === "supported");
    const eolUsers = (await listContacts(A, { q: "pa-", conditions: [{ field: "tech_eol", op: "exists" }] })).contacts.map((c) => c.external_id);
    check("tech_eol filter follows the zerops rule", eolUsers.includes("pa-u1"));
    const off = await disableZeropsCatalog(A);
    check("switch to manual: unlisted → unknown", off.source === "manual" && (await status("postgresql", "14")) === "unknown");
    check("catalog state readable", (await getCatalogState(A)).source === "manual");
  }

  // ---- bulk: per-row results ----
  {
    const res = await publicSyncCompaniesBulk(A, [
      { external_id: "pa-c3", name: "PA Co Three", avg_monthly_spend: 10 },
      { name: "no id" },
      { external_id: "pa-c1", avg_monthly_spend: 150 },
    ]);
    check("bulk companies counts", res.created === 1 && res.updated === 1 && res.invalid === 1);
  }

  // ---- removal: company → former, projects gone; person → former ----
  {
    const rc = await publicRemoveCompany(A, "pa-c2");
    check("removed company → former, projects deleted", rc?.account_status === "former" && rc.projects.length === 0);
    const u1 = (await listContacts(A, { q: "pa-u1@" })).contacts[0];
    check("member still customer via the other live company", u1?.account_status === "customer");
    const revived = await publicSyncCompany(A, { external_id: "pa-c2" });
    check("a later sync revives a removed company", revived.company.account_status === "customer");
    const rp = await publicRemoveContact(A, "pa-u1");
    check("removed person → former, sync memberships dropped", rp?.account_status === "former");
    const again = await publicUpsertContact(A, { external_id: "pa-u1" });
    check("re-upsert revives the person (user)", again.status === "updated" && again.contact.account_status === "user");
  }

  // ---- primary company: the oldest membership by join date, owners first, unless a person chose one ----
  {
    await publicUpsertContact(A, { external_id: "pa-j1", email: "pa-j1@x.example", name: "pa-j1" });
    const primary = async () => (await superPool.query(
      "SELECT co.external_id FROM contacts ct JOIN companies co ON co.id = ct.company_id WHERE ct.external_id = 'pa-j1'")).rows[0]?.external_id as string | undefined;
    const join = (company: string, role: string, joined_at: string) => publicSyncCompany(A, { external_id: company, name: company, members: [{ external_id: "pa-j1", role, joined_at }] });
    await join("pa-jnew", "owner", "2025-06-01T00:00:00Z");
    check("the first membership becomes the primary", (await primary()) === "pa-jnew");
    await join("pa-jold", "admin", "2023-01-01T00:00:00Z");
    check("an older membership takes over the primary on a later sync", (await primary()) === "pa-jold");
    await join("pa-jtie", "owner", "2023-01-01T00:00:00Z");
    check("on the same join date the owner's company wins", (await primary()) === "pa-jtie");
    await publicSyncCompany(A, { external_id: "pa-jold", members: [{ external_id: "pa-j1", role: "admin" }] });
    check("a sync without a join date keeps the stored one", (await primary()) === "pa-jtie");

    const ids = (await superPool.query("SELECT id, external_id FROM companies WHERE external_id LIKE 'pa-j%'")).rows as { id: string; external_id: string }[];
    const idOf = (ext: string) => ids.find((r) => r.external_id === ext)!.id;
    const contactId = (await superPool.query("SELECT id FROM contacts WHERE external_id = 'pa-j1'")).rows[0].id as string;
    await updateContact(A, contactId, { company_ids: [idOf("pa-jnew"), idOf("pa-jtie"), idOf("pa-jold")] });
    check("a person can choose another primary", (await primary()) === "pa-jnew");
    await join("pa-jold", "admin", "2022-01-01T00:00:00Z");
    check("a sync keeps the primary that a person chose", (await primary()) === "pa-jnew");
    await publicSyncCompany(A, { external_id: "pa-jnew", members: [] });
    check("removing the chosen membership hands the primary back to the oldest", (await primary()) === "pa-jold");
    await updateContact(A, contactId, { company_id: idOf("pa-jtie") });
    await join("pa-jold", "admin", "2021-01-01T00:00:00Z");
    check("a company set through the API is a choice that syncs keep", (await primary()) === "pa-jtie");
  }

  // ---- billing, signup facts and their filters ----
  {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const person = (id: string) => publicUpsertContact(A, { external_id: id, email: `${id}@x.example`, name: id });
    for (const id of ["pa-b-pay", "pa-b-spend", "pa-b-lapsed", "pa-b-never", "pa-b-unknown", "pa-b-two"]) await person(id);
    const company = (id: string, people: string[], extra: object) =>
      publicSyncCompany(A, { external_id: id, name: `PA Co ${id}`, members: people.map((p) => ({ external_id: p, role: "owner" })), ...extra });
    const topUps = { first_top_up_at: ago(400), top_up_count: 3, total_top_up: 150.5, last_spend_at: null, auto_top_up: true, credit: 12.34, promo_credit: 0 };
    const pay = await company("pa-b-c1", ["pa-b-pay", "pa-b-two"], {
      billing: { ...topUps, last_top_up_at: ago(10) }, registered_at: "2024-05-01T10:00:00Z", marketing_source: "reddit",
    });
    const spend = await company("pa-b-c2", ["pa-b-spend"], { billing: { ...topUps, last_top_up_at: ago(300), last_spend_at: ago(5), credit: -3.5, auto_top_up: false } });
    const lapsed = await company("pa-b-c3", ["pa-b-lapsed"], { billing: { ...topUps, last_top_up_at: ago(200), last_spend_at: ago(120) } });
    const never = await company("pa-b-c4", ["pa-b-never", "pa-b-two"], { billing: { ...topUps, first_top_up_at: null, last_top_up_at: null, top_up_count: 0, total_top_up: 0, auto_top_up: null } });
    const unknown = await company("pa-b-c5", ["pa-b-unknown"], {});
    check("a recent top-up is paying", pay.company.payment_status === "paying");
    check("recent paid spend after an old top-up is paying", spend.company.payment_status === "paying");
    check("an old top-up and old spend is lapsed", lapsed.company.payment_status === "lapsed");
    check("no top-up is never paid", never.company.payment_status === "never_paid");
    check("no billing is unknown", unknown.company.payment_status === null && unknown.company.billing === null);
    check("billing and signup are stored", pay.company.billing?.total_top_up === 150.5 && pay.company.billing.credit === 12.34
      && pay.company.billing.top_up_count === 3 && pay.company.marketing_source === "reddit" && pay.company.registered_at === "2024-05-01T10:00:00.000Z");

    const kept = await publicSyncCompany(A, { external_id: "pa-b-c1", avg_monthly_spend: 9 });
    check("omitted billing and signup stay", kept.company.billing?.top_up_count === 3 && kept.company.marketing_source === "reddit" && kept.company.registered_at !== null);
    const replaced = await publicSyncCompany(A, { external_id: "pa-b-c3", billing: { ...topUps, last_top_up_at: ago(200), auto_top_up: null, credit: null } });
    check("billing is replaced as a whole", replaced.company.billing?.last_spend_at === null && replaced.company.billing.auto_top_up === null && replaced.company.billing.credit === null);
    const bad = await publicSyncCompaniesBulk(A, [{ external_id: "pa-b-c1", billing: { top_up_count: -1 } }]);
    check("a negative top-up count is rejected", bad.invalid === 1);
    const contradictory = await publicSyncCompaniesBulk(A, [{ external_id: "pa-b-c1", billing: { top_up_count: 3 } }, { external_id: "pa-b-c1", billing: { top_up_count: 0, last_top_up_at: ago(1) } }]);
    check("top-ups without a last date, or a date without top-ups, are rejected", contradictory.invalid === 2);

    const people = async (field: string, op: string, value?: string) =>
      (await listContacts(A, { q: "pa-b-", conditions: [{ field, op, value } as never], limit: 200 })).contacts.map((c) => c.external_id!.slice(5)).sort().join();
    check("filter payment is paying", (await people("company.payment_status", "is", "paying")) === "pay,spend,two");
    check("filter payment is never paid", (await people("company.payment_status", "is", "never_paid")) === "never,two");
    check("filter payment is not paying skips payers and unknowns", (await people("company.payment_status", "is_not", "paying")) === "lapsed,never");
    check("filter last top-up after a date", (await people("company.last_top_up_at", "after", ago(30))) === "pay,two");
    check("filter last top-up before a date", (await people("company.last_top_up_at", "before", ago(250))) === "spend");
    check("a malformed date or number matches nobody", (await people("company.last_top_up_at", "after", "soon")) === ""
      && (await people("company.last_top_up_at", "after", "5")) === "" && (await people("company.credit", "gt", "1,000")) === "");
    check("a number without a leading zero works", (await people("company.credit", "gt", ".5")) === "never,pay,two");
    check("an unknown payment status matches nobody", (await people("company.payment_status", "is_not", "paid")) === "" && (await people("company.payment_status", "is", "paid")) === "");
    await createContact(A, { email: "pa-b-lead@x.example", name: "Lead", external_id: "pa-b-lead" });
    check("a person without a client doesn't match a negated client filter", !(await people("company.payment_status", "is_not", "paying")).includes("lead")
      && !(await people("company.marketing_source", "is_not", "reddit")).includes("lead"));
    check("a day that doesn't exist doesn't fail the query", (await people("company.last_top_up_at", "after", "2020-02-30")) !== "");
    check("a condition without a value is ignored", (await people("company.credit", "gt", "")).split(",").length === 7);
    check("filter credit below zero", (await people("company.credit", "lt", "0")) === "spend");
    check("filter total top-up", (await people("company.total_top_up", "gt", "100")) === "lapsed,pay,spend,two");
    check("filter auto top-up on", (await people("company.auto_top_up", "exists")) === "pay,two");
    check("filter auto top-up off", (await people("company.auto_top_up", "not_exists")) === "spend");
    check("filter marketing source is", (await people("company.marketing_source", "is", "Reddit")) === "pay,two");
    check("filter marketing source is not", (await people("company.marketing_source", "is_not", "reddit")) === "lapsed,never,spend,unknown");
    check("the segment preview compiles the payment filter",
      (await previewSegment(A, { q: "pa-b-", conditions: [{ field: "company.payment_status", op: "is", value: "paying" }] } as never)).total === 3);

    const companies = async (field: string, op: string, value?: string) =>
      (await listCompanies(A, { q: "PA Co pa-b-", conditions: [{ field, op, value }], sortBy: "name" })).map((c) => c.external_id!.slice(5)).join();
    check("companies: payment is paying", (await companies("company.payment_status", "is", "paying")) === "c1,c2");
    check("companies: payment is not paying skips unknowns", (await companies("company.payment_status", "is_not", "paying")) === "c3,c4");
    check("companies: spend filter", (await companies("company.avg_monthly_spend", "gt", "5")) === "c1");
    check("companies: project count filter", (await companies("company.project_count", "is", "0")) === "c1,c2,c3,c4,c5");
    check("companies: marketing source is not", (await companies("company.marketing_source", "is_not", "reddit")) === "c2,c3,c4,c5");
    const byCredit = await listCompanies(A, { q: "PA Co pa-b-", sortBy: "credit", sortDir: "asc" });
    check("companies: sort by credit", byCredit[0]?.external_id === "pa-b-c2" && byCredit[0].billing?.credit === -3.5);

    const two = (await listContacts(A, { q: "pa-b-two@" })).contacts[0];
    const accounts = new Map(two.companies!.map((c) => [c.name, c.account]));
    check("a contact carries each client's account", accounts.get("PA Co pa-b-c1")?.payment_status === "paying"
      && accounts.get("PA Co pa-b-c4")?.payment_status === "never_paid" && accounts.get("PA Co pa-b-c1")?.project_count === 0);
    const hand = (await listContacts(A, { q: "pa-w@" })).contacts[0];
    check("a company that never synced has no account", hand.companies?.[0]?.account === null);

    const signup = await publicUpsertContact(A, { external_id: "pa-b-pay", registered_at: "2024-05-01T10:00:00+02:00", email_verified: false, signup_app: "MATE" });
    check("contact signup facts are stored", signup.status === "updated" && signup.contact.registered_at === "2024-05-01T08:00:00.000Z"
      && signup.contact.email_verified === false && signup.contact.signup_app === "MATE");
    await publicUpsertContact(A, { external_id: "pa-b-never", email_verified: true });
    const still = await publicUpsertContact(A, { external_id: "pa-b-pay", name: "pa-b-pay" });
    check("omitted signup facts stay", still.status === "updated" && still.contact.signup_app === "MATE" && still.contact.email_verified === false);
    check("filter verified e-mail", (await people("email_verified", "exists")) === "never");
    check("filter unverified e-mail skips unknowns", (await people("email_verified", "not_exists")) === "pay");
    check("filter signup app ignores case", (await people("signup_app", "is", "mate")) === "pay");
    check("filter signup app is not", (await people("signup_app", "is_not", "mate")) === "lapsed,lead,never,spend,two,unknown");
    check("filter registered before", (await people("registered_at", "before", "2025-01-01")) === "pay");
  }

  // ---- bans ----
  {
    const user = (id: string, status?: "active" | "banned") => publicUpsertContact(A, { external_id: id, email: `${id}@x.example`, name: id, status });
    await user("pa-x-bad", "banned");
    await user("pa-x-good", "active");
    const client = (status?: "active" | "banned") => publicSyncCompany(A, {
      external_id: "pa-xc", name: "PA Co Ban", status,
      members: [{ external_id: "pa-x-bad", role: "owner" }, { external_id: "pa-x-good", role: "admin" }],
      projects: [{ external_id: "pa-xp", name: "Miner", services: [{ type: "bantech@1" }] }],
    });
    const banned = await client("banned");
    check("a banned client keeps its projects and people", banned.company.account_status === "banned" && banned.company.projects.length === 1 && banned.company.members.length === 2);
    const bad = (await listContacts(A, { q: "pa-x-bad@" })).contacts[0];
    check("a banned user reads as banned and keeps the client", bad.account_status === "banned" && bad.companies?.[0]?.account?.status === "banned");
    check("a user whose only client is banned has no live client", (await listContacts(A, { q: "pa-x-good@" })).contacts[0].account_status === "user");
    check("companies: filter banned", (await listCompanies(A, { q: "PA Co Ban", conditions: [{ field: "account_status", op: "is", value: "banned" }] })).length === 1);
    check("a banned client doesn't match client filters", (await listContacts(A, { q: "pa-x-", conditions: [{ field: "tech:bantech", op: "exists" }] })).total === 0);
    check("a banned client's services aren't counted", !(await technologyOverview(A)).some((u) => u.technology === "bantech"));
    check("an omitted status keeps the ban", (await client()).company.account_status === "banned" && (await user("pa-x-bad")).status === "updated"
      && (await publicGetContactStatus("pa-x-bad")) === "banned");
    await publicRemoveContact(A, "pa-x-bad");
    check("a removed user stays banned", (await publicGetContactStatus("pa-x-bad")) === "banned");
    await user("pa-x-bad", "active");
    const lifted = await client("active");
    check("active lifts the ban", lifted.company.account_status === "customer" && (await publicGetContactStatus("pa-x-bad")) === "customer");
    check("...and its services count again", (await technologyOverview(A)).some((u) => u.technology === "bantech"));

    // Who a broadcast reaches.
    await user("pa-x-bad", "banned");
    await user("pa-x-gone");
    await publicRemoveContact(A, "pa-x-gone");
    await createContact(A, { email: "pa-x-spam@x.example", name: "Spam" });
    await superPool.query("UPDATE contacts SET spam_at = now() WHERE email = 'pa-x-spam@x.example'");
    const reach = async (segment: object) => (await previewRecipients(A, { q: "pa-x-", ...segment }, "email")).recipients.map((r) => r.handle.slice(5, -10)).sort().join();
    const former = { field: "account_status", op: "is", value: "former" };
    check("a broadcast skips banned, former and spam-hidden people", (await reach({})) === "good");
    check("the reach count agrees", (await previewSegment(A, { q: "pa-x-" })).reachable.email === 1);
    check("former users get it when the segment asks for them", (await reach({ conditions: [former] })) === "gone");
    check("...in an OR group too", (await reach({ conditionGroups: [[former], [{ field: "account_status", op: "is", value: "customer" }]] })) === "gone,good");
    check("a group that doesn't ask for former users skips them", (await reach({ conditionGroups: [
      [former, { field: "name", op: "is", value: "nobody" }], [{ field: "email", op: "contains", value: "pa-x-" }]] })) === "good");
    check("banned people never get it, even when asked for", (await reach({ conditions: [{ ...former, value: "banned" }] })) === "");
  }

  // ---- a person signs up again and gets a new id for the same e-mail ----
  {
    const old = await createContact(A, { external_id: "pa-r-old1", email: "pa-r1@x.example", name: "Again" });
    const unproven = [await publicUpsertContact(A, { external_id: "pa-r-new1", email: "pa-r1@x.example" }),
      await publicUpsertContact(A, { external_id: "pa-r-new1", email: "pa-r1@x.example", email_verified: false })];
    check("an e-mail that isn't known to be verified doesn't take over the old contact", unproven[0].status === "conflict");
    const fresh = unproven[1];
    const kept = await getContact(A, old.id);
    check("an unverified e-mail moves to a new contact, the old one keeps its id and notes the address",
      fresh.status === "created" && fresh.contact.id !== old.id && fresh.contact.email === "pa-r1@x.example" && fresh.warnings.includes("email_moved")
      && kept?.external_id === "pa-r-old1" && kept.email === null && kept.attributes["Previous e-mail"] === "pa-r1@x.example");
    if (fresh.status === "created") await superPool.query("DELETE FROM contacts WHERE id = $1", [fresh.contact.id]);
    await superPool.query("UPDATE contacts SET email = 'pa-r1@x.example', attributes = '{}' WHERE id = $1", [old.id]);

    const topic = await createTopic(A, { name: "PA topic moved" });
    const quiet = await createContact(A, { external_id: "pa-r-old6", email: "pa-r6@x.example", name: "Quiet" });
    await publicSetTopic(A, "pa-r-old6", topic.id, false);
    await superPool.query("UPDATE contacts SET unsubscribed_at = now(), unsubscribed_source = 'contact' WHERE id = $1", [quiet.id]);
    const moved6 = await publicUpsertContact(A, { external_id: "pa-r-new6", email: "pa-r6@x.example", email_verified: false });
    const topics6 = await publicSetTopic(A, "pa-r-new6", topic.id, false);
    check("the opt-outs move with the address", moved6.status === "created" && !moved6.contact.subscribed && moved6.contact.unsubscribed_source === "contact"
      && topics6.status === "ok");
    const optouts = await superPool.query("SELECT count(*)::int AS n FROM contact_topic_optouts WHERE topic_id = $1", [topic.id]);
    check("...including the topic opt-outs", optouts.rows[0].n === 2);
    await deleteTopic(A, topic.id);

    // The new id syncs first without an e-mail, then with the unverified address of an old contact.
    const old7 = await createContact(A, { external_id: "pa-r-old7", email: "pa-r7@x.example", name: "Seven" });
    await superPool.query("UPDATE contacts SET unsubscribed_at = now(), unsubscribed_source = 'contact' WHERE id = $1", [old7.id]);
    const new7 = await publicUpsertContact(A, { external_id: "pa-r-new7", subscribed: false });
    const moved7 = await publicUpsertContact(A, { external_id: "pa-r-new7", email: "pa-r7@x.example", email_verified: false });
    check("an existing contact of the new id takes the address", new7.status === "created" && moved7.status === "updated"
      && moved7.contact.id === new7.contact.id && moved7.contact.email === "pa-r7@x.example" && moved7.warnings.includes("email_moved"));
    check("a person's own opt-out stays theirs, so the API can't undo it", moved7.status === "updated" && moved7.contact.unsubscribed_source === "contact");
    const resub = await publicUpsertContact(A, { external_id: "pa-r-new7", subscribed: true });
    check("...a re-subscribe is blocked", resub.status === "updated" && !resub.contact.subscribed && resub.warnings.includes("resubscribe_blocked"));
    const again7 = await publicUpsertContact(A, { external_id: "pa-r-new7", email: "pa-r7@x.example", email_verified: false });
    check("a second sync moves nothing", again7.status === "updated" && again7.warnings.length === 0);

    // An unsubscribe link in an e-mail that went to the old contact.
    const old8 = await createContact(A, { external_id: "pa-r-old8", email: "pa-r8@x.example", name: "Eight" });
    const new8 = await publicUpsertContact(A, { external_id: "pa-r-new8", email: "pa-r8@x.example", email_verified: false });
    const topic8 = await createTopic(A, { name: "PA topic old link" });
    const page = await setSubscription(A, old8.id, true);
    await setTopicOptout(A, old8.id, topic8.id, true);
    const after8 = await publicGetContact(A, "pa-r-new8");
    const topicRows = await superPool.query("SELECT count(*)::int AS n FROM contact_topic_optouts WHERE topic_id = $1", [topic8.id]);
    check("an old unsubscribe link opts the address out where it lives now", new8.status === "created" && after8?.subscribed === false
      && page?.email === "pa-r8@x.example" && topicRows.rows[0].n === 2);
    await deleteTopic(A, topic8.id);

    // The new account verifies the address later and gets the old history back.
    const verified8 = await publicUpsertContact(A, { external_id: "pa-r-new8", email: "pa-r8@x.example", email_verified: true });
    const merged8 = new8.status === "created" ? await getContact(A, new8.contact.id) : null;
    // The new account changes its address, so old links of the first contact no longer reach it.
    const old9 = await createContact(A, { external_id: "pa-r-old9", email: "pa-r9@x.example", name: "Nine" });
    await publicUpsertContact(A, { external_id: "pa-r-new9", email: "pa-r9@x.example", email_verified: false });
    await publicUpsertContact(A, { external_id: "pa-r-new9", email: "pa-r9-new@x.example" });
    const page9 = await setSubscription(A, old9.id, true);
    check("an old link doesn't reach an account that changed its address", (await publicGetContact(A, "pa-r-new9"))?.subscribed === true && page9?.email === null);

    // The old account comes back with another address, so its links are its own again.
    const old11 = await publicUpsertContact(A, { external_id: "pa-r-old11", email: "pa-r11@x.example" });
    await publicRemoveContact(A, "pa-r-old11");
    await publicUpsertContact(A, { external_id: "pa-r-new11", email: "pa-r11@x.example", email_verified: false });
    await publicUpsertContact(A, { external_id: "pa-r-old11", email: "pa-r11-back@x.example" });
    if (old11.status === "created") await setSubscription(A, old11.contact.id, true);
    check("an old account with its own address again doesn't reach the new one", (await publicGetContact(A, "pa-r-new11"))?.subscribed === true
      && (await publicGetContact(A, "pa-r-old11"))?.subscribed === false);

    // A chain: the address moves twice, and the last account verifies.
    const oldA = await createContact(A, { external_id: "pa-r-a", email: "pa-r10@x.example", name: "Ten" });
    await publicUpsertContact(A, { external_id: "pa-r-b", email: "pa-r10@x.example", email_verified: false });
    await publicRemoveContact(A, "pa-r-b");
    await publicUpsertContact(A, { external_id: "pa-r-c", email: "pa-r10@x.example", email_verified: false });
    await setSubscription(A, oldA.id, true);
    check("an old link reaches the end of a chain", (await publicGetContact(A, "pa-r-c"))?.subscribed === false);
    const verifiedC = await publicUpsertContact(A, { external_id: "pa-r-c", email: "pa-r10@x.example", email_verified: true });
    check("verifying merges the whole chain", verifiedC.status === "updated" && (await getContact(A, oldA.id)) === null
      && (await publicGetContact(A, "pa-r-b")) === null);

    check("verifying later merges the old contact back in", verified8.status === "updated" && verified8.warnings.includes("lead_merged")
      && (await getContact(A, old8.id)) === null && merged8?.external_id === "pa-r-new8" && !("Previous e-mail" in (merged8?.attributes ?? {})));
    const again = await publicUpsertContact(A, { external_id: "pa-r-new1", email: "pa-r1@x.example", email_verified: true });
    check("a never synced id is replaced and the contact stays the same", again.status === "updated" && again.contact.id === old.id
      && again.contact.external_id === "pa-r-new1" && again.warnings.includes("external_id_replaced"));

    await publicUpsertContact(A, { external_id: "pa-r-old2", email: "pa-r2@x.example" });
    await publicRemoveContact(A, "pa-r-old2");
    const back = await publicUpsertContact(A, { external_id: "pa-r-new2", email: "pa-r2@x.example", email_verified: true });
    check("a removed id is replaced and the person is live again", back.status === "updated" && back.contact.external_id === "pa-r-new2" && back.contact.account_status === "user");

    const clash = await publicUpsertContact(A, { external_id: "pa-r-new3", email: "pa-r2@x.example", email_verified: true });
    check("another live account still conflicts", clash.status === "conflict");

    const stale = await createContact(A, { external_id: "pa-r-old4", email: "pa-r4@x.example", name: "Stale" });
    const live = await publicUpsertContact(A, { external_id: "pa-r-new4", email: "pa-r4-other@x.example" });
    const moved = await publicUpsertContact(A, { external_id: "pa-r-new4", email: "pa-r4@x.example", email_verified: true });
    check("an e-mail that moves onto an unclaimed contact merges the two", moved.status === "updated" && live.status === "created"
      && moved.contact.id === live.contact.id && moved.contact.external_id === "pa-r-new4" && (await getContact(A, stale.id)) === null);

    const lead5 = await createContact(A, { email: "pa-r5-lead@x.example", name: "Lead" });
    const signedUp = await publicUpsertContact(A, { external_id: "pa-r5", email: "pa-r5@x.example", signup_app: "BOX", email_verified: true, registered_at: "2025-01-01T00:00:00Z", status: "banned" });
    const merged = signedUp.status === "created" ? await mergeContacts(A, lead5.id, signedUp.contact.id) : null;
    check("merging a synced contact into a lead keeps its signup facts and the ban", merged?.signup_app === "BOX" && merged.email_verified === true
      && merged.registered_at !== null && merged.account_status === "banned");
  }

  // ---- cleanup of imported and empty lookalike companies (0115, 0150) ----
  {
    const migration = (file: string) => superPool.query(readFileSync(new URL(`../../../packages/db/migrations/${file}`, import.meta.url), "utf8"));
    const add = async (name: string, attributes: object, domain = "") => (await superPool.query(
      "INSERT INTO companies (tenant_id, name, attributes, domain) VALUES ($1, $2, $3, $4) RETURNING id", [A, name, JSON.stringify(attributes), domain])).rows[0].id as string;
    const exists = async (id: string) => (await superPool.query("SELECT 1 FROM companies WHERE id = $1", [id])).rowCount === 1;

    await publicUpsertContact(A, { external_id: "pa-m1", email: "pa-m1@x.example", name: "pa-m1" });
    await publicUpsertContact(A, { external_id: "pa-m2", email: "pa-m2@x.example", name: "pa-m2" });
    const { company } = await publicSyncCompany(A, { external_id: "pa-mc", name: "PA Co Merge", members: [{ external_id: "pa-m1", role: "owner" }] });
    await migration("0115_backfill_contact_companies.sql");
    check("the backfill adds no company next to a synced client",
      (await superPool.query("SELECT 1 FROM companies WHERE name = 'PA Co Merge'")).rowCount === 1);

    await publicSyncCompany(A, { external_id: "pa-md1", name: "PA Co Double" });
    await publicSyncCompany(A, { external_id: "pa-md2", name: "PA Co Double" });
    const ambiguous = await createContact(A, { email: "pa-amb@x.example", name: "Ambiguous" });
    await superPool.query("UPDATE contacts SET company = 'PA Co Double' WHERE id = $1", [ambiguous.id]);
    await migration("0115_backfill_contact_companies.sql");
    check("the backfill doesn't guess between clients with the same name", (await getContact(A, ambiguous.id))?.companies?.length === 0);

    const twin = await add("PA Co Merge Old", { "Company ID": "pa-mc", "Monthly Spend": "0" });
    const empty = await add("pa co merge", {});
    const withDomain = await add("PA Co Merge Domain", { "Company ID": "pa-mc", "Monthly Spend": "0" }, "merge.example");
    const imported = await createContact(A, { email: "pa-old@x.example", name: "Old", attributes: { "Monthly Spend": "0", "Company ID": "pa-mc", services_count: "3", City: "Brno" } });
    await updateContact(A, imported.id, { company_ids: [twin] });
    const idOf = async (ext: string) => (await listContacts(A, { q: `${ext}@` })).contacts[0].id;
    await superPool.query("INSERT INTO contact_companies (tenant_id, contact_id, company_id) VALUES ($1, $2, $4), ($1, $3, $4)", [A, await idOf("pa-m1"), await idOf("pa-m2"), twin]);
    const own = await createContact(A, { email: "pa-own@x.example", name: "Own", attributes: { "Monthly Spend": "12" } });

    const oldClient = await add("PA Co Old Client", { "Company ID": "pa-gone", "Monthly Spend": "0", region: "prg1" });
    const imports = { "Monthly Spend": "0", "Company ID": "pa-gone" };
    const person = async (id: string, attributes: object, seenDaysAgo: number) => {
      const { id: contactId } = await createContact(A, { external_id: id, email: `${id}@x.example`, name: id, attributes: attributes as Record<string, unknown> });
      await superPool.query("UPDATE contacts SET last_seen_at = now() - make_interval(days => $2) WHERE id = $1", [contactId, seenDaysAgo]);
      return contactId;
    };
    const longGone = await person("pa-i-gone", imports, 400);
    const internal = await person("pa-i-internal", imports, 3);
    const unknownClient = await person("pa-i-unknown", { "Monthly Spend": "0", "Company ID": "pa-nowhere" }, 400);
    const visitor = await person("pa-i-visitor", {}, 400);

    await migration("0150_imported_companies_cleanup.sql");
    const oldRow = await getCompany(A, oldClient);
    check("an imported client outside the sync becomes a former client with its id", oldRow?.account_status === "former" && oldRow.external_id === "pa-gone"
      && JSON.stringify(oldRow.attributes) === JSON.stringify({ region: "prg1" }));
    check("an imported user who is long gone becomes a former user", (await getContact(A, longGone))?.account_status === "former");
    check("an imported user who was around lately stays as is", (await getContact(A, internal))?.account_status === "lead");
    check("a user who didn't come from the import stays as is", (await getContact(A, visitor))?.account_status === "lead");
    check("a client id that no company has is kept", JSON.stringify((await getContact(A, unknownClient))?.attributes) === JSON.stringify({ "Company ID": "pa-nowhere" })
      && JSON.stringify((await getContact(A, longGone))?.attributes) === "{}");
    const revived = await publicSyncCompany(A, { external_id: "pa-gone", name: "PA Co Old Client", status: "banned" });
    check("a later sync finds the old client again", !revived.created && revived.company.id === oldClient && revived.company.account_status === "banned");
    check("the imported duplicate and the empty lookalike are removed", !(await exists(twin)) && !(await exists(empty)));
    check("a company with a domain stays", await exists(withDomain));
    const moved = await getContact(A, imported.id);
    check("a person outside the sync moves to the client, still as the primary", moved?.company_id === company.id && moved.company === "PA Co Merge"
      && moved.companies?.length === 1 && moved.companies[0].is_primary && moved.companies[0].source === "manual");
    check("the numbers that the sync replaces are gone, the rest stays", JSON.stringify(moved?.attributes) === JSON.stringify({ City: "Brno" }));
    const m1 = await getContact(A, await idOf("pa-m1"));
    check("a synced member keeps one synced membership", m1?.companies?.length === 1 && m1.companies[0].source === "sync" && m1.companies[0].role === "owner");
    check("a live person whom the sync doesn't list isn't added", (await getContact(A, await idOf("pa-m2")))?.companies?.length === 0);
    check("an attribute that didn't come from the import stays", (await getContact(A, own.id))?.attributes["Monthly Spend"] === "12");
  }

  // ---- topic opt-out ----
  {
    const t = await createTopic(A, { name: "PA topic EOL" });
    const off = await publicSetTopic(A, "pa-u3", t.id, false);
    check("topic opt-out", off.status === "ok" && off.topics.find((x) => x.id === t.id)?.subscribed === false);
    const on = await publicSetTopic(A, "pa-u3", t.id, true);
    check("topic opt-in", on.status === "ok" && on.topics.find((x) => x.id === t.id)?.subscribed === true);
    check("topic: unknown contact", (await publicSetTopic(A, "pa-nobody", t.id, false)).status === "not_found");
    await deleteTopic(A, t.id);
  }

  await clean();
  await superPool.end();
  await appPool.end();
  await relayPool.end();
  if (failures) {
    console.error(`\npublic-accounts: ${failures} FAILED`);
    process.exit(1);
  }
  console.log("\npublic-accounts: all passed");
}

main().catch((e) => {
  console.error("public-accounts seam ERROR", e);
  process.exit(1);
});
