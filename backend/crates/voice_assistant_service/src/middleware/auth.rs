//! The login check: the app's own login token, verified by its backend's `GET /internal/auth` with
//! the internal api-key, the same call location-tracking-service makes. The answer is cached.

use std::{sync::Arc, time::Duration};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
};
use moka::future::Cache;
use serde_json::Value;

use crate::{
    common::{error_json, log},
    environment::{AppState, AuthBackend, AuthMode},
};

/// Who is asking: a rider's id, or `driver:<id>` for a driver, so rate limits count each separately;
/// which app; and their city (merchant operating city), which picks the system prompt.
#[derive(Clone, Debug)]
pub struct Rider {
    pub id: String,
    pub app: App,
    pub city: Option<String>,
}

/// Which app sent the request (`x-assistant-app` header); the rider app when absent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum App {
    Rider,
    Driver,
}

impl App {
    fn from_header(value: Option<&str>) -> Self {
        if value.is_some_and(|v| v.trim().eq_ignore_ascii_case("driver")) { Self::Driver } else { Self::Rider }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Rider => "rider",
            Self::Driver => "driver",
        }
    }

    /// The id field in /internal/auth's answer.
    fn id_field(self) -> &'static str {
        match self {
            Self::Rider => "riderId",
            Self::Driver => "driverId",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Check {
    LoggedIn { id: String, city: Option<String> },
    NotLoggedIn,
}

/// The backend's error codes (mobility-core AuthError) that mean the token is no good. Any other
/// 400, e.g. INVALID_REQUEST "Invalid API key", is our setup's fault, not the user's.
const NOT_LOGGED_IN: &[&str] = &["TOKEN_NOT_FOUND", "TOKEN_EXPIRED", "INVALID_TOKEN", "AUTH_BLOCKED", "UNAUTHORIZED", "INVALID_AUTH_DATA"];

/// What /internal/auth's answer means. Err: it couldn't say (not cached; the request is refused).
fn verdict(app: App, status: u16, body: &str) -> Result<Check, String> {
    let json: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    match status {
        200 => match json[app.id_field()].as_str() {
            Some(id) if !id.is_empty() => Ok(Check::LoggedIn {
                id: if app == App::Driver { format!("driver:{id}") } else { id.to_string() },
                city: json["merchantOperatingCityId"].as_str().map(str::trim).filter(|c| !c.is_empty()).map(str::to_string),
            }),
            _ => Err(format!("{} /internal/auth answered 200 without {}", app.name(), app.id_field())),
        },
        401 | 403 => Ok(Check::NotLoggedIn),
        400 if json["errorCode"].as_str().is_some_and(|c| NOT_LOGGED_IN.contains(&c)) => Ok(Check::NotLoggedIn),
        s => {
            let code = json["errorCode"].as_str().unwrap_or(if body.is_empty() { "" } else { "(not JSON)" });
            Err(format!("{} /internal/auth answered HTTP {s} {code} (wrong api-key?)", app.name()))
        }
    }
}

pub struct Auth {
    mode: AuthMode,
    http: reqwest::Client,
    checks: Cache<String, Check>,
}

impl Auth {
    pub fn new(mode: AuthMode, http: reqwest::Client, remember: Duration) -> Self {
        Self { mode, http, checks: Cache::builder().max_capacity(200_000).time_to_live(remember).build() }
    }

    /// The backend that checks `app`'s logins; None when driver logins aren't set up (DRIVER_AUTH_URL).
    fn backend(&self, app: App) -> Option<AuthBackend> {
        let AuthMode::Backend { rider, driver } = &self.mode else { return None };
        match app {
            App::Rider => Some(rider.clone()),
            App::Driver => driver.clone(),
        }
    }

    async fn check(&self, token: &str, app: App) -> Result<Check, StatusCode> {
        if matches!(self.mode, AuthMode::Off) {
            return Ok(Check::LoggedIn { id: "local".into(), city: None });
        }
        let Some(backend) = self.backend(app) else {
            return Ok(Check::NotLoggedIn);
        };
        let http = self.http.clone();
        let token_owned = token.to_string();
        self.checks
            // Requests with the same token share one lookup; errors aren't cached.
            .try_get_with(format!("{}:{token}", app.name()), async move {
                let mut req = http.get(&backend.url).header("token", &token_owned).header("api-key", &backend.api_key);
                if let Some(name) = &backend.service_name {
                    req = req.header("x-service-name", name);
                }
                let res = req.timeout(Duration::from_secs(5)).send().await.map_err(|e| format!("{} backend not reachable: {e}", app.name()))?;
                let status = res.status().as_u16();
                let body = res.text().await.unwrap_or_default();
                verdict(app, status, &body)
            })
            .await
            .map_err(|e: Arc<String>| {
                log(&format!("auth error {e}"));
                StatusCode::SERVICE_UNAVAILABLE
            })
    }
}

pub async fn require_rider(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let token = req.headers().get("token").and_then(|v| v.to_str().ok()).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let token = match (token, &state.auth.mode) {
        (Some(t), _) => t,
        (None, AuthMode::Off) => String::new(),
        (None, _) => {
            return error_json(StatusCode::UNAUTHORIZED, "Missing token header").into_response();
        }
    };
    let app = App::from_header(req.headers().get("x-assistant-app").and_then(|v| v.to_str().ok()));
    let rider = match state.auth.check(&token, app).await {
        Ok(Check::LoggedIn { id, city }) => Rider { id, app, city },
        Ok(Check::NotLoggedIn) => {
            return error_json(StatusCode::UNAUTHORIZED, "Not logged in").into_response();
        }
        Err(status) => {
            return error_json(status, "Can't check the login right now").into_response();
        }
    };
    req.extensions_mut().insert(rider);
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth(driver: bool) -> Auth {
        let backend = |url: &str| AuthBackend { url: url.into(), api_key: "k".into(), service_name: None };
        let mode = AuthMode::Backend { rider: backend("http://rider/internal/auth"), driver: driver.then(|| backend("http://driver/internal/auth")) };
        Auth::new(mode, reqwest::Client::new(), Duration::from_secs(1))
    }

    #[test]
    fn picks_the_app_from_the_header() {
        assert_eq!(App::from_header(Some("driver")), App::Driver);
        assert_eq!(App::from_header(Some(" Driver ")), App::Driver);
        assert_eq!(App::from_header(Some("rider")), App::Rider);
        assert_eq!(App::from_header(Some("")), App::Rider);
        assert_eq!(App::from_header(None), App::Rider);
    }

    #[test]
    fn checks_each_app_with_its_own_backend() {
        let a = auth(true);
        assert_eq!(a.backend(App::Rider).map(|b| b.url).as_deref(), Some("http://rider/internal/auth"));
        assert_eq!(a.backend(App::Driver).map(|b| b.url).as_deref(), Some("http://driver/internal/auth"));
    }

    #[tokio::test]
    async fn refuses_drivers_when_their_backend_is_not_set() {
        assert!(auth(false).backend(App::Driver).is_none());
        assert_eq!(auth(false).check("t", App::Driver).await, Ok(Check::NotLoggedIn));
    }

    #[tokio::test]
    async fn sends_the_service_name_only_when_it_is_set() {
        use axum::{Router, http::HeaderMap, routing::get};
        // Answers with the name and key it was sent, as the rider id.
        let echo = |h: HeaderMap| async move {
            let sent = |k: &str| h.get(k).map_or("none", |v| v.to_str().unwrap()).to_string();
            format!(r#"{{"riderId":"{} {}"}}"#, sent("x-service-name"), sent("api-key"))
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/internal/auth", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, Router::new().route("/internal/auth", get(echo))).await });
        for (name, sent) in [(None, "none k"), (Some("voice-assistant-service"), "voice-assistant-service k")] {
            let rider = AuthBackend { url: url.clone(), api_key: "k".into(), service_name: name.map(str::to_string) };
            let a = Auth::new(AuthMode::Backend { rider, driver: None }, reqwest::Client::new(), Duration::from_secs(1));
            assert_eq!(a.check("t", App::Rider).await, Ok(Check::LoggedIn { id: sent.into(), city: None }));
        }
    }

    #[test]
    fn reads_the_user_id() {
        let ok = r#"{"riderId":"r1","merchantId":"m","merchantOperatingCityId":"c"}"#;
        assert_eq!(verdict(App::Rider, 200, ok), Ok(Check::LoggedIn { id: "r1".into(), city: Some("c".into()) }));
        let driver = r#"{"driverId":"d1","merchantId":"m","merchantOperatingCityId":"c","cloudType":null}"#;
        assert_eq!(verdict(App::Driver, 200, driver), Ok(Check::LoggedIn { id: "driver:d1".into(), city: Some("c".into()) }));
        // An answer without the city still logs in; the default prompt is used.
        assert_eq!(verdict(App::Rider, 200, r#"{"riderId":"r1"}"#), Ok(Check::LoggedIn { id: "r1".into(), city: None }));
        // A rider answer for the driver app (or no id at all) is not a login.
        assert!(verdict(App::Driver, 200, ok).is_err());
        assert!(verdict(App::Rider, 200, "{}").is_err());
        assert!(verdict(App::Rider, 200, "not json").is_err());
    }

    #[test]
    fn bad_tokens_are_not_logged_in() {
        assert_eq!(verdict(App::Rider, 401, r#"{"errorCode":"INVALID_TOKEN"}"#), Ok(Check::NotLoggedIn));
        assert_eq!(verdict(App::Rider, 403, ""), Ok(Check::NotLoggedIn));
        for code in ["TOKEN_NOT_FOUND", "TOKEN_EXPIRED", "AUTH_BLOCKED"] {
            assert_eq!(verdict(App::Driver, 400, &format!(r#"{{"errorCode":"{code}"}}"#)), Ok(Check::NotLoggedIn), "{code}");
        }
    }

    #[test]
    fn a_rejected_api_key_is_our_error_not_a_logout() {
        let wrong_key = r#"{"errorCode":"INVALID_REQUEST","errorMessage":"Invalid API key"}"#;
        assert!(verdict(App::Rider, 400, wrong_key).is_err());
        assert!(verdict(App::Rider, 500, "").is_err());
        assert!(verdict(App::Rider, 400, "<html>").is_err());
    }

    #[test]
    fn the_api_key_is_never_printed() {
        let b = AuthBackend { url: "http://rider/internal/auth".into(), api_key: "secret-key".into(), service_name: None };
        assert!(!format!("{b:?}").contains("secret-key"));
    }
}
