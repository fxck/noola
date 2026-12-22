-- Companies that repeat one with an external_id. The import left "Company ID" only in the attributes, and 0055 and 0115 added empty ones by name.
-- A company with a domain, a plan, custom values or a linked channel account is never touched.
CREATE TEMP TABLE bare_companies ON COMMIT DROP AS
SELECT c.tenant_id, c.id, c.name, c.attributes
  FROM companies c
 WHERE c.external_id IS NULL AND c.synced_at IS NULL AND c.domain = '' AND c.plan = ''
   AND NOT EXISTS (SELECT 1 FROM company_custom_values v WHERE v.tenant_id = c.tenant_id AND v.company_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM slack_channel_accounts s WHERE s.tenant_id = c.tenant_id AND s.company_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM discord_channel_accounts d WHERE d.tenant_id = c.tenant_id AND d.company_id = c.id);

CREATE TEMP TABLE imported_twins ON COMMIT DROP AS
SELECT b.tenant_id, b.id AS old_id, s.id AS new_id, s.name AS new_name
  FROM bare_companies b
  JOIN companies s ON s.tenant_id = b.tenant_id AND s.external_id = b.attributes->>'Company ID' AND s.synced_at IS NOT NULL;

-- The sync decides the memberships of a live synced person, so an old extra membership of theirs is dropped. Everyone else's moves.
INSERT INTO contact_companies (tenant_id, contact_id, company_id, is_primary, role, source, created_at, joined_at)
SELECT DISTINCT ON (cc.tenant_id, cc.contact_id, t.new_id)
       cc.tenant_id, cc.contact_id, t.new_id, false, cc.role, 'manual', cc.created_at, cc.joined_at
  FROM contact_companies cc
  JOIN imported_twins t ON t.tenant_id = cc.tenant_id AND t.old_id = cc.company_id
  JOIN contacts ct ON ct.tenant_id = cc.tenant_id AND ct.id = cc.contact_id
 WHERE cc.is_primary OR ct.synced_at IS NULL OR ct.sync_removed_at IS NOT NULL
 ORDER BY cc.tenant_id, cc.contact_id, t.new_id, cc.created_at
ON CONFLICT (tenant_id, contact_id, company_id) DO NOTHING;

CREATE TEMP TABLE moved_primaries ON COMMIT DROP AS
SELECT cc.tenant_id, cc.contact_id, t.new_id
  FROM contact_companies cc JOIN imported_twins t ON t.tenant_id = cc.tenant_id AND t.old_id = cc.company_id
 WHERE cc.is_primary;

UPDATE contact_companies cc SET is_primary = false
  FROM imported_twins t
 WHERE cc.tenant_id = t.tenant_id AND cc.company_id = t.old_id AND cc.is_primary;
UPDATE contact_companies cc SET is_primary = true
  FROM moved_primaries m
 WHERE cc.tenant_id = m.tenant_id AND cc.contact_id = m.contact_id AND cc.company_id = m.new_id;
-- This has to happen before the delete: contacts_company_fk would null the contact's tenant_id too.
UPDATE contacts ct SET company_id = t.new_id, company = t.new_name
  FROM imported_twins t
 WHERE ct.tenant_id = t.tenant_id AND ct.company_id = t.old_id;

DELETE FROM companies c USING imported_twins t WHERE c.tenant_id = t.tenant_id AND c.id = t.old_id;

DELETE FROM companies c USING bare_companies b
 WHERE c.tenant_id = b.tenant_id AND c.id = b.id AND b.attributes = '{}'
   AND NOT EXISTS (SELECT 1 FROM contact_companies cc WHERE cc.tenant_id = b.tenant_id AND cc.company_id = b.id)
   AND NOT EXISTS (SELECT 1 FROM contacts ct WHERE ct.tenant_id = b.tenant_id AND ct.company_id = b.id)
   AND EXISTS (SELECT 1 FROM companies s WHERE s.tenant_id = b.tenant_id AND s.external_id IS NOT NULL AND lower(s.name) = lower(b.name));

-- "Monthly Spend" and "Company ID" together identify the import. The last two statements remove "Monthly Spend", so a row is changed only once.

-- An imported company that is still without an external_id isn't in the sync, so it's a former client.
-- With its id in external_id, a later sync finds it again.
UPDATE companies c SET external_id = c.attributes->>'Company ID', sync_removed_at = now()
 WHERE c.external_id IS NULL AND c.synced_at IS NULL
   AND c.attributes ?& ARRAY['Monthly Spend', 'Company ID'] AND c.attributes->>'Company ID' <> ''
   AND NOT EXISTS (SELECT 1 FROM companies o WHERE o.tenant_id = c.tenant_id AND o.external_id = c.attributes->>'Company ID')
   AND NOT EXISTS (SELECT 1 FROM companies o WHERE o.tenant_id = c.tenant_id AND o.external_id IS NULL AND o.id < c.id
                      AND o.attributes->>'Company ID' = c.attributes->>'Company ID')
   AND EXISTS (SELECT 1 FROM companies s WHERE s.tenant_id = c.tenant_id AND s.synced_at IS NOT NULL);

-- An imported user that the sync doesn't know is a former user. One who was around lately can be an internal user, which the sync leaves out.
UPDATE contacts c SET sync_removed_at = now()
 WHERE c.external_id IS NOT NULL AND c.synced_at IS NULL AND c.sync_removed_at IS NULL
   AND c.attributes ?& ARRAY['Monthly Spend', 'Company ID']
   AND COALESCE(c.last_seen_at, c.created_at) < now() - interval '90 days'
   AND EXISTS (SELECT 1 FROM companies s WHERE s.tenant_id = c.tenant_id AND s.synced_at IS NOT NULL);

-- Imported numbers that the account sync replaces. "Company ID" goes only when a company has that id as its external_id.
UPDATE contacts c
   SET attributes = c.attributes - ARRAY['Monthly Spend', 'People', 'services_count', 'services_num', 'services_types', 'projects_count', 'projects_num']
                    - CASE WHEN EXISTS (SELECT 1 FROM companies o WHERE o.tenant_id = c.tenant_id AND o.external_id = c.attributes->>'Company ID')
                           THEN 'Company ID' ELSE '' END
 WHERE c.attributes ?& ARRAY['Monthly Spend', 'Company ID']
   AND EXISTS (SELECT 1 FROM companies s WHERE s.tenant_id = c.tenant_id AND s.synced_at IS NOT NULL);
UPDATE companies c
   SET attributes = c.attributes - ARRAY['Monthly Spend', 'People', 'services_count', 'services_types', 'projects_count']
                    - CASE WHEN EXISTS (SELECT 1 FROM companies o WHERE o.tenant_id = c.tenant_id AND o.external_id = c.attributes->>'Company ID')
                           THEN 'Company ID' ELSE '' END
 WHERE c.attributes ?& ARRAY['Monthly Spend', 'Company ID']
   AND EXISTS (SELECT 1 FROM companies s WHERE s.tenant_id = c.tenant_id AND s.synced_at IS NOT NULL);
