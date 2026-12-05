import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import pg from "pg";
import { ingestSendgridInbound, MULTIPART_LIMITS, readSendgridForm, type PartsReader } from "../src/sendgrid-inbound.js";
import { linkEmailRoute } from "../src/email.js";

// Regression gate for the handle-authoritative BYO inbound fix. SendGrid Inbound Parse resolves the
// tenant from the per-tenant :handle in the URL (passed here as opts.tenantId), NOT from the recipient
// address — so a message to a receiving domain that was never registered as an email_route (e.g.
// anything@inbound.zerops.io) must STILL land as a lead + ticket under that tenant. This proves the
// exact production drop (202 "no tenant route") is gone. Also covers the raw-MIME and empty-sender
// guards. Exit 1 on any fail.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const SUPPORT = "sgtest-support@route.test";        // the tenant's registered support address
const CUST = "sgtest-cust@example.test";            // a first-time sender (becomes a lead)

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`); }
}

/** A multipart/form-data body with one part per entry. A part with a filename is an attachment. */
function formBody(boundary: string, parts: Array<{ name: string; data: Buffer | string; filename?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = `form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ""}`;
    const type = p.filename ? "\r\nContent-Type: text/plain" : "";
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}${type}\r\n\r\n`), Buffer.from(p.data), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

// The form is read through the same multipart plugin and limits as the server, without a database.
async function formChecks() {
  const app = Fastify();
  await app.register(fastifyMultipart, { limits: MULTIPART_LIMITS });
  app.post("/form", async (req) => {
    const { fields, files } = await readSendgridForm((opts) => (req as unknown as { parts: PartsReader }).parts(opts));
    return { fields, files: files.map((f) => ({ filename: f.filename, size: f.data.byteLength })) };
  });
  const post = async (parts: Parameters<typeof formBody>[1]) => {
    const r = await app.inject({
      method: "POST", url: "/form", payload: formBody("sgtestboundary", parts),
      headers: { "content-type": "multipart/form-data; boundary=sgtestboundary" },
    });
    return { status: r.statusCode, body: r.json() as { fields: Record<string, string>; files: Array<{ filename: string; size: number }> } };
  };

  // "Dobrý den, přesně žluťoučký" in windows-1250, as an Outlook client sends it.
  const cp1250 = Buffer.from("Dobr\xFD den, p\xF8esn\xEC \x9Elu\x9Dou\xE8k\xFD", "latin1");
  // "Příliš" in iso-8859-2.
  const latin2 = Buffer.from("P\xF8\xEDli\xB9", "latin1");
  const r = await post([
    { name: "charsets", data: JSON.stringify({ text: "windows-1250", html: "iso-8859-2", subject: "UTF-8", from: "UTF-8", cc: "x-unknown" }) },
    { name: "text", data: cp1250 },
    { name: "html", data: Buffer.concat([Buffer.from("<p>"), latin2, Buffer.from("</p>")]) },
    { name: "subject", data: "Žádost o změnu" },
    { name: "from", data: "Pavel Sklenář <p@example.test>" },
    { name: "cc", data: "Jiří <j@example.test>" },
    { name: "to", data: "support@inbound.zerops.io" },
    { name: "headers", data: "Message-ID: <x@example.test>\n" },
    { name: "attachment1", filename: "a.txt", data: "hello" },
  ]);
  check("the form is accepted", r.status === 200);
  check("a windows-1250 text body is decoded", r.body.fields.text === "Dobrý den, přesně žluťoučký");
  check("an iso-8859-2 HTML body is decoded", r.body.fields.html === "<p>Příliš</p>");
  check("a UTF-8 subject and sender stay intact", r.body.fields.subject === "Žádost o změnu" && r.body.fields.from === "Pavel Sklenář <p@example.test>");
  check("an unknown charset falls back to UTF-8", r.body.fields.cc === "Jiří <j@example.test>");
  check("a field without a charset is read as UTF-8", r.body.fields.to === "support@inbound.zerops.io");
  check("the header blob is a plain field", r.body.fields.headers === "Message-ID: <x@example.test>\n");
  check("an attachment stays a file", r.body.files.length === 1 && r.body.files[0].filename === "a.txt" && r.body.files[0].size === 5);

  const ten = Array.from({ length: 10 }, (_, i) => ({ name: `attachment${i + 1}`, filename: `f${i}.txt`, data: "x" }));
  const full = await post([
    { name: "text", data: "body" }, { name: "html", data: "<p>body</p>" }, { name: "subject", data: "s" },
    { name: "from", data: "a@example.test" }, { name: "to", data: "b@example.test" }, { name: "cc", data: "c@example.test" },
    ...ten,
  ]);
  const big = await post([
    { name: "from", data: "a@example.test" },
    { name: "attachment1", filename: "big.bin", data: Buffer.alloc(MULTIPART_LIMITS.fileSize + 1) },
    { name: "attachment2", filename: "small.txt", data: "x" },
  ]);
  check("an attachment over the size limit is dropped and the email kept", big.status === 200 && big.body.files.length === 1 && big.body.files[0].filename === "small.txt", String(big.status));
  const many = await post([
    { name: "text", data: "body" }, { name: "html", data: "<p>body</p>" }, { name: "subject", data: "s" },
    { name: "from", data: "a@example.test" }, { name: "to", data: "b@example.test" }, { name: "cc", data: "c@example.test" },
    ...Array.from({ length: 14 }, (_, i) => ({ name: `attachment${i + 1}`, filename: `m${i}.txt`, data: "x" })),
  ]);
  check("an email with more attachments than the cap keeps its first ten", many.status === 200 && many.body.files.length === 10 && many.body.files[9].filename === "m9.txt", String(many.status));
  const long = await post([{ name: "from", data: "a@example.test" }, { name: "text", data: "a".repeat(1024 * 1024 + 10) }]);
  check("a body field is cut at 1 MB", long.status === 200 && long.body.fields.text.length === 1024 * 1024, String(long.body.fields?.text?.length));
  check("ten attachments fit beside every charset field", full.status === 200 && full.body.files.length === 10, String(full.status));
  await app.close();
}

async function main() {
  await formChecks();
  const superPool = new pg.Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_SUPER_USER,
    password: process.env.DB_SUPER_PASSWORD,
    max: 1,
  });

  // linkEmailRoute replaces a tenant's route, so the seeded one is put back afterwards.
  const savedRoutes = (await superPool.query("SELECT address, tenant_id FROM email_routes WHERE tenant_id = ANY($1::uuid[]) AND address NOT LIKE 'sgtest-%'", [[A]])).rows;
  const clean = async () => {
    await superPool.query("DELETE FROM messages WHERE body LIKE 'SGTEST%'");
    await superPool.query("DELETE FROM messages WHERE idempotency_key LIKE 'email:sgtest-%'");
    await superPool.query("DELETE FROM tickets WHERE external_channel_id LIKE 'sgtest-%'");
    await superPool.query("DELETE FROM email_routes WHERE address LIKE 'sgtest-%'");
    for (const r of savedRoutes) {
      await superPool.query("INSERT INTO email_routes (address, tenant_id) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING", [r.address, r.tenant_id]);
    }
  };
  await clean();
  await linkEmailRoute(SUPPORT, A);

  // 1 — recipient on a receiving domain that is NOT a registered route → still ingests under the
  //     handle's tenant (the real production scenario: envelope.to = <anything>@inbound.zerops.io).
  {
    const r = await ingestSendgridInbound(
      {
        envelope: JSON.stringify({ to: ["support@inbound.zerops.io"], from: CUST }),
        to: "support@inbound.zerops.io",
        from: CUST,
        subject: "SGTEST hello",
        text: "SGTEST body from a first-time sender",
        headers: "Message-ID: <sgtest-msg-1@example.test>\n",
      },
      [],
      { tenantId: A, supportAddress: SUPPORT },
    );
    check("unrouted receiving domain still ingests (201)", r.status === 201 && r.ingested === true);
    check("a ticket id is returned", !!r.ticketId);
    const n = await superPool.query(
      "SELECT count(*)::int AS n FROM tickets WHERE tenant_id = $1 AND external_channel_id = $2",
      [A, CUST.toLowerCase()],
    );
    check("lead ticket created under the handle tenant, keyed by sender", n.rows[0].n === 1);
  }

  // 2 — idempotent on Message-ID (SendGrid retries on a slow/failed first POST)
  {
    const r = await ingestSendgridInbound(
      {
        envelope: JSON.stringify({ to: ["support@inbound.zerops.io"], from: CUST }),
        to: "support@inbound.zerops.io", from: CUST, subject: "SGTEST hello",
        text: "SGTEST body from a first-time sender",
        headers: "Message-ID: <sgtest-msg-1@example.test>\n",
      },
      [],
      { tenantId: A, supportAddress: SUPPORT },
    );
    const n = await superPool.query(
      "SELECT count(*)::int AS n FROM messages WHERE idempotency_key = 'email:sgtest-msg-1@example.test'",
    );
    check("retry does not duplicate the message", n.rows[0].n === 1 && r.status <= 201);
  }

  // 3 — raw-MIME mode (only an `email` field) is refused with an actionable reason, not a silent drop
  {
    const r = await ingestSendgridInbound(
      { email: "From: x@y.z\r\nTo: support@inbound.zerops.io\r\n\r\nraw body" },
      [],
      { tenantId: A, supportAddress: SUPPORT },
    );
    check("raw-MIME payload → 202 raw-mime-unsupported", r.status === 202 && r.reason === "raw-mime-unsupported");
  }

  // 4 — empty sender (no parseable From) → 202 empty-sender, no junk contact
  {
    const r = await ingestSendgridInbound(
      { envelope: JSON.stringify({ to: ["support@inbound.zerops.io"] }), to: "support@inbound.zerops.io", text: "SGTEST no from" },
      [],
      { tenantId: A, supportAddress: SUPPORT },
    );
    check("missing From → 202 empty-sender", r.status === 202 && r.reason === "empty-sender");
  }

  // 5 - a delivery report's Content-Type folds report-type onto its next line, and the report is still recognised
  {
    const headers = "From: MAILER-DAEMON@mx.sgtest.example\r\nMessage-ID: <sgtest-dsn@mx.sgtest.example>\r\n" +
      "Content-Type: multipart/report;\r\n\treport-type=delivery-status;\r\n\tboundary=\"b1\"\r\nSubject: SGTEST Delivered\r\n";
    const r = await ingestSendgridInbound(
      { headers, envelope: JSON.stringify({ to: ["support@inbound.zerops.io"] }), from: "MAILER-DAEMON@mx.sgtest.example", to: "support@inbound.zerops.io",
        subject: "SGTEST Delivered", text: "Your message was successfully delivered to sgtest-x@example.test" },
      [],
      { tenantId: A, supportAddress: SUPPORT },
    );
    check("a delivery report with a folded Content-Type makes no ticket", r.status === 202 && !r.ingested, JSON.stringify(r));
  }

  await clean();
  await superPool.end();
  if (failures) { console.error(`\nsendgrid-inbound: ${failures} FAILED`); process.exit(1); }
  console.log("sendgrid-inbound: all assertions passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
