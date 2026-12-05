-- The messages of one ticket in order, which the ticket list, the SLA clock and the reports read for every ticket row.
CREATE INDEX IF NOT EXISTS messages_ticket_created_idx ON messages (tenant_id, ticket_id, created_at);
