-- A workspace's model providers, each with its own key, and the provider, model and thinking level that each AI job runs on.
-- A job without a row uses another job's settings: translation uses search, and search and general use answers.
-- Without an answers row the workspace runs on the built-in assistant.

CREATE TABLE IF NOT EXISTS model_providers (
  tenant_id   uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  kind        text NOT NULL,
  label       text NOT NULL,
  endpoint    text,
  key_cipher  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT model_providers_kind_ck CHECK (kind IN ('anthropic', 'openai', 'google', 'custom'))
);

CREATE TABLE IF NOT EXISTS model_jobs (
  tenant_id    uuid NOT NULL,
  job          text NOT NULL,
  provider_id  uuid NOT NULL,
  model        text NOT NULL,
  effort       text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job),
  CONSTRAINT model_jobs_job_ck CHECK (job IN ('answers', 'search', 'general', 'translation')),
  -- A provider that a job uses cannot be removed.
  CONSTRAINT model_jobs_provider_fk FOREIGN KEY (tenant_id, provider_id) REFERENCES model_providers (tenant_id, id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON model_providers, model_jobs TO app_user;

ALTER TABLE model_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_providers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS model_providers_isolation ON model_providers;
CREATE POLICY model_providers_isolation ON model_providers
  USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());

ALTER TABLE model_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS model_jobs_isolation ON model_jobs;
CREATE POLICY model_jobs_isolation ON model_jobs
  USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());

-- The single provider of model_config becomes the workspace's first provider, and its job settings become job rows.
-- model_config stays for containers of the previous release during a deploy or a rollback, and moved_at marks the rows already moved.
ALTER TABLE model_config ADD COLUMN IF NOT EXISTS moved_at timestamptz;

DO $$
BEGIN
  CREATE TEMP TABLE moved_providers ON COMMIT DROP AS
    SELECT tenant_id, gen_random_uuid() AS id, provider, endpoint, model, key_cipher,
           effort, search_model, search_effort, general_model, general_effort
      FROM model_config
     WHERE moved_at IS NULL AND provider <> 'managed' AND key_cipher IS NOT NULL AND model IS NOT NULL AND model <> ''
       -- After a rollback, a tenant that already moved keeps its new settings.
       AND NOT EXISTS (SELECT 1 FROM model_providers p WHERE p.tenant_id = model_config.tenant_id);

  INSERT INTO model_providers (tenant_id, id, kind, label, endpoint, key_cipher)
    SELECT tenant_id, id, provider,
           CASE provider WHEN 'anthropic' THEN 'Anthropic' WHEN 'openai' THEN 'OpenAI' ELSE 'Custom' END,
           endpoint, key_cipher
      FROM moved_providers;

  INSERT INTO model_jobs (tenant_id, job, provider_id, model, effort)
    SELECT tenant_id, 'answers', id, model, effort FROM moved_providers;
  -- A job with only a level of its own ran the answers model at that level.
  INSERT INTO model_jobs (tenant_id, job, provider_id, model, effort)
    SELECT tenant_id, 'search', id, COALESCE(search_model, model), search_effort
      FROM moved_providers WHERE search_model IS NOT NULL OR search_effort IS NOT NULL;
  INSERT INTO model_jobs (tenant_id, job, provider_id, model, effort)
    SELECT tenant_id, 'general', id, COALESCE(general_model, model), general_effort
      FROM moved_providers WHERE general_model IS NOT NULL OR general_effort IS NOT NULL;

  UPDATE model_config SET moved_at = now() WHERE moved_at IS NULL;
END $$;
