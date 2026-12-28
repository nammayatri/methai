# Voice assistant backend

Lives in `methai/backend`; the library is at the repo root.

Backend for the rider and driver apps' voice assistant, in Rust (axum + tokio). The apps send each
agent step here instead of to the model: the service checks the app login, applies a per-user rate
limit, adds the Grid key and relays the request, so **the key never ships in an app**.

The phone listens and speaks (its own speech recognition and voice); only the thinking goes through
here.

| Route | Does |
|---|---|
| `GET /health` | `ok` (no login needed) |
| `GET /models` | the realtime models allowed (`REALTIME_MODELS`), and whether the Grid key is set |
| `GET /realtime` (WebSocket) | one speech-to-speech session, `?model=<model>`: frames relayed both ways to Grid's `/realtime` (OpenAI Realtime, beta events) with our key. Login and per-user limits as for `/chat`, checked once when the socket opens |
| `POST /chat` | one agent step: an OpenAI chat-completions body (`model`, `messages` with the screen, `tools`) in, the model's answer (a reply or `tool_calls`) out, unchanged |

## Models

Every model is on Grid, behind the same OpenAI chat-completions API: the app picks it with `model` in
the body, and the service passes it to Grid as is, so switching model is a change in the app's settings
only. `/realtime` always opens the first model in `REALTIME_MODELS` (a `model` from the app is ignored), so
switching the voice model is a config change with no app release. Another provider would go in
`providers/llm/<name>.rs`, picked in `providers/llm/mod.rs`.

## Files

Laid out like Namma Yatri's location-tracking-service: a Cargo workspace with the service under
`crates/`, and everything that isn't compiled (Postman collection, benchmark, env example) at the
top.

```
Cargo.toml             workspace (members: crates/*), release profile
rustfmt.toml           formatting (cargo fmt)
.env.example           template of every setting
crates/voice_assistant_service/
  Cargo.toml           the service's dependencies
  src/
    main.rs              starts the server: reads .env, builds the router, listens
    server.rs            the router: which path goes to which handler, login on all but /health
    environment.rs       settings from env vars (Config), and AppState
    events.rs            one event per realtime session, sent to Kafka (counts only, no speech)
    common/
      types.rs             Ctx (settings + HTTP client), Failure (an error with its HTTP status)
      utils.rs             the log line
    domain/api/          one handler per endpoint
      chat.rs              POST /chat
      realtime.rs          GET /realtime (WebSocket relay; closes both sides together)
      models.rs            GET /models
      health.rs            GET /health
    middleware/
      auth.rs              login check (rider or driver token -> its backend's /internal/auth, cached)
    providers/
      llm/                 chat models: mod.rs (one step, log summary), grid.rs (adds the key)
      realtime/            speech-to-speech: mod.rs, grid.rs (opens Grid's /realtime with the key)
    rate_limit/          per-user limits (set to 0 to turn off)
      sessions.rs          voice sessions per user, one count each in Redis
      window.rs            Namma Yatri's sliding window per user (mobility-core SlidingWindowLimiter)
      store.rs             Redis / Redis Cluster: the scripts behind that count
      open.rs              open realtime sockets per user
      middleware.rs        the axum layer; 429 HITS_LIMIT_EXCEED with Retry-After
analytics/             Kafka topics and the ClickHouse tables (with their Kafka queue tables) for session events
bench/                 model benchmark through the service (run.py)
postman/               Postman collection and the script that builds it
```

## Run

```sh
cp .env.example .env          # once; edit as needed (AUTH_MODE=off for local tests without a token)
cargo build --release
./target/release/voice-assistant-service
cargo test
```

Settings are read from `.env` (variables already set in the shell win):

| Env | Default | |
|---|---|---|
| `PORT` | `8790` | |
| `AUTH_MODE` | `backend` | `off` only for local tests |
| `RIDER_AUTH_URL` / `RIDER_AUTH_API_KEY` | – (required for `backend`) | the rider backend's `/internal/auth` and its internal api-key (key also from `~/.config/voice-assistant/rider-auth-key`) |
| `DRIVER_AUTH_URL` / `DRIVER_AUTH_API_KEY` | – (driver app off) | the same for the driver backend (`~/.config/voice-assistant/driver-auth-key`) |
| `AUTH_CACHE_SECS` | `300` | how long a token check is remembered |
| `REDIS_URL` / `REDIS_CLUSTER` | `redis://127.0.0.1:6379` / `false` | where the rate limits are counted, shared by all pods: a single Redis, or a cluster with `true` |
| `SESSION_RATE_LIMIT` / `_WINDOW_SECS` | `20` / `7200` | voice sessions per user per window; `0` = off |
| `API_RATE_LIMIT` / `_WINDOW_SECS` | `120` / `60` | requests per user per window |
| `GRID_BASE_URL` | Grid's `/v1` | needs the Juspay network |
| `GRID_API_KEY` | else `~/.config/grid/key` | without it `/chat` answers 500 "No Grid key" |
| `REALTIME_MODELS` | – (realtime off) | realtime models (comma-separated); `/realtime` uses the first |
| `REALTIME_INSTRUCTIONS` | – | added to the end of the app's instructions in every realtime session (e.g. how briefly to speak) when the database has no prompt for the user's city (below); tune without an app release |
| `REALTIME_INSTRUCTIONS_AT` | end | where those rules go in the app's instructions: `end`, `start`, or `both` (first, and repeated last; for models that drift from a long prompt) |
| `RIDER_DATABASE_URL` / `DRIVER_DATABASE_URL` | – | the rider app's (`atlas_app`) and driver app's (`atlas_driver_offer_bpp`) Postgres, read-only: the active `voice_assistant_prompt` row for the user's city (else the default row, no city): its `instructions` in place of `REALTIME_INSTRUCTIONS`, and its `app_context` (what the app is, its screens, flows, rules; `{appName}`-style placeholders filled from the app) in place of the description built into the app, for apps at least `min_app_version` (`domain/api/instructions.rs`). Empty columns keep the built-in ones. Also from `~/.config/voice-assistant/rider-database-url` / `driver-database-url` |
| `PROMPT_CACHE_SECS` | `60` | how long a city's prompt is reused; an edit in the table reaches new sessions within this |
| `REALTIME_MANUAL_TURNS` | – | models that leave the end of the user's turn to the client (e.g. ming-3): the service turns the app's turn detection off and ends each turn itself, from the audio's loudness (`domain/api/turns.rs`) |
| `REALTIME_SPEECH_LEVEL` | 0.15 | manual turns: mic loudness (0–1, as the apps measure it) that counts as talking |
| `REALTIME_SPEECH_START_MS` | 300 | manual turns: loud this long in a row and the user is talking (the app is told: `speech_started`) |
| `REALTIME_SPEECH_END_MS` | 800 | manual turns: then quiet this long and their turn is over (`speech_stopped`, then the reply) |
| `REALTIME_MAX_PER_USER` | `1` | open sessions per user (429 above) |
| `REALTIME_MAX_OPEN` | `4` | open sessions on this pod (503 above): each holds one of the Grid key's parallel slots |
| `REALTIME_MAX_SESSION_SECS` / `REALTIME_IDLE_SECS` | `600` / `60` | a session is closed after this long, or this long without a frame from the app |
| `KAFKA_BROKERS` | – (off) | Kafka bootstrap servers for session events (`events.rs`) |
| `VOICE_RIDER_SESSIONS_TOPIC` | `voice-assistant-rider-sessions` | the topic for rider session events |
| `VOICE_DRIVER_SESSIONS_TOPIC` | `voice-assistant-driver-sessions` | the topic for driver session events |
| `STORE_TRANSCRIPTS` | `false` | also put each session's conversation (what was said, tool calls) in its event |

## Login check (`src/middleware/auth.rs`)

The apps send the login token they already have, as the `token` header (the driver app also sends
`x-assistant-app: driver`). The service checks it the way location-tracking-service does: `GET
{RIDER_AUTH_URL}` (or `{DRIVER_AUTH_URL}`, the backends' `/internal/auth`) with headers `token` and
`api-key`.

| Backend answers | Service |
|---|---|
| 200 `{riderId \| driverId, merchantId, merchantOperatingCityId}` | logged in; the id (drivers: `driver:<id>`) goes into logs and the rate limit |
| 401 / 403, or 400 `TOKEN_NOT_FOUND` / `TOKEN_EXPIRED` / `AUTH_BLOCKED` | `401 Not logged in` |
| any other 400 (e.g. `INVALID_REQUEST` "Invalid API key"), other status, down | `503`, logged as `auth error …`; never let in, not cached |

Answers are cached for `AUTH_CACHE_SECS`; requests with the same token share one lookup. The api-key
is never logged. Use the backends' `voiceAssistantServiceKey` (each backend accepts it on /internal/auth, besides location-tracking-service's key).

## Rate limits (`src/rate_limit/`)

Over a limit the answer is Namma Yatri's 429, `{"errorCode":"HITS_LIMIT_EXCEED","errorMessage":"Hits limit
reached. Try again in N sec."}`, with `Retry-After`.

- **Voice sessions per user** (`SESSION_RATE_LIMIT` in `SESSION_RATE_LIMIT_WINDOW_SECS`): one key per user in
  Redis, `BAP:VoiceAssistant:sessions:{<userId>}`, holding how many sessions they started. It expires that long
  after the first one; later ones don't extend it. All pods share it. Only sessions that reached the model count.
- **Requests per user** (`API_RATE_LIMIT`): the backend's sliding window (`mobility-core`
  `Kernel.Utils.SlidingWindowLimiter`), also one key per user: `BAP:VoiceAssistant:api:{<userId>}:hitsCount`.
- Redis (or Valkey) is a single one unless `REDIS_CLUSTER=true`.
- Redis down or slow (over 500 ms), or `REDIS_CLUSTER` set wrong: requests go through uncounted (logged, also
  at start); a broken limiter never locks users out. Each request tries Redis again.
- With `AUTH_MODE=off` every request is the same user (`local`).
- Test against a local Redis, a local cluster or both: `REDIS_TEST_URL=redis://127.0.0.1:6379
  REDIS_CLUSTER_TEST_URL=redis://127.0.0.1:<port> cargo test`.

## Logs

One line per request: `HH:MM:SS (UTC) chat <model> <status> <ms>ms  rider=<id> <tool calls or reply>`.

## Session events (`src/events.rs`, `analytics/`)

When a realtime session ends, one JSON event goes to Kafka: rider sessions to
`VOICE_RIDER_SESSIONS_TOPIC`, driver sessions to `VOICE_DRIVER_SESSIONS_TOPIC`. ClickHouse reads them
itself (a Kafka-engine `*_queue` table and a `*_mv` view per table, as the backends do) into
`voice_assistant.rider_sessions` and `voice_assistant.driver_sessions`.
Fields: `id` (the session's id), `started_at` (unix seconds), `rider_id` (or `driver_id`), `city_id`, `app_version`, `context` (where the app
context came from: City, Default, App or Unmarked), `model`, `end_reason`, `duration_ms`, `first_audio_ms`, `user_turns`,
`responses`, `tool_calls`, `errors`, `last_error`, `model_close_code`, `model_close_reason`,
`model_session_id` (the model provider's own id, to look the session up on their side).
Counts and reasons only: no audio, no transcripts. Sending happens in the background; if Kafka is
down the event is dropped with a log line and the session is unaffected. Without `KAFKA_BROKERS`
nothing is sent.

With `STORE_TRANSCRIPTS=true`, the same event also carries `past_locations` (the person's places the model was
sent, cleared after 30 days too; the log line has only their number) and `conversation`: a JSON array of
`{at_ms, role, text}` in order. Roles: `user` (the rider's words as the model transcribed them),
`user_text` (typed), `assistant` (what it said), `tool_call` (name and arguments) and `tool_result`
(first 500 characters). At most 2,000 characters a message and 100,000 a session. Never the audio or
the instructions. These are riders' own words, so ClickHouse clears the column after 30 days. Read one:
`SELECT JSONExtractString(m, 'role'), JSONExtractString(m, 'text') FROM voice_assistant.rider_sessions
ARRAY JOIN JSONExtractArrayRaw(conversation) AS m WHERE id = '<id>'`.

Setting it up on a cluster (once):
1. Topics: `kubectl -n <kafka-namespace> apply -f analytics/kafka-topic.yaml` (Strimzi creates them).
2. Tables: run `analytics/clickhouse.sql` on the cluster's ClickHouse, one statement at a time, with
   `<kafka brokers>` set to the Kafka broker addresses ClickHouse can reach (the same list as the
   backend's `*_queue` tables). Check: `SELECT * FROM system.kafka_consumers WHERE database = 'voice_assistant'`.
3. Service: set `KAFKA_BROKERS` in the configmap and restart.

Check the topic directly (sandbox):
`kubectl -n <kafka-namespace> exec <kafka-broker-pod> -c kafka -- bin/kafka-console-consumer.sh
--bootstrap-server localhost:9092 --topic voice-assistant-rider-sessions --from-beginning`

## Realtime (`GET /realtime`)

The app opens `wss://<service>/realtime?model=<model>` with its `token` header (and
`x-assistant-app: driver` from the driver app). The service checks the login and the limits, opens
Grid's `/realtime` with the key (`OpenAI-Beta: realtime=v1`, the beta events), and then
passes every frame through unchanged. It closes both sockets together when either side closes, after
`REALTIME_IDLE_SECS` without a frame from the app, or after `REALTIME_MAX_SESSION_SECS`: an open Grid
socket holds one of the key's parallel slots. Log line: `realtime <model> <secs>s <why it ended>  rider=<id>`.
