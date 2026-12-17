-- The rider table as nammayatri's migration creates it (Backend/dev/ddl-migrations/rider-app/1601-voice-assistant-prompt.sql), for prompts.rs's database test.
CREATE SCHEMA IF NOT EXISTS atlas_app;
CREATE TABLE IF NOT EXISTS atlas_app.voice_assistant_prompt (
  id character(36) PRIMARY KEY,
  merchant_operating_city_id character(36), -- NULL: the default for every city
  version integer NOT NULL,
  instructions text NOT NULL,
  is_active boolean NOT NULL DEFAULT false,
  created_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_assistant_prompt_city_version
  ON atlas_app.voice_assistant_prompt (COALESCE(merchant_operating_city_id, ''), version);

CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_assistant_prompt_one_active
  ON atlas_app.voice_assistant_prompt (COALESCE(merchant_operating_city_id, ''))
  WHERE is_active;
