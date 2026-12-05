import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { withTenant } from "@repo/db";
import { MergeTicketInput, SnoozeTicketInput, LinkTicketInput, AssignInput, TicketTeamInput, ReplyInput, OutboundConversationInput, SpamTicketInput, ParticipantInput, MarkAllReadInput } from "@repo/contracts";
import { markConversationSpam, unmarkConversationSpam } from "../spam.js";
import { listParticipants, addParticipant, removeParticipant } from "../participants.js";
import { outboundLanguage } from "../translate.js";
import { tenanted } from "../http/tenant.js";
import { isUuid } from "../subscription-topics.js";
import { getSlaPolicy, computeSla, type TicketSla } from "../sla.js";
import {
  listTickets, queryTickets, getTicketDetail, getReplyChannels, patchTicket, listUsers, assignTicket, setTicketTeam, setTicketStatus,
  snoozeTicket, mergeTicket, TICKET_PRIORITIES, viewFilter, tableFilter, laneTotals,
  type ListCursor, type View, type TicketQuery, type TicketPriority, type TicketRow, type TicketFilter,
} from "../tickets.js";
import { markTicketRead, markTicketsRead, unreadCounts, unreadTicketIds } from "../reads.js";
import { listTeams } from "../teams.js";
import { listLinks, linkTickets, unlinkTickets } from "../links.js";
import { summarizeTicket } from "../summarize.js";
import { draftArticleFromTicket } from "../article.js";
import { indexResolvedThread, unindexThread } from "../threads.js";
import { recordAudit } from "../audit.js";
import { emitDomainEvent } from "../automations.js";
import { ingestInbound } from "../ingest.js";
import { sendAgentReply } from "../agent-reply.js";
import { getSendDelay, scheduleReply } from "../scheduled-replies.js";
import { suggestReply } from "../copilot.js";
import { getChannelDriver } from "../channels/registry.js";
import { attachmentsForTicket } from "../attachments.js";
import { getTicketMirror, pushTicketToDiscord, mirrorUrl, requestMirrorSync, mirrorEligibility, pingSeatInMirror } from "../discord-mirror.js";
import { tenantSupportAddress, stripOwnCcAddresses } from "../email.js";
import { tenantReplyAddress } from "../email-provider.js";

// Attach computed SLA state to ticket rows (policy loaded once; null when disabled).
async function withSla<T extends TicketRow>(tenantId: string, rows: T[]): Promise<(T & { sla: TicketSla | null })[]> {
  const policy = await getSlaPolicy(tenantId);
  return rows.map((r) => ({ ...r, sla: computeSla(policy, r) }));
}

// The table's status filter. "spam" lists only spam-hidden tickets, whatever their status.
function tableStatus(status: string | undefined): Pick<TicketQuery, "status" | "spam"> {
  if (status === "spam") return { status: "all", spam: true };
  return { status: status === "open" || status === "closed" ? status : "all" };
}

/** The tickets that an inbox lane lists. The inbox's Needs reply lane also lists community threads, which the server's View leaves out. */
function inboxLaneFilter(view: View, userId: string, teamId?: string): TicketFilter | null {
  if (view !== "needs_reply") return viewFilter(view, userId, teamId);
  const all = viewFilter("all", userId, teamId);
  return all && { ...all, where: `${all.where} AND t.whose_turn = 'us'` };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** The page that a list request asks for, or null when its parameters are malformed. */
function listPage(q: Record<string, string | undefined>): { size?: number; before?: ListCursor } | null {
  const size = q.size === undefined ? undefined : Number(q.size);
  if (size !== undefined && !Number.isFinite(size)) return null;
  if (q.before === undefined && q.beforeId === undefined) return { size };
  if (!q.before || !ISO_TIME.test(q.before) || Number.isNaN(Date.parse(q.before)) || !isUuid(q.beforeId)) return null;
  return { size, before: { updatedAt: q.before, id: q.beforeId! } };
}

/** Narrows the Spam lane to one kind. A spam mark without a kind is spam. */
function withSpamKind(filter: TicketFilter | null, kind: "spam" | "outreach" | undefined): TicketFilter | null {
  if (!filter || !kind) return filter;
  return { ...filter, where: `${filter.where} AND COALESCE(t.spam_kind, 'spam') = $${filter.params.length + 1}`, params: [...filter.params, kind] };
}

// The core inbox/ticket surfaces: the list (Views + deep-table), per-agent unread, snooze, merge,
// related links, thread summarize / draft-article, detail, patch (priority/tags/type), the agent
// picker, assign, close/reopen (with survey + knowledge-index side effects), and the message thread.
export default async function ticketRoutes(app: FastifyInstance): Promise<void> {
  // Inbox listing with Views (?view=my|unassigned|needs_reply|closed|all, default open, paged by ?size/before/beforeId) OR
  // the deep ticketing table (?status/priority/tag/channel/q/sort/limit/offset → { tickets, total, ... }).
  app.get("/tickets", tenanted(async (tenantId, req, reply) => {
    const q = (req.query as Record<string, string | undefined>) ?? {};
    const richKeys = ["table", "status", "priority", "tag", "channel", "teamId", "q", "sort", "sortDir", "limit", "offset"];
    const isTable = richKeys.some((k) => q[k] !== undefined);
    if (!isTable) {
      const page = listPage(q);
      if (!page) return reply.code(400).send({ error: "size must be a number, and before a time with a beforeId" });
      return { tickets: await withSla(tenantId, await listTickets(tenantId, (q.view as View) ?? "all", q.assigneeId, page)) };
    }
    const num = (v: string | undefined) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);
    const query: TicketQuery = {
      ...tableStatus(q.status),
      priority: q.priority ? q.priority.split(",").filter(Boolean) : undefined,
      tags: q.tag ? q.tag.split(",").filter(Boolean) : undefined,
      assigneeId: q.assigneeId || undefined,
      teamId: q.teamId || undefined,
      channelType: q.channel || undefined,
      q: q.q || undefined,
      sortBy: q.sort === "created_at" || q.sort === "priority" || q.sort === "sla" ? q.sort : "updated_at",
      sortDir: q.sortDir === "asc" ? "asc" : "desc",
      limit: num(q.limit) ?? 25,
      offset: num(q.offset) ?? 0,
    };
    const { rows, total } = await queryTickets(tenantId, query);
    return { tickets: await withSla(tenantId, rows), total, limit: query.limit, offset: query.offset };
  }));

  // Per-agent unread state. Static /tickets/unread is matched before the parametric /tickets/:id.
  app.get("/tickets/unread", tenanted(async (tenantId, req, reply) => {
    const userId = req.session?.userId;
    if (!userId) return reply.code(400).send({ error: "missing tenant" });
    return { ids: await unreadTicketIds(tenantId, userId) };
  }));

  // Unread conversations per inbox lane, Spam included, and per team lane, for the sidebar.
  // Closed has no count, as its list has no unread dots to clear it with.
  app.get("/tickets/unread-counts", tenanted(async (tenantId, req, reply) => {
    const userId = req.session?.userId;
    if (!userId) return reply.code(400).send({ error: "missing tenant" });
    const lane = (view: View) => inboxLaneFilter(view, userId);
    const teams = await listTeams(tenantId);
    const [counts, teamCounts] = await Promise.all([
      unreadCounts(tenantId, userId, {
        all: lane("all"), needs_reply: lane("needs_reply"), approval: lane("approval"), unassigned: lane("unassigned"),
        my: lane("my"), closed: null, spam: lane("spam"), outbound: lane("outbound"),
      }),
      unreadCounts(tenantId, userId, Object.fromEntries(teams.map((t) => [t.id, inboxLaneFilter("all", userId, t.id)]))),
    ]);
    return { counts, teams: teamCounts };
  }));

  // Conversations per inbox lane, per kind of spam and per team lane, for the sidebar.
  app.get("/tickets/totals", tenanted(async (tenantId, req, reply) => {
    const userId = req.session?.userId;
    if (!userId) return reply.code(400).send({ error: "missing tenant" });
    const lane = (view: View) => inboxLaneFilter(view, userId);
    const teams = await listTeams(tenantId);
    const [counts, spamKinds, teamCounts] = await Promise.all([
      laneTotals(tenantId, {
        all: lane("all"), needs_reply: lane("needs_reply"), approval: lane("approval"), unassigned: lane("unassigned"),
        my: lane("my"), closed: lane("closed"), spam: lane("spam"), outbound: lane("outbound"),
      }),
      laneTotals(tenantId, { spam: withSpamKind(lane("spam"), "spam"), outreach: withSpamKind(lane("spam"), "outreach") }),
      laneTotals(tenantId, Object.fromEntries(teams.map((t) => [t.id, inboxLaneFilter("all", userId, t.id)]))),
    ]);
    return { counts, spamKinds, teams: teamCounts };
  }));

  app.post("/tickets/:id/read", tenanted(async (tenantId, req, reply) => {
    const userId = req.session?.userId;
    if (!userId) return reply.code(400).send({ error: "missing tenant" });
    await markTicketRead(tenantId, (req.params as { id: string }).id, userId);
    return { ok: true };
  }));

  // Mark every ticket of one inbox lane or table filter read for the current agent.
  app.post("/tickets/read-all", tenanted(async (tenantId, req, reply) => {
    const userId = req.session?.userId;
    if (!userId) return reply.code(400).send({ error: "missing tenant" });
    const parsed = MarkAllReadInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const input = parsed.data;
    const filter = input.scope === "view"
      ? withSpamKind(inboxLaneFilter(input.view, userId, input.teamId), input.view === "spam" ? input.spamKind : undefined)
      : tableFilter({
          ...tableStatus(input.status),
          priority: input.priority?.length ? input.priority : undefined,
          tags: input.tags?.length ? input.tags : undefined,
          assigneeId: input.assigneeId || undefined,
          teamId: input.teamId || undefined,
          channelType: input.channel || undefined,
          q: input.q || undefined,
        });
    return { marked: filter ? await markTicketsRead(tenantId, userId, filter) : 0 };
  }));

  // Snooze until a time (ISO), or unsnooze with null. Snoozed tickets leave the open queues.
  app.post("/tickets/:id/snooze", tenanted(async (tenantId, req, reply) => {
    const parsed = SnoozeTicketInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const ticket = await snoozeTicket(tenantId, (req.params as { id: string }).id, parsed.data.until);
    if (!ticket) return reply.code(404).send({ error: "ticket_not_found" });
    return { ticket };
  }));

  // Merge this (duplicate) ticket into another (canonical): move messages, close + flag it. Audited.
  app.post("/tickets/:id/merge", tenanted(async (tenantId, req, reply) => {
    const parsed = MergeTicketInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const res = await mergeTicket(tenantId, (req.params as { id: string }).id, parsed.data.into);
    if (!res.ok) {
      const code = res.reason.endsWith("not_found") ? 404 : 409;
      return reply.code(code).send({ error: res.reason });
    }
    void recordAudit(tenantId, {
      actorId: req.session?.userId ?? null,
      actorName: req.session?.name ?? null,
      action: "ticket.merged",
      entityType: "ticket",
      entityId: (req.params as { id: string }).id,
      meta: { into: parsed.data.into, movedMessages: res.movedMessages },
    });
    return { ok: true, target: res.target, movedMessages: res.movedMessages };
  }));

  // Related tickets (non-destructive symmetric links). List = viewer+; link/unlink = agent+.
  app.get("/tickets/:id/links", tenanted(async (tenantId, req) => ({
    links: await listLinks(tenantId, (req.params as { id: string }).id),
  })));

  app.post("/tickets/:id/links", tenanted(async (tenantId, req, reply) => {
    const parsed = LinkTicketInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const res = await linkTickets(tenantId, (req.params as { id: string }).id, parsed.data.linkedId, parsed.data.relation);
    if (!res.ok) return reply.code(res.reason === "same_ticket" ? 409 : 404).send({ error: res.reason });
    return { ok: true, created: res.created };
  }));

  app.delete("/tickets/:id/links/:linkedId", tenanted(async (tenantId, req, reply) => {
    const p = req.params as { id: string; linkedId: string };
    const ok = await unlinkTickets(tenantId, p.id, p.linkedId);
    if (!ok) return reply.code(404).send({ error: "link_not_found" });
    return { ok: true };
  }));

  // Auto-summarize a ticket's thread (handoff / triage). May invoke the tenant's paid model;
  // degrades to an extractive summary on the rule baseline.
  app.post("/tickets/:id/summarize", tenanted(async (tenantId, req, reply) => {
    const out = await summarizeTicket(tenantId, (req.params as { id: string }).id);
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    return out;
  }));

  // Draft a KB article from a resolved ticket's thread. Returns an unsaved {title, body} draft.
  app.post("/tickets/:id/draft-article", tenanted(async (tenantId, req, reply) => {
    const out = await draftArticleFromTicket(tenantId, (req.params as { id: string }).id);
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    return out;
  }));

  // A single ticket's row (routed /tickets/$id detail page).
  app.get("/tickets/:id", tenanted(async (tenantId, req, reply) => {
    const ticket = await getTicketDetail(tenantId, (req.params as { id: string }).id);
    if (!ticket) return reply.code(404).send({ error: "ticket_not_found" });
    return { ticket: (await withSla(tenantId, [ticket]))[0] };
  }));

  // Patch a ticket's priority / tags / type (deep ticketing). Emits a domain event per changed facet.
  app.patch("/tickets/:id", tenanted(async (tenantId, req, reply) => {
    const body = (req.body ?? {}) as { priority?: string; tags?: unknown; typeId?: unknown };
    const patch: { priority?: TicketPriority; tags?: string[]; typeId?: string | null } = {};
    if (body.priority !== undefined) {
      if (!(TICKET_PRIORITIES as readonly string[]).includes(body.priority)) {
        return reply.code(400).send({ error: "invalid priority" });
      }
      patch.priority = body.priority as TicketPriority;
    }
    if (body.typeId !== undefined) {
      if (body.typeId !== null && typeof body.typeId !== "string") {
        return reply.code(400).send({ error: "typeId must be a string or null" });
      }
      patch.typeId = (body.typeId as string | null) ?? null;
    }
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== "string")) {
        return reply.code(400).send({ error: "tags must be a string array" });
      }
      patch.tags = [...new Set((body.tags as string[]).map((t) => t.trim()).filter(Boolean).map((t) => t.slice(0, 40)))].slice(0, 20);
    }
    try {
      const ticket = await patchTicket(tenantId, (req.params as { id: string }).id, patch);
      if (!ticket) return reply.code(404).send({ error: "ticket_not_found" });
      const tid = ticket.id;
      if (patch.priority !== undefined) emitDomainEvent(tenantId, "ticket.priority_changed", { ticketId: tid, priority: ticket.priority });
      if (patch.tags !== undefined) emitDomainEvent(tenantId, "ticket.tagged", { ticketId: tid, tags: ticket.tags });
      if (patch.typeId !== undefined) emitDomainEvent(tenantId, "ticket.type_changed", { ticketId: tid, typeId: ticket.type_id });
      return { ticket };
    } catch (err) {
      if ((err as { code?: string }).code === "23503") return reply.code(400).send({ error: "invalid type" });
      throw err;
    }
  }));

  // Tenant agents (assignee picker).
  app.get("/users", tenanted(async (tenantId) => ({ users: await listUsers(tenantId) })));

  // Assign / unassign a ticket. The composite FK guarantees the assignee is in this tenant.
  app.post("/tickets/:id/assign", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = AssignInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const out = await assignTicket(tenantId, id, parsed.data.assigneeId);
      if (!out) return reply.code(404).send({ error: "ticket_not_found" });
      emitDomainEvent(tenantId, "ticket.assigned", { ticketId: id, assigneeId: parsed.data.assigneeId });
      // @ping the assignee in the ops mirror (no-op when unassigning or no Discord ID mapped).
      if (parsed.data.assigneeId) void pingSeatInMirror(tenantId, id, parsed.data.assigneeId, "was assigned this ticket in Noola.").catch(() => {});
      return out;
    } catch (e) {
      if ((e as { code?: string }).code === "23503") {
        return reply.code(400).send({ error: "invalid assignee (must be a user in this tenant)" });
      }
      throw e;
    }
  }));

  // Move a ticket into a team lane (teamId=null clears it). autoAssign also round-robins an
  // assignee from the team's members in the same transaction.
  app.post("/tickets/:id/team", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = TicketTeamInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const out = await setTicketTeam(tenantId, id, parsed.data.teamId, parsed.data.autoAssign ?? false);
      if (!out) return reply.code(404).send({ error: "ticket_not_found" });
      if (out.assigneeId && parsed.data.autoAssign) {
        emitDomainEvent(tenantId, "ticket.assigned", { ticketId: id, assigneeId: out.assigneeId });
        void pingSeatInMirror(tenantId, id, out.assigneeId, "was assigned this ticket in Noola.").catch(() => {});
      }
      return out;
    } catch (e) {
      if ((e as { code?: string }).code === "23503") {
        return reply.code(400).send({ error: "invalid team (must be a team in this tenant)" });
      }
      throw e;
    }
  }));

  // Close / reopen — the lifecycle behind the Views. Close indexes the resolved thread as a
  // knowledge source + fires ticket.closed (the survey seed automation delivers CSAT/NPS on match).
  app.post("/tickets/:id/close", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const out = await setTicketStatus(tenantId, id, "closed");
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    void indexResolvedThread(tenantId, id).catch((err) => app.log.warn({ err, ticketId: id }, "index resolved thread failed"));
    // actorName drives the "Resolved by X" notice onTicketClosed posts into the mirror/origin thread.
    emitDomainEvent(tenantId, "ticket.closed", { ticketId: id, actorName: req.session?.name ?? null });
    return out;
  }));

  app.post("/tickets/:id/reopen", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const out = await setTicketStatus(tenantId, id, "open");
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    void unindexThread(id).catch((err) => app.log.warn({ err, ticketId: id }, "unindex thread failed"));
    // No ticket.reopened trigger exists, so the ops-mirror unarchive is requested directly here.
    requestMirrorSync(tenantId, id);
    return out;
  }));

  // Mark as spam — soft-hide the ticket, and (per the request body) block the sender so future inbound
  // is dropped before a ticket/lead is created, and drop the auto-created lead. All reversible via
  // /unspam. Shares markConversationSpam with the Discord 🚫 reaction so both do the exact same thing.
  app.post("/tickets/:id/spam", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = SpamTicketInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const out = await markConversationSpam(tenantId, id, {
      block: parsed.data.block, blockScope: parsed.data.blockScope, dropLead: parsed.data.dropLead,
      actorId: req.session?.userId ?? null,
    });
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    return { ticketId: out.ticketId, spam: true, blocked: out.blocked, leadDropped: out.leadDropped };
  }));

  // Undo — restore the ticket, its lead, and remove the sender block. The full reverse of /spam, so an
  // accidental "Mark as spam" is one click to recover.
  app.post("/tickets/:id/unspam", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const out = await unmarkConversationSpam(tenantId, id);
    if (!out) return reply.code(404).send({ error: "ticket_not_found" });
    return { ticketId: out.ticketId, spam: false };
  }));

  // Ticket participants — teammates pulled into THIS conversation (alongside the one assignee + team
  // lane). Adding one @pings them in the ops mirror when their Discord ID is mapped. Any agent can
  // manage participants (matches assignee/tags/team, which aren't admin-gated).
  app.get("/tickets/:id/participants", tenanted(async (tenantId, req) => {
    const { id } = req.params as { id: string };
    return { participants: await listParticipants(tenantId, id) };
  }));

  app.post("/tickets/:id/participants", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ParticipantInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const out = await addParticipant(tenantId, id, parsed.data.userId);
    if (!out) return reply.code(404).send({ error: "ticket_or_user_not_found" });
    // Ping only on a NEW add (idempotent re-add stays quiet), best-effort off the response path.
    if (out.added) {
      void pingSeatInMirror(tenantId, id, parsed.data.userId, "was added to this ticket in Noola.").catch(() => {});
    }
    return reply.code(201).send({ participant: out.participant });
  }));

  app.delete("/tickets/:id/participants/:userId", tenanted(async (tenantId, req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const gone = await removeParticipant(tenantId, id, userId);
    if (!gone) return reply.code(404).send({ error: "not found" });
    return { ok: true };
  }));

  // Discord ops-mirror state for the context rail: mirrored → deep link; not mirrored → whether
  // it WILL auto-mirror (so the UI doesn't offer a pointless manual push when auto covers it).
  app.get("/tickets/:id/mirror", tenanted(async (tenantId, req) => {
    const id = (req.params as { id: string }).id;
    const mirror = await getTicketMirror(tenantId, id);
    if (mirror) return { mirrored: true, url: mirrorUrl(mirror), hasBinding: true, discordOrigin: false, auto: false };
    const eligibility = await mirrorEligibility(tenantId, id);
    return { mirrored: false, url: null, ...eligibility };
  }));

  // The language that a reply on the ticket is sent in, for the composer's "Will be sent in" note. Null sends it as written.
  app.get("/tickets/:id/reply-language", tenanted(async (tenantId, req) => {
    const id = (req.params as { id: string }).id;
    return { language: await outboundLanguage(tenantId, id).catch(() => null) };
  }));

  // Delivery reports, read receipts and auto-replies about the conversation, shown as one-line events in the thread.
  app.get("/tickets/:id/mail-reports", tenanted(async (tenantId, req) => {
    const id = (req.params as { id: string }).id;
    const r = await withTenant(tenantId, (c) =>
      c.query(
        `SELECT * FROM (
           SELECT id, message_id, kind, recipient, reporter, detail, created_at FROM mail_reports
            WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 200) newest
          ORDER BY created_at`,
        [id],
      ),
    ).catch(() => ({ rows: [] }));
    return { reports: r.rows };
  }));

  // Manual "Push to Discord" — mirror this ticket regardless of the binding filter.
  app.post("/tickets/:id/mirror", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { bindingId?: string };
    const res = await pushTicketToDiscord(tenantId, id, body.bindingId ?? null);
    if (!res.mirror) return reply.code(409).send({ error: res.reason ?? "mirror_failed" });
    return { mirrored: true, url: mirrorUrl(res.mirror) };
  }));

  app.get("/tickets/:id/messages", tenanted(async (tenantId, req) => {
    const { id } = req.params as { id: string };
    const [messages, byMsg, replyChannels, supportAddr, replyAddr] = await Promise.all([
      withTenant(tenantId, async (c) => {
        const r = await c.query(
          `SELECT m.id, m.ticket_id, m.author_type, m.author_kind, m.body, COALESCE(m.auto, false) AS auto,
                  m.meta, m.channel_type, m.created_at, m.seen_at,
                  m.delivery_status, m.delivered_at, m.bounced_at, m.bounce_kind, m.complained_at, m.opened_at,
                  COALESCE((SELECT u.name FROM users u WHERE u.tenant_id = m.tenant_id AND u.id = m.author_id),
                           m.author_external_name) AS author_name,
                  COALESCE((SELECT u.avatar_url FROM users u WHERE u.tenant_id = m.tenant_id AND u.id = m.author_id),
                           m.author_external_avatar_url) AS author_avatar_url
             FROM messages m WHERE m.ticket_id = $1 AND m.deleted_at IS NULL ORDER BY m.created_at ASC`,
          [id],
        );
        return r.rows as Array<{ id: string }>;
      }),
      attachmentsForTicket(tenantId, id),
      getReplyChannels(tenantId, id),
      tenantSupportAddress(tenantId),
      tenantReplyAddress(tenantId),
    ]);
    // Hydrate each message with its claimed attachments (thread render + download links). `channels`
    // powers the composer's channel picker (the contact's reachable channels; `current` = default).
    // `emailCc` = the other recipients on the customer's latest email — the reply-all default.
    const lastEmailMeta = [...messages].reverse()
      .find((m) => (m as { author_type?: string; channel_type?: string }).author_type === "customer"
        && (m as { channel_type?: string }).channel_type === "email") as { meta?: { cc?: string[] } } | undefined;
    // Strip our OWN inbound/support addresses from the reply-all seed — the customer emailed TO
    // support@, so it rides in on the cc list, and CC-ing it back forwards the reply into Inbound
    // Parse (a self-loop / duplicate ticket). Filter here, at the read chokepoint, so it covers every
    // inbound provider AND already-landed tickets — not just newly parsed mail.
    const rawCc = Array.isArray(lastEmailMeta?.meta?.cc) ? lastEmailMeta.meta.cc : [];
    return {
      // Drop the heavy raw snapshot + quoted trailer from the list payload — they'd bloat every
      // thread load. Ship a light `has_original` flag; the dialog lazy-fetches the body via
      // GET /tickets/:id/messages/:messageId/original.
      messages: messages.map((m) => {
        const meta = (m as { meta?: Record<string, unknown> | null }).meta ?? null;
        const hasOriginal = !!(meta && (meta.raw || meta.quoted));
        const lightMeta = meta ? (({ raw: _r, quoted: _q, ...rest }) => rest)(meta) : meta;
        return { ...m, meta: lightMeta, has_original: hasOriginal, attachments: byMsg.get(m.id) ?? [] };
      }),
      channels: replyChannels,
      emailCc: stripOwnCcAddresses(rawCc, supportAddr, replyAddr),
    };
  }));

  // "View original" — the untouched inbound snapshot (original plaintext + HTML + curated headers)
  // and the stripped quote trailer, stashed on the message meta at ingest. Lazy-fetched by the
  // thread's "Show original" dialog so the heavy HTML never rides the messages list.
  app.get("/tickets/:id/messages/:messageId/original", tenanted(async (tenantId, req, reply) => {
    const { id, messageId } = req.params as { id: string; messageId: string };
    const row = await withTenant(tenantId, (c) =>
      c.query(
        "SELECT meta FROM messages WHERE ticket_id = $1 AND id = $2 AND deleted_at IS NULL",
        [id, messageId],
      ),
    );
    const meta = row.rows[0]?.meta as
      | { raw?: { text?: string; html?: string; headers?: Record<string, string> }; quoted?: string }
      | undefined;
    if (!meta || (!meta.raw && !meta.quoted)) return reply.code(404).send({ error: "no_original" });
    return {
      text: meta.raw?.text ?? null,
      html: meta.raw?.html ?? null,
      headers: meta.raw?.headers ?? null,
      quoted: meta.quoted ?? null,
    };
  }));

  // Agent reply to a ticket — persists the message, emits the outbox event (so the inbox updates
  // live for every agent), and posts back to the ticket's origin channel when it's external.
  app.post("/tickets/:id/reply", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ReplyInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const author = { userId: req.session?.userId ?? null, name: req.session?.name ?? null, email: req.session?.email ?? null };
    const delay = parsed.data.sendNow ? 0 : await getSendDelay(tenantId);
    if (delay > 0) {
      const scheduled = await scheduleReply(
        tenantId,
        {
          ticketId: id,
          body: parsed.data.body,
          request: { attachmentIds: parsed.data.attachmentIds, channel: parsed.data.channel ?? null, cc: parsed.data.cc, translate: parsed.data.translate },
          author,
          clientMessageId: parsed.data.clientMessageId ?? null,
        },
        delay,
      );
      return reply.code(202).send({ ticketId: id, scheduledReplyId: scheduled.id, sendAt: scheduled.sendAt });
    }
    const sent = await sendAgentReply(
      tenantId,
      {
        ticketId: id,
        body: parsed.data.body,
        attachmentIds: parsed.data.attachmentIds,
        channel: parsed.data.channel ?? null,
        cc: parsed.data.cc,
        // Idempotency: a client-supplied token collapses a double-submit / transport retry to one message.
        idempotencyKey: parsed.data.clientMessageId ? `reply:${parsed.data.clientMessageId}` : null,
        author,
        translate: parsed.data.translate,
      },
      app.log,
    );
    if (sent.replay) {
      return reply.code(200).send({ ticketId: sent.ticketId, messageId: sent.messageId, delivered: true, replay: true });
    }
    return reply.code(201).send({
      ticketId: sent.ticketId,
      messageId: sent.messageId,
      delivered: sent.delivered,
      queued: sent.queued,
    });
  }));

  // Start a NEW outbound conversation with a single contact (Intercom "new message"). Unlike a
  // broadcast (fire-and-forget mass send), a one-to-one is a deliberate conversation the agent chose to
  // open — so it becomes a real, inbox-visible ticket right away, with the agent's opening message and
  // whose_turn on the customer. Delivery reuses the reply seam (email today), and because the send
  // carries the ticket's `+t.` Reply-To, the contact's reply threads straight back into this ticket.
  app.post("/tickets/outbound", tenanted(async (tenantId, req, reply) => {
    const parsed = OutboundConversationInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { contactId, subject, body, clientMessageId } = parsed.data;

    // Idempotency: a retried submit (double-click, transport retry) must not open a second conversation
    // or fire a second send. The opening message carries `outbound:<token>`; if it already exists, the
    // first attempt won already — return its ticket without creating or dispatching anything again.
    if (clientMessageId) {
      const dup = await withTenant(tenantId, (c) =>
        c.query("SELECT ticket_id FROM messages WHERE idempotency_key = $1 LIMIT 1", [`outbound:${clientMessageId}`]),
      );
      if (dup.rowCount) return reply.code(200).send({ ticketId: dup.rows[0].ticket_id, replay: true });
    }

    // Resolve the contact + pick the delivery channel. In-app (widget) is preferred when the contact is
    // reachable in the messenger — a proactive conversation lands right in their widget (Intercom
    // parity), surfaced by the widget's own server-conversation sync on their next load; their reply
    // threads straight back. Otherwise fall back to email. An explicit `channel` overrides the auto
    // choice. A contact with neither an email nor a widget presence is unreachable.
    const co = await withTenant(tenantId, async (c) => {
      const r = await c.query("SELECT email FROM contacts WHERE id = $1", [contactId]);
      if (!r.rowCount) return null;
      const w = await c.query(
        "SELECT 1 FROM tickets WHERE contact_id = $1 AND channel_type = 'widget' LIMIT 1",
        [contactId],
      );
      return { email: ((r.rows[0].email as string | null) ?? "").trim().toLowerCase(), widgetReachable: (w.rowCount ?? 0) > 0 };
    });
    if (!co) return reply.code(404).send({ error: "contact_not_found" });
    const { email, widgetReachable } = co;
    const wanted = parsed.data.channel;
    const channelType =
      wanted === "widget" || wanted === "email"
        ? wanted
        : widgetReachable
          ? "widget"
          : "email";
    if (channelType === "email" && !email) {
      return reply.code(422).send({ error: "contact_unreachable", detail: "contact has no e-mail address" });
    }

    // A widget conversation is keyed by a generated conversation handle (external_channel_id); the
    // widget discovers it via /public/conversations by contact and pops it on next load. It's a human
    // (not AI) conversation, so the assistant is muted. Email is keyed to the address so a reply unifies
    // back. whose_turn moves to the customer via the ingest automation below.
    const isWidget = channelType === "widget";
    const externalId = isWidget ? randomUUID() : email;
    const t = await withTenant(tenantId, (c) =>
      c.query(
        `INSERT INTO tickets (tenant_id, subject, channel_type, external_channel_id, contact_id, support_mode, assistant_enabled)
         VALUES (current_tenant(), $1, $2, $3, $4, 'staffed', $5) RETURNING id`,
        [subject, channelType, externalId, contactId, !isWidget],
      ),
    );
    const ticketId = t.rows[0].id as string;

    // Persist the agent's opening message + outbox event (inbox updates live for every agent).
    const result = await ingestInbound({
      tenantId,
      ticketId,
      body,
      authorType: "agent",
      authorId: req.session?.userId ?? null,
      channelType,
      externalChannelId: externalId,
      subject,
      idempotencyKey: clientMessageId ? `outbound:${clientMessageId}` : null,
    });

    // The widget has no outbound driver — the message simply lands in the conversation and the visitor's
    // widget surfaces it on its next server-sync (no dispatch, no delivery head). Email dispatches over
    // the channel registry; passing the ticket id stamps the `+t.` Reply-To so the reply threads back.
    let delivered = true;
    if (!isWidget) {
      const driver = getChannelDriver("email");
      const out = driver?.dispatch
        ? await driver.dispatch(
            { tenantId, channelType: "email", externalChannelId: email, subject, ticketId },
            body,
            { agentName: req.session?.name ?? null, agentEmail: req.session?.email ?? null, seenMessageId: result.messageId },
          )
        : { delivered: false as boolean, reason: "no-driver" };
      delivered = out.delivered;
      if (!out.delivered) {
        app.log.warn({ ticketId, reason: (out as { reason?: string }).reason }, "outbound conversation not delivered");
      }
      // Email delivery tracking (0114): stamp the provider Message-ID + initial head so the thread shows
      // send confidence immediately; a provider webhook later advances sent → delivered / bounced.
      await withTenant(tenantId, (c) =>
        c.query("UPDATE messages SET provider_message_id = $2, delivery_status = $3 WHERE id = $1", [
          result.messageId,
          (out as { providerMessageId?: string }).providerMessageId ?? null,
          out.delivered ? "sent" : "failed",
        ]),
      ).catch((err) => app.log.warn({ err, ticketId }, "delivery status stamp failed"));
    }

    return reply.code(201).send({ ticketId, messageId: result.messageId, delivered, channel: channelType });
  }));

  // Copilot: a retrieval-augmented suggested reply for a ticket. Retrieves the tenant's KB +
  // document passages relevant to the latest customer message and drafts a grounded, cited reply
  // (through the model seam). The agent reviews and sends — this endpoint never sends anything.
  app.post("/tickets/:id/suggest", tenanted(async (tenantId, req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await suggestReply(tenantId, id);
    } catch (err) {
      app.log.error({ err, ticketId: id }, "suggest failed");
      return reply.code(502).send({ error: "suggestion unavailable" });
    }
  }));
}
