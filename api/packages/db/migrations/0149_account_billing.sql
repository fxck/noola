-- Payments of a synced client. All of them are null until the system of record sends billing, so top_up_count IS NULL means unknown.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS first_top_up_at timestamptz;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS last_top_up_at timestamptz;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS top_up_count integer;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS total_top_up numeric(14,2);
-- When the client last used paid credit, promo credit doesn't count.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS last_spend_at timestamptz;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_top_up boolean;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS credit numeric(14,2);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS promo_credit numeric(14,2);

-- Signup in the system of record. created_at is when Noola first saw the row.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS registered_at timestamptz;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_source text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS registered_at timestamptz;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS email_verified boolean;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS signup_app text;

-- When the system of record first reported the ban, null while active.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS banned_at timestamptz;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS banned_at timestamptz;

-- The contact that this one's e-mail moved to, when somebody signed up again with it and hadn't verified it yet.
-- Opt-outs through this contact's old links reach that one too. No foreign key: it would null tenant_id on delete.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS email_moved_to uuid;
CREATE INDEX IF NOT EXISTS contacts_email_moved_to_idx ON contacts (tenant_id, email_moved_to) WHERE email_moved_to IS NOT NULL;
