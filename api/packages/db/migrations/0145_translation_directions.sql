-- The languages the team reads, besides the workspace language, and separate switches for translating
-- customer messages for the team and the team's replies for the customer.
-- The old single switch fills both, once, when the columns are added. Every deploy runs this file again.
-- auto_translate stays, unused, so containers of the previous release keep working during a deploy.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'translation_settings' AND column_name = 'translate_inbound') THEN
    RETURN;
  END IF;
  ALTER TABLE translation_settings
    ADD COLUMN team_locales text[] NOT NULL DEFAULT '{}',
    ADD COLUMN translate_inbound boolean NOT NULL DEFAULT false,
    ADD COLUMN translate_outbound boolean NOT NULL DEFAULT false;
  UPDATE translation_settings SET translate_inbound = auto_translate, translate_outbound = auto_translate;
END $$;
