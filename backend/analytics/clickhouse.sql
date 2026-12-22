CREATE DATABASE IF NOT EXISTS voice_assistant;

CREATE TABLE IF NOT EXISTS voice_assistant.sessions
(
    event_id           String,
    started_at         DateTime('UTC'),
    rider_id           String,
    app                LowCardinality(String),            -- rider or driver
    city_id            String,                            -- merchant_operating_city_id; empty if unknown
    app_version        LowCardinality(String),            -- from the app's <app-vars>; empty if not sent
    context            LowCardinality(String),            -- app context from: City, Default, App or Unmarked
    model              LowCardinality(String),
    end_reason         LowCardinality(String),
    duration_ms        UInt32,
    first_audio_ms     Nullable(UInt32),
    user_turns         UInt16,
    responses          UInt16,
    tool_calls         UInt16,
    errors             UInt16,
    last_error         String,
    model_close_code   Nullable(UInt16),
    model_close_reason String,
    -- What was said (only with STORE_TRANSCRIPTS=true, else ''): a JSON array of {at_ms, role, text},
    -- roles user, user_text, assistant, tool_call, tool_result. Riders' words: cleared after 30 days.
    conversation       String CODEC(ZSTD(3)) TTL started_at + INTERVAL 30 DAY
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(started_at)
ORDER BY (started_at, event_id)
TTL started_at + INTERVAL 180 DAY;

