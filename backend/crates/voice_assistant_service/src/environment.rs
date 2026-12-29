use std::{env, fs, time::Duration};

#[derive(Clone, Debug)]
pub enum AuthMode {
    Off,
    /// Logins are checked with the rider backend's /internal/auth, and the driver backend's when it is
    /// set (the driver app sends `x-assistant-app: driver`).
    Backend {
        rider: AuthBackend,
        driver: Option<AuthBackend>,
    },
}

/// A backend's `GET /internal/auth` (the one location-tracking-service uses): the app's `token` plus
/// the internal `api-key` in, the user's id out.
#[derive(Clone)]
pub struct AuthBackend {
    pub url: String,
    pub api_key: String,
}

// The key never goes into a log line (main prints the auth settings at start-up).
impl std::fmt::Debug for AuthBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (api-key set)", self.url)
    }
}

/// `<NAME>_AUTH_URL` and `<NAME>_AUTH_API_KEY` (or ~/.config/<file>); None when the URL is unset.
fn auth_backend(name: &str, file: &str) -> anyhow::Result<Option<AuthBackend>> {
    let Some(url) = env::var(format!("{name}_AUTH_URL")).ok().filter(|v| !v.trim().is_empty()) else { return Ok(None) };
    let api_key = secret(&format!("{name}_AUTH_API_KEY"), file)
        .ok_or_else(|| anyhow::anyhow!("{name}_AUTH_URL is set but {name}_AUTH_API_KEY is not (the internal api-key /internal/auth checks)"))?;
    Ok(Some(AuthBackend { url: url.trim().to_string(), api_key }))
}

/// Namma Yatri's APIRateLimitOptions: at most `limit` hits per `limit_reset_time_in_sec`. 0 = off.
#[derive(Clone, Debug)]
pub struct RateLimitOptions {
    pub limit: u32,
    pub limit_reset_time_in_sec: u64,
}

/// Rate limits (see rate_limit/).
#[derive(Clone, Debug)]
pub struct Limits {
    /// Where the per-rider counts live, shared by all pods; unset = in memory (local runs).
    pub redis_url: Option<String>,
    pub redis_cluster: bool,
    /// Per rider (or driver), all routes together.
    pub api: RateLimitOptions,
}

/// A database URL; it carries a password, so it never goes into a log line.
#[derive(Clone)]
pub struct DbUrl(pub String);

impl std::fmt::Debug for DbUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "(set)")
    }
}

/// The system prompt from the apps' own databases (prompts.rs): `voice_assistant_prompt` in the rider
/// app's (atlas_app) and the driver app's (atlas_driver_offer_bpp). Unset = REALTIME_INSTRUCTIONS only.
#[derive(Clone, Debug)]
pub struct PromptDb {
    pub rider_url: Option<DbUrl>,
    pub driver_url: Option<DbUrl>,
    /// How long a city's prompt is reused before it is read again.
    pub cache: Duration,
}

/// GET /realtime: speech to speech over a WebSocket, relayed to Grid's /realtime.
#[derive(Clone, Debug)]
pub struct Realtime {
    /// Models the apps may open (each open socket holds one of the Grid key's parallel slots).
    pub models: Vec<String>,
    /// Open sockets per user at once.
    pub max_per_user: u32,
    /// Open sockets at once on this pod, kept under the Grid key's parallel limit.
    pub max_open: u32,
    /// A session is closed after this long, however busy.
    pub max_session: Duration,
    /// …or after this long without a frame from the app.
    pub idle: Duration,
    /// Models that leave the end of the user's turn to the client: the service finds it (api::turns).
    pub manual_turns: Vec<String>,
    /// How the service hears those turns.
    pub turns: TurnSettings,
    /// Added to the end of the app's instructions in every session (e.g. how briefly to speak), when
    /// the database has no active prompt for the user's city (or isn't set up).
    pub instructions: String,
    /// Where they go in the app's instructions.
    pub instructions_at: InstructionsAt,
}

/// Where our rules go in the app's instructions (REALTIME_INSTRUCTIONS_AT: end, start or both).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum InstructionsAt {
    #[default]
    End,
    Start,
    Both,
}

impl std::str::FromStr for InstructionsAt {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "end" | "" => Ok(Self::End),
            "start" => Ok(Self::Start),
            "both" => Ok(Self::Both),
            other => Err(format!("REALTIME_INSTRUCTIONS_AT: {other:?} (end, start or both)")),
        }
    }
}

/// How the service finds a turn for manual-turn models, from the loudness of the app's audio.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TurnSettings {
    /// Mic loudness (0–1, as the apps measure it) that counts as talking (REALTIME_SPEECH_LEVEL).
    pub speech_level: f32,
    /// Loud for this long in a row: the user is talking (REALTIME_SPEECH_START_MS).
    pub start_ms: u32,
    /// Then quiet for this long: their turn is over (REALTIME_SPEECH_END_MS).
    pub end_ms: u32,
}

impl Default for TurnSettings {
    fn default() -> Self {
        Self { speech_level: 0.15, start_ms: 300, end_ms: 800 }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    /// Grid (grid.ai.juspay.net) key; every chat model is served there.
    pub grid_key: Option<String>,
    pub grid_base_url: String,
    pub auth: AuthMode,
    pub auth_cache: Duration,
    pub limits: Limits,
    pub realtime: Realtime,
    pub prompts: PromptDb,
    pub events: Events,
}

#[derive(Clone, Debug)]
pub struct Events {
    pub kafka_brokers: Option<String>,
    /// rider_sessions and driver_sessions each have their own topic.
    pub rider_topic: String,
    pub driver_topic: String,
    /// Also put each session's conversation (what was said, tool calls) in its event.
    pub transcripts: bool,
}

fn var(name: &str, default: &str) -> String {
    env::var(name).ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| default.to_string())
}

/// <NAME>_RATE_LIMIT and <NAME>_RATE_LIMIT_WINDOW_SECS.
fn rate_limit(name: &str, limit: &str, secs: &str) -> anyhow::Result<RateLimitOptions> {
    Ok(RateLimitOptions {
        limit: var(&format!("{name}_RATE_LIMIT"), limit).parse()?,
        limit_reset_time_in_sec: var(&format!("{name}_RATE_LIMIT_WINDOW_SECS"), secs).parse()?,
    })
}

fn secret(env_name: &str, file: &str) -> Option<String> {
    if let Ok(k) = env::var(env_name) {
        return Some(k.trim().to_string()).filter(|k| !k.is_empty());
    }
    let home = env::var("HOME").ok()?;
    fs::read_to_string(format!("{home}/.config/{file}")).ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty())
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let auth = match var("AUTH_MODE", "backend").as_str() {
            "off" => AuthMode::Off,
            "backend" => AuthMode::Backend {
                rider: auth_backend("RIDER", "voice-assistant/rider-auth-key")?.ok_or_else(|| {
                    anyhow::anyhow!(
                        "AUTH_MODE=backend needs RIDER_AUTH_URL (the rider backend's /internal/auth) and RIDER_AUTH_API_KEY (or AUTH_MODE=off for local tests)"
                    )
                })?,
                driver: auth_backend("DRIVER", "voice-assistant/driver-auth-key")?,
            },
            other => anyhow::bail!("AUTH_MODE must be 'backend' or 'off', not {other:?}"),
        };
        let cfg = Self {
            port: var("PORT", "8790").parse()?,
            grid_key: secret("GRID_API_KEY", "grid/key"),
            grid_base_url: var("GRID_BASE_URL", "https://grid.ai.juspay.net/v1").trim_end_matches('/').to_string(),
            auth,
            auth_cache: Duration::from_secs(var("AUTH_CACHE_SECS", "300").parse()?),
            limits: Limits {
                redis_url: env::var("REDIS_URL").ok().filter(|v| !v.trim().is_empty()),
                redis_cluster: flag("REDIS_CLUSTER"),
                api: rate_limit("API", "120", "60")?,
            },
            realtime: Realtime {
                models: var("REALTIME_MODELS", "").split(',').map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect(),
                max_per_user: var("REALTIME_MAX_PER_USER", "1").parse()?,
                max_open: var("REALTIME_MAX_OPEN", "4").parse()?,
                max_session: Duration::from_secs(var("REALTIME_MAX_SESSION_SECS", "600").parse()?),
                idle: Duration::from_secs(var("REALTIME_IDLE_SECS", "60").parse()?),
                instructions: var("REALTIME_INSTRUCTIONS", ""),
                instructions_at: var("REALTIME_INSTRUCTIONS_AT", "end").parse().map_err(anyhow::Error::msg)?,
                manual_turns: var("REALTIME_MANUAL_TURNS", "").split(',').map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect(),
                turns: TurnSettings {
                    speech_level: var("REALTIME_SPEECH_LEVEL", "0.15").parse()?,
                    start_ms: var("REALTIME_SPEECH_START_MS", "300").parse()?,
                    end_ms: var("REALTIME_SPEECH_END_MS", "800").parse()?,
                },
            },
            prompts: PromptDb {
                rider_url: secret("RIDER_DATABASE_URL", "voice-assistant/rider-database-url").map(DbUrl),
                driver_url: secret("DRIVER_DATABASE_URL", "voice-assistant/driver-database-url").map(DbUrl),
                cache: Duration::from_secs(var("PROMPT_CACHE_SECS", "60").parse()?),
            },
            events: Events {
                kafka_brokers: env::var("KAFKA_BROKERS").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()),
                rider_topic: var("VOICE_RIDER_SESSIONS_TOPIC", "voice-assistant-rider-sessions"),
                driver_topic: var("VOICE_DRIVER_SESSIONS_TOPIC", "voice-assistant-driver-sessions"),
                transcripts: flag("STORE_TRANSCRIPTS"),
            },
        };
        // Mis-set durations/levels must fail loudly at boot, not silently expire every
        // session (0) or disable manual turn detection (NaN / out of range).
        if cfg.realtime.idle.is_zero() || cfg.realtime.max_session.is_zero() {
            anyhow::bail!("REALTIME_IDLE_SECS and REALTIME_MAX_SESSION_SECS must be > 0");
        }
        let level = cfg.realtime.turns.speech_level;
        if !level.is_finite() || !(0.0..=1.0).contains(&level) {
            anyhow::bail!("REALTIME_SPEECH_LEVEL must be a number in 0..=1, not {level}");
        }
        Ok(cfg)
    }
}

/** A boolean env flag: trimmed, case-insensitive "true" (defaults differ per flag; unset = false). */
fn flag(name: &str) -> bool {
    var(name, "false").trim().eq_ignore_ascii_case("true")
}

/// What every handler gets: settings and the HTTP client (ctx), the login check and the rate limits.
#[derive(Clone)]
pub struct AppState {
    pub ctx: crate::common::Ctx,
    pub auth: std::sync::Arc<crate::middleware::auth::Auth>,
    pub limits: std::sync::Arc<crate::rate_limit::RateLimits>,
    pub prompts: std::sync::Arc<crate::prompts::Prompts>,
    pub events: crate::events::Publisher,
}
