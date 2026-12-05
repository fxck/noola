import { withTenant } from "@repo/db";
import { classifyAutomatedEmail } from "../src/automated-email.js";
import { handleInboundEmail, type InboundEmail } from "../src/email.js";

// Delivery reports, read receipts and auto-replies are told apart from emails people write by their standard headers.
// One that belongs to a conversation becomes a one-line event on it. A failed one that belongs to none goes to the Spam lane.

const A = "33333333-3333-3333-3333-333333333333"; // TestCo (dedicated test tenant)
const TO = "support@testco.noola.test";
const RUN = Date.now();

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` - got: ${JSON.stringify(got)}` : ""}`); }
}

const REPORT = 'multipart/report; report-type=delivery-status; boundary="b1"';
const part = (contentType: string, text: string) => ({ filename: "details.txt", contentType, data: Buffer.from(text) });
const email = (over: Partial<InboundEmail>): InboundEmail => ({
  messageId: `auto-${RUN}-${Math.random().toString(36).slice(2)}@test`, from: "someone@example.test", to: TO, subject: "Hello", body: "Hi there", ...over,
});

async function main() {
  // ---- Telling them apart ----
  const postfix = classifyAutomatedEmail(email({
    from: "mailer-daemon@msa.vshosting.cloud", subject: "Uspesne doruceni zpravy / Successful Mail Delivery Report",
    body: "This is the mail system at host msa.vshosting.cloud.\nYour message was successfully delivered to the destination(s)\nlisted below.\n\n<info@histogram.cz>: delivery via mx.histogram.cz",
    headers: { contentType: REPORT, autoSubmitted: "auto-replied" },
    attachments: [part("message/delivery-status", "Reporting-MTA: dns; msa.vshosting.cloud\n\nFinal-Recipient: rfc822; info@histogram.cz\nAction: relayed\nStatus: 2.0.0")],
  }));
  check("a Postfix success report is a delivery", postfix?.kind === "delivered" && postfix.recipient === "info@histogram.cz" && postfix.reporter === "msa.vshosting.cloud", postfix);

  const outlook = classifyAutomatedEmail(email({
    from: "postmaster@outlook.com", subject: "Delivered: Re: Security incident",
    body: "Your message has been delivered to the following recipients:\n\nBenjamin (benj@hotmail.example)<mailto:benj@hotmail.example>\n\nSubject: Re: Security incident",
    headers: { contentType: 'multipart/report;\treport-type="delivery-status"; boundary=x' },
  }));
  check("an Outlook delivery receipt without its report part is a delivery to the address in its text", outlook?.kind === "delivered" && outlook.recipient === "benj@hotmail.example", outlook);

  const bounce = classifyAutomatedEmail(email({
    from: `MAILER-DAEMON@mx-${RUN}.example.test`, subject: "Undelivered Mail Returned to Sender", body: "I'm sorry to have to inform you that your message could not be delivered.",
    headers: { contentType: REPORT },
    attachments: [part("message/delivery-status", "Reporting-MTA: dns; mx.example.test\n\nFinal-Recipient: rfc822; gone@example.test\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1\n  user unknown")],
  }));
  check("a bounce is a failure with its reason", bounce?.kind === "failed" && bounce.recipient === "gone@example.test" && bounce.detail === "550 5.1.1 user unknown", bounce);

  const delayed = classifyAutomatedEmail(email({ headers: { contentType: REPORT }, attachments: [part("message/delivery-status", "Final-Recipient: rfc822; slow@example.test\nAction: delayed\nStatus: 4.4.1")] }));
  check("a delay report is a delay", delayed?.kind === "delayed", delayed);

  const read = classifyAutomatedEmail(email({ headers: { contentType: "multipart/report; report-type=disposition-notification" }, from: "reader@example.test" }));
  check("a read receipt is a read", read?.kind === "read" && read.recipient === "reader@example.test", read);

  const ooo = classifyAutomatedEmail(email({ subject: "Automatic reply: Re: Billing", body: "I'm out of the office until Monday.", headers: { autoSubmitted: "auto-replied" } }));
  check("an out-of-office reply is an auto-reply with its text", ooo?.kind === "auto_reply" && ooo.detail === "I'm out of the office until Monday.", ooo);
  check("X-Autoreply without a value marks an auto-reply", classifyAutomatedEmail(email({ headers: { autoReply: "" } }))?.kind === "auto_reply");
  check("Precedence: auto_reply marks an auto-reply", classifyAutomatedEmail(email({ headers: { precedence: "auto_reply" } }))?.kind === "auto_reply");
  check("an auto-generated notification is not an auto-reply", classifyAutomatedEmail(email({ headers: { autoSubmitted: "auto-generated" } })) === null);
  check("an auto-generated answer to a conversation stays an email, as ticketing systems mark comments people write so",
    classifyAutomatedEmail(email({ headers: { autoSubmitted: "auto-generated", inReplyTo: "<x@y>" } })) === null);
  const german = classifyAutomatedEmail(email({ body: "Ihre Nachricht wurde an folgende Empfänger zugestellt: kunde@example.test", headers: { contentType: REPORT } }));
  check("a German delivery receipt is a delivery", german?.kind === "delivered", german);
  const germanBounce = classifyAutomatedEmail(email({ body: "Ihre Nachricht konnte nicht an kunde@example.test zugestellt werden.", headers: { contentType: REPORT } }));
  check("a German bounce with the negation apart from the verb is a failure", germanBounce?.kind === "failed", germanBounce);
  const postfixDelay = classifyAutomatedEmail(email({
    body: "Your message could not be delivered for more than 4 hour(s). It will be retried until it is 5 day(s) old.", headers: { contentType: REPORT },
  }));
  check("a Postfix delay warning is a delay, not a failure", postfixDelay?.kind === "delayed", postfixDelay);
  const byStatus = classifyAutomatedEmail(email({ headers: { contentType: REPORT }, attachments: [part("message/delivery-status", "Final-Recipient: rfc822; s@example.test\nStatus: 5.2.2")] }));
  check("a report with only a 5.x status is a failure", byStatus?.kind === "failed", byStatus);
  const unclear = classifyAutomatedEmail(email({ body: "Rapport de remise du message.", headers: { contentType: REPORT } }));
  check("a report that says nothing clear is unknown and shows its text", unclear?.kind === "unknown" && unclear.detail === "Rapport de remise du message.", unclear);
  const forwarded = classifyAutomatedEmail(email({
    body: "Why can't I reach you? See the bounce below.", headers: { contentType: "multipart/mixed; boundary=x" },
    attachments: [part("message/delivery-status", "Final-Recipient: rfc822; support@example.test\nAction: failed")],
  }));
  check("a customer's email with a forwarded bounce attached stays an email", forwarded === null, forwarded);
  check("a person's email from a postmaster address with a Delivered subject stays an email",
    classifyAutomatedEmail(email({ from: "postmaster@example.test", subject: "Delivered: your order", body: "Hi, your order was delivered." })) === null);
  check("Auto-Submitted: no is an email a person wrote", classifyAutomatedEmail(email({ headers: { autoSubmitted: "no" } })) === null);

  // ---- Keeping them on their conversation ----
  const customer = `auto-${RUN}@customer.test`;
  const openerId = `opener-${RUN}@customer.test`;
  const opener = await handleInboundEmail(email({ messageId: openerId, from: customer, subject: `AUTOTEST ${RUN}`, body: "Please help with my account." }), { tenantId: A });
  const ticketId = opener!.ticketId;
  const replyId = `t.autotest.m.${RUN}@inbound.test`;
  const reply = await withTenant(A, (c) =>
    c.query("INSERT INTO messages (tenant_id, ticket_id, author_type, body, provider_message_id, delivery_status) VALUES (current_tenant(), $1, 'agent', 'We are on it.', $2, 'sent') RETURNING id", [ticketId, replyId]),
  );
  const replyRow = reply.rows[0].id as string;
  // The customer's conversation, plus any ticket that a report from this run's mail servers opened.
  const ticketCount = async () => (await withTenant(A, (c) => c.query(
    "SELECT count(*)::int AS n FROM tickets t JOIN contacts ct ON ct.tenant_id = t.tenant_id AND ct.id = t.contact_id WHERE ct.email LIKE $1",
    [`%${RUN}%`],
  ))).rows[0].n as number;
  const reports = async () => (await withTenant(A, (c) => c.query("SELECT kind, message_id, recipient, detail FROM mail_reports WHERE ticket_id = $1 ORDER BY created_at", [ticketId]))).rows;
  const messages = async () => (await withTenant(A, (c) => c.query("SELECT count(*)::int AS n FROM messages WHERE ticket_id = $1", [ticketId]))).rows[0].n as number;
  const before = await messages();

  const bounceId = `bounce-${RUN}@mx.example.test`;
  const bounced = await handleInboundEmail(email({
    messageId: bounceId, from: `mailer-daemon@mx-${RUN}.example.test`, subject: "Undelivered Mail Returned to Sender", body: "Your message could not be delivered.",
    headers: { contentType: REPORT },
    attachments: [
      part("message/delivery-status", `Final-Recipient: rfc822; ${customer}\nAction: failed\nDiagnostic-Code: smtp; 550 mailbox full`),
      part("text/rfc822-headers", `From: support@testco.noola.test\nMessage-ID: <${replyId}>\nSubject: Re: AUTOTEST`),
    ],
  }), { tenantId: A });
  check("a bounce of a reply makes no ticket or message", bounced === null && (await messages()) === before && (await ticketCount()) === 1);
  const afterBounce = await reports();
  check("it is kept on the reply's conversation and names the reply", afterBounce.length === 1 && afterBounce[0].kind === "failed" && afterBounce[0].message_id === replyRow, afterBounce);
  const status = await withTenant(A, (c) => c.query("SELECT delivery_status FROM messages WHERE id = $1", [replyRow]));
  check("the reply is marked bounced", status.rows[0].delivery_status === "bounced");
  const event = await withTenant(A, (c) => c.query("SELECT count(*)::int AS n FROM outbox WHERE payload->>'ticketId' = $1 AND payload->'data'->>'change' = 'mail_report'", [ticketId]));
  check("open threads are told to reload", event.rows[0].n === 1);

  await handleInboundEmail(email({
    messageId: bounceId, from: `mailer-daemon@mx-${RUN}.example.test`, body: "again", headers: { contentType: REPORT },
    attachments: [part("message/delivery-status", "Action: failed")],
  }), { tenantId: A });
  check("the same report arriving twice is kept once, without a ticket", (await reports()).length === 1 && (await ticketCount()) === 1);

  await handleInboundEmail(email({
    from: "postmaster@outlook.com", subject: "Delivered: Re: AUTOTEST", body: `Your message has been delivered to the following recipients:\n\n${customer}`,
    headers: { contentType: REPORT, references: `<unknown@x> <${openerId}>` },
  }), { tenantId: A });
  const afterDelivered = (await reports()).at(-1);
  check("a delivery report that refers to the customer's email is kept on that conversation", afterDelivered?.kind === "delivered" && afterDelivered.message_id === null, afterDelivered);

  await handleInboundEmail(email({ from: customer, subject: "Automatic reply: Re: AUTOTEST", body: "Out of office until Monday.", headers: { autoSubmitted: "auto-replied" } }), { tenantId: A });
  const afterOoo = (await reports()).at(-1);
  check("an auto-reply without references goes to the sender's recent conversation", afterOoo?.kind === "auto_reply" && afterOoo.detail === "Out of office until Monday.", afterOoo);
  check("none of them became a message", (await messages()) === before);
  const ticket = await withTenant(A, (c) => c.query("SELECT whose_turn FROM tickets WHERE id = $1", [ticketId]));
  check("none of them changed whose turn it is", ticket.rows[0].whose_turn === "us", ticket.rows[0]);

  // ---- Reports that belong to no conversation ----
  const lostOk = await handleInboundEmail(email({
    from: "mailer-daemon@elsewhere.test", subject: "Delivered", body: "delivered", headers: { contentType: REPORT },
    attachments: [part("message/delivery-status", "Final-Recipient: rfc822; x@elsewhere.test\nAction: delivered")],
  }), { tenantId: A });
  check("an unmatched delivery confirmation is dropped", lostOk === null);
  const lostFail = await handleInboundEmail(email({
    from: `mailer-daemon@lost-${RUN}.test`, subject: "Undeliverable", body: "failed", headers: { contentType: REPORT },
    attachments: [part("message/delivery-status", `Final-Recipient: rfc822; lost-${RUN}@elsewhere.test\nAction: failed\nDiagnostic-Code: smtp; 550 no such user`)],
  }), { tenantId: A });
  const spam = lostFail ? await withTenant(A, (c) => c.query("SELECT spam_at IS NOT NULL AS spam, spam_reason FROM tickets WHERE id = $1", [lostFail.ticketId])) : null;
  check("an unmatched failed delivery goes to the Spam lane with the reason",
    spam?.rows[0]?.spam === true && spam.rows[0].spam_reason === `Failed delivery report to lost-${RUN}@elsewhere.test: 550 no such user`, spam?.rows[0]);
  // Several spam conversations from one sender block it, which must never happen to a mail server.
  const more: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await handleInboundEmail(email({
      from: `mailer-daemon@lost-${RUN}.test`, subject: "Undeliverable", body: "failed", headers: { contentType: REPORT },
      attachments: [part("message/delivery-status", `Final-Recipient: rfc822; lost-${i}-${RUN}@elsewhere.test\nAction: failed`)],
    }), { tenantId: A });
    if (r) more.push(r.ticketId);
  }
  const blocked = await withTenant(A, (c) => c.query("SELECT count(*)::int AS n FROM blocked_senders WHERE handle = $1", [`mailer-daemon@lost-${RUN}.test`]));
  check("its mail server is not blocked, even after several reports", more.length === 5 && blocked.rows[0].n === 0, { more: more.length, blocked: blocked.rows[0].n });

  await withTenant(A, async (c) => {
    await c.query("DELETE FROM tickets WHERE id = ANY($1)", [[ticketId, lostFail?.ticketId, ...more].filter(Boolean)]);
    await c.query("DELETE FROM blocked_senders WHERE handle LIKE $1", [`%${RUN}%`]);
  });

  if (failures > 0) {
    console.error(`\nAUTOMATED EMAIL: ${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nAUTOMATED EMAIL: all checks passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
