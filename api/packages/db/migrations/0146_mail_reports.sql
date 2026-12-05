-- Automated emails about a conversation: delivery reports, read receipts and auto-replies.
-- Each shows as a one-line event on its ticket instead of a customer message.
-- message_id is the reply that a report is about, when Noola sent it.
CREATE TABLE IF NOT EXISTS mail_reports (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  ticket_id         uuid NOT NULL,
  message_id        uuid,
  kind              text NOT NULL,
  recipient         text,
  reporter          text,
  detail            text,
  email_message_id  text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT mail_reports_kind_ck CHECK (kind IN ('delivered', 'delayed', 'failed', 'unknown', 'read', 'auto_reply')),
  CONSTRAINT mail_reports_ticket_fk FOREIGN KEY (tenant_id, ticket_id) REFERENCES tickets (tenant_id, id) ON DELETE CASCADE
);

-- A report that arrives twice is stored once.
CREATE UNIQUE INDEX IF NOT EXISTS mail_reports_email_uidx ON mail_reports (tenant_id, email_message_id);
CREATE INDEX IF NOT EXISTS mail_reports_ticket_idx ON mail_reports (tenant_id, ticket_id, created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON mail_reports TO app_user;
ALTER TABLE mail_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mail_reports_isolation ON mail_reports;
CREATE POLICY mail_reports_isolation ON mail_reports
  USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
