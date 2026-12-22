-- What a person may do in a synced client, e.g. view_finances. The sync sends it with the role.
ALTER TABLE contact_companies ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{}';
