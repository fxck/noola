// SQL that the ticket list, the SLA reports and the breach detector share.
// It imports nothing, so tickets.ts can use it at load time despite the sla.ts -> automations.ts -> tickets.ts cycle.

// Each turn change in a ticket's messages: the first message, and every message whose author type differs from the one before.
const TURN_CHANGES_SQL = `SELECT turn.side, turn.at, lead(turn.at) OVER (ORDER BY turn.at) AS until
    FROM (SELECT m.author_type AS side, m.created_at AS at, lag(m.author_type) OVER (ORDER BY m.created_at, m.id) AS prev
            FROM messages m WHERE m.tenant_id = t.tenant_id AND m.ticket_id = t.id) turn
   WHERE turn.prev IS DISTINCT FROM turn.side`;

/**
 * The times that the ticket `t` waited on the customer, as rows of `at` and `until`.
 * A wait starts at a reply from the team or the AI and ends at the customer's next message, or has no end yet.
 */
export const SLA_PAUSE_ROWS_SQL = `SELECT w.at, w.until FROM (${TURN_CHANGES_SQL}) w WHERE w.side = 'agent'`;

/** SLA_PAUSE_ROWS_SQL as the JSON array that SlaTicketInput.sla_pauses expects. */
export const SLA_PAUSES_SQL = `(SELECT json_agg(json_build_array(p.at, p.until) ORDER BY p.at) FROM (${SLA_PAUSE_ROWS_SQL}) p)`;
