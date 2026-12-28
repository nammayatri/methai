CREATE DATABASE IF NOT EXISTS voice_assistant;

-- One table per app: rider sessions from the rider app, driver sessions from the driver app.
CREATE TABLE IF NOT EXISTS voice_assistant.rider_sessions
(
    id                 String,
    started_at         DateTime('UTC'),
    rider_id           String,
    city_id            String,                            -- merchant_operating_city_id, empty if unknown
    app_version        LowCardinality(String),            -- from the app's <app-vars>, empty if not sent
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
    model_session_id   String,                            -- the model provider's id for the session, to look it up on their side
    -- The person's places the model was sent (only with STORE_TRANSCRIPTS=true, else ''): a JSON array of
    -- {id, name, label}. Cleared after 30 days.
    past_locations     String CODEC(ZSTD(3)) TTL started_at + INTERVAL 30 DAY,
    -- What was said (only with STORE_TRANSCRIPTS=true, else ''): a JSON array of {at_ms, role, text},
    -- roles user, user_text, assistant, tool_call, tool_result. Riders' words: cleared after 30 days.
    conversation       String CODEC(ZSTD(3)) TTL started_at + INTERVAL 30 DAY
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(started_at)
ORDER BY (started_at, id)
TTL started_at + INTERVAL 180 DAY;

CREATE TABLE IF NOT EXISTS voice_assistant.driver_sessions
(
    id                 String,
    started_at         DateTime('UTC'),
    driver_id          String,
    city_id            String,                            -- merchant_operating_city_id, empty if unknown
    app_version        LowCardinality(String),            -- from the app's <app-vars>, empty if not sent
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
    model_session_id   String,                            -- the model provider's id for the session, to look it up on their side
    -- The person's places the model was sent (only with STORE_TRANSCRIPTS=true, else ''): a JSON array of
    -- {id, name, label}. Cleared after 30 days.
    past_locations     String CODEC(ZSTD(3)) TTL started_at + INTERVAL 30 DAY,
    -- What was said (only with STORE_TRANSCRIPTS=true, else ''): a JSON array of {at_ms, role, text},
    -- roles user, user_text, assistant, tool_call, tool_result. Drivers' words: cleared after 30 days.
    conversation       String CODEC(ZSTD(3)) TTL started_at + INTERVAL 30 DAY
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(started_at)
ORDER BY (started_at, id)
TTL started_at + INTERVAL 180 DAY;

-- Reads voice-assistant-rider-sessions from Kafka (the backend's pattern: a Kafka-engine queue table and a view that copies
-- each message into voice_assistant.rider_sessions). Set <kafka brokers> to the cluster's broker IPs.
CREATE TABLE IF NOT EXISTS voice_assistant.rider_sessions_queue
(
    id                 String,
    started_at         DateTime('UTC'),
    rider_id           String,
    city_id            String,
    app_version        LowCardinality(String),
    context            LowCardinality(String),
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
    model_session_id   String,
    past_locations     String,
    conversation       String
)
ENGINE = Kafka
SETTINGS kafka_broker_list = '<kafka brokers>',
         kafka_topic_list = 'voice-assistant-rider-sessions',
         kafka_group_name = 'voice-assistant-rider-sessions-ckh-consumer',
         kafka_format = 'JSONEachRow',
         kafka_skip_broken_messages = 100;

CREATE MATERIALIZED VIEW IF NOT EXISTS voice_assistant.rider_sessions_mv TO voice_assistant.rider_sessions
AS SELECT * FROM voice_assistant.rider_sessions_queue;

-- Reads voice-assistant-driver-sessions from Kafka (the backend's pattern: a Kafka-engine queue table and a view that copies
-- each message into voice_assistant.driver_sessions). Set <kafka brokers> to the cluster's broker IPs.
CREATE TABLE IF NOT EXISTS voice_assistant.driver_sessions_queue
(
    id                 String,
    started_at         DateTime('UTC'),
    driver_id          String,
    city_id            String,
    app_version        LowCardinality(String),
    context            LowCardinality(String),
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
    model_session_id   String,
    past_locations     String,
    conversation       String
)
ENGINE = Kafka
SETTINGS kafka_broker_list = '<kafka brokers>',
         kafka_topic_list = 'voice-assistant-driver-sessions',
         kafka_group_name = 'voice-assistant-driver-sessions-ckh-consumer',
         kafka_format = 'JSONEachRow',
         kafka_skip_broken_messages = 100;

CREATE MATERIALIZED VIEW IF NOT EXISTS voice_assistant.driver_sessions_mv TO voice_assistant.driver_sessions
AS SELECT * FROM voice_assistant.driver_sessions_queue;
