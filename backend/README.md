# Voice assistant backend

Lives in `methai/backend`; the library is at the repo root, the demo app in `apps/demo`.

Backend for the rider and driver apps' voice assistant, in Rust (axum + tokio). The apps send each
agent step here instead of to the model: the service checks the app login, applies a per-user rate
limit, adds the Grid key and relays the request, so **the key never ships in an app**.

The phone listens and speaks (its own speech recognition and voice); only the thinking goes through
here.

| Route | Does |
|---|---|
| `GET /health` | `ok` (no login needed) |
| `GET /models` | the models the apps use, and whether the Grid key is set |
| `GET /realtime` (WebSocket) | one speech-to-speech session, `?model=ming-3`: frames relayed both ways to Grid's `/realtime` (OpenAI Realtime, beta events) with our key. Login and per-user limits as for `/chat`, checked once when the socket opens |
| `POST /chat` | one agent step: an OpenAI chat-completions body (`model`, `messages` with the screen, `tools`) in, the model's answer (a reply or `tool_calls`) out, unchanged |

## Models

Every model is on Grid (`grid.ai.juspay.net`), behind the same OpenAI chat-completions API: only the
`model` in the body changes, so switching model is a change in the app's settings only.

| `model` | |
|---|---|
| `ming-3` | Ming 3: tool calls work; also hears audio (`input_audio`), 2-4 s a step |
| `open-large` | GLM 5.3 / MiMo v2.6 Pro, 2.6-5.5 s a step |
| `glm-latest` | GLM 5.3 |
| `open-fast` | DeepSeek V4.1 Flash, at times served by Gemma 4 |

Any other name is passed to Grid as is. Another provider would go in `providers/llm/<name>.rs`,
picked in `providers/llm/mod.rs`.

## Files

Laid out like Namma Yatri's location-tracking-service: a Cargo workspace with the service under
`crates/`, and everything that isn't compiled (Postman collection, benchmark, env example) at the
top.

```
Cargo.toml             workspace (members: crates/*), release profile
rustfmt.toml           formatting (cargo fmt)
.env.example           every setting, with defaults
crates/voice_assistant_service/
  Cargo.toml           the service's dependencies
  src/
    main.rs              starts the server: reads .env, builds the router, listens
    server.rs            the router: which path goes to which handler, login on all but /health
    environment.rs       settings from env vars (Config), and AppState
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
      llm/                 chat models: mod.rs (one step, model list, log summary), grid.rs (adds the key)
      realtime/            speech-to-speech: mod.rs, grid.rs (opens Grid's /realtime with the key)
    rate_limit/          per-user limit (set to 0 to turn off)
      window.rs            Namma Yatri's sliding window per user (mobility-core SlidingWindowLimiter)
      store.rs             Redis / Redis Cluster: one Lua script checks and counts atomically
      open.rs              open realtime sockets per user
      middleware.rs        the axum layer; 429 HITS_LIMIT_EXCEED with Retry-After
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
| `REDIS_URL` / `REDIS_CLUSTER` | – / `false` | where rate-limit counts live (shared by all pods); unset = in memory |
| `API_RATE_LIMIT` / `_WINDOW_SECS` | `120` / `60` | requests per user per window |
| `GRID_BASE_URL` | `https://grid.ai.juspay.net/v1` | needs the Juspay network |
| `GRID_API_KEY` | else `~/.config/grid/key` | without it `/chat` answers 500 "No Grid key" |
| `REALTIME_MODELS` | `juspay-sts,ming-3` | models `/realtime` may open (comma-separated); empty = realtime off |
| `REALTIME_MAX_PER_USER` | `1` | open sessions per user (429 above) |
| `REALTIME_MAX_OPEN` | `4` | open sessions on this pod (503 above): each holds one of the Grid key's parallel slots |
| `REALTIME_MAX_SESSION_SECS` / `REALTIME_IDLE_SECS` | `600` / `60` | a session is closed after this long, or this long without a frame from the app |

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

Same as the Namma Yatri backend (`mobility-core` `Kernel.Utils.SlidingWindowLimiter`): a sliding
window per user with `{limit, limitResetTimeInSec}`, counts in Redis under
`BAP:VoiceAssistant:api:{<userId>}:hitsCount:<window>` (expire after 2 windows), and over the limit a
429 with `{"errorCode":"HITS_LIMIT_EXCEED","errorMessage":"Hits limit reached. Try again in N sec."}`
and `Retry-After`. Unlike theirs, the check and the count are one Lua script, so simultaneous
requests can't both slip through.

- Redis down or erroring: requests go through (logged); a broken limiter never locks users out.
  Unreachable at start: counts stay in memory on each pod.
- Our own small Redis is the plan; the rider-app Redis also works (`REDIS_CLUSTER=true` if it is a cluster).
- With `AUTH_MODE=off` every request is the same user (`local`).
- Test against a local Redis: `REDIS_TEST_URL=redis://127.0.0.1:6379 cargo test`.

## Logs

One line per request: `HH:MM:SS (UTC) chat <model> <status> <ms>ms  rider=<id> <tool calls or reply>`.

## Realtime (`GET /realtime`)

The app opens `wss://<service>/realtime?model=ming-3` with its `token` header (and
`x-assistant-app: driver` from the driver app). The service checks the login and the limits, opens
Grid's `/realtime` with the key (`OpenAI-Beta: realtime=v1`: Ming 3 takes the beta events), and then
passes every frame through unchanged. It closes both sockets together when either side closes, after
`REALTIME_IDLE_SECS` without a frame from the app, or after `REALTIME_MAX_SESSION_SECS`: an open Grid
socket holds one of the key's parallel slots. Log line: `realtime <model> <secs>s <why it ended>  rider=<id>`.

`juspay-sts` (Juspay's speech-to-speech: Indian languages detected from the speech, server turn
detection, tool calls, the rider's words as `input_audio_transcription` events) is the default. What
Grid's Ming 3 realtime does today (2026-12-14): audio in and out, its reply's transcript
(`response.audio_transcript.done`). Not yet: `tools` and `input_audio_transcription` in
`session.update` are dropped, so it can't press buttons and doesn't send the rider's words as text.
