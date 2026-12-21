-- The rider table as nammayatri's migration creates it (Backend/dev/ddl-migrations/rider-app/1601-voice-assistant-prompt.sql), for prompts.rs's database test.
CREATE SCHEMA IF NOT EXISTS atlas_app;
CREATE TABLE IF NOT EXISTS atlas_app.voice_assistant_prompt (
  id character(36) PRIMARY KEY,
  merchant_operating_city_id character(36), -- NULL: the default for every city
  version integer NOT NULL,
  -- What the app is, its screens and how to reach them, common flows and rules, in place of the
  -- description built into the app. {appName}, {currency} and {language} are filled from the app.
  app_context text,
  -- Our rules for every session (how briefly to speak, read only what is on screen…).
  instructions text,
  -- app_context is only used for apps at least this new (e.g. '3.6.0'): it may describe screens
  -- older apps don't have. NULL: every app.
  min_app_version text,
  is_active boolean NOT NULL DEFAULT false,
  created_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_assistant_prompt_city_version
  ON atlas_app.voice_assistant_prompt (COALESCE(merchant_operating_city_id, ''), version);

-- At most one active row per city and minimum app version (and per minimum for the default).
CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_assistant_prompt_one_active
  ON atlas_app.voice_assistant_prompt (COALESCE(merchant_operating_city_id, ''), COALESCE(min_app_version, ''))
  WHERE is_active;
