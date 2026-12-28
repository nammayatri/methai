//! GET /realtime: one speech-to-speech session. The app's WebSocket is relayed frame by frame to the
//! model's (Grid /realtime, with our key); audio and events pass through unchanged. When either side
//! closes, goes quiet or runs too long, both sockets are closed: an open Grid socket holds one of the
//! key's parallel slots. The service picks the model (the first of REALTIME_MODELS); a `model` the app
//! sends is ignored, so switching models needs only a config change, not a new app.

use std::time::Duration;

use axum::{
    Extension,
    extract::{
        State,
        ws::{CloseFrame, Message as AppMsg, WebSocket, WebSocketUpgrade},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use tokio::time::{Instant, sleep_until};
use tokio_tungstenite::tungstenite::Message as ModelMsg;

use crate::{
    common::{error_json, log},
    environment::AppState,
    events::{SessionStats, Who},
    middleware::auth::Rider,
    providers::realtime::{self, Upstream},
    rate_limit::middleware::too_many,
};

use super::{
    instructions::{ContextFrom, SessionInstructions},
    turns::ManualTurns,
};

/// Why a session ended (the log line, and the close reason the app gets).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum End {
    AppClosed,
    ModelClosed,
    Idle,
    MaxSession,
}

pub async fn realtime(State(s): State<AppState>, Extension(rider): Extension<Rider>, ws: WebSocketUpgrade) -> Response {
    let rt = &s.ctx.cfg.realtime;
    let Some(model) = rt.models.first().cloned() else {
        return error_json(StatusCode::SERVICE_UNAVAILABLE, "Realtime is off (REALTIME_MODELS is empty)").into_response();
    };
    if let Some(sessions) = &s.limits.sessions
        && let Err(secs) = sessions.check(&rider.id).await
    {
        log(&format!("realtime {model} session limit reached, free in {secs}s  rider={}", rider.id));
        return too_many(Duration::from_secs(secs));
    }
    let Some(user_slot) = s.limits.realtime_per_user.open(&rider.id) else {
        return error_json(StatusCode::TOO_MANY_REQUESTS, "A voice session is already open").into_response();
    };
    let Ok(pod_slot) = s.limits.realtime_open.clone().try_acquire_owned() else {
        log(&format!("realtime {model} busy: every slot on this pod is in use  rider={}", rider.id));
        return error_json(StatusCode::SERVICE_UNAVAILABLE, "Voice is busy, try again in a moment").into_response();
    };
    // Before the upgrade, so a busy or failing Grid answers the app with an HTTP status.
    let upstream = match realtime::connect(&s.ctx, &model).await {
        Ok(upstream) => upstream,
        Err(f) => {
            log(&format!("realtime {model} {} rider={} {}", f.status.as_u16(), rider.id, f.message));
            return f.into_response();
        }
    };
    if let Some(sessions) = &s.limits.sessions {
        sessions.count(&rider.id).await;
    }
    let (idle, max_session) = (rt.idle, rt.max_session);
    let turns = rt.manual_turns.contains(&model).then(|| ManualTurns::new(rt.turns));
    let rows = s.prompts.prompts(rider.app, rider.city.as_deref()).await;
    let instructions = SessionInstructions::new(rows, &rt.instructions, rt.instructions_at).with_past_locations(model.starts_with("juspay"));
    let events = s.events.clone();
    let transcripts = s.ctx.cfg.events.transcripts;
    ws.on_upgrade(move |socket| async move {
        let t0 = Instant::now();
        let mut stats = SessionStats::default();
        if transcripts {
            stats.record_conversation();
        }
        let (end, context) = relay(socket, upstream, idle, max_session, turns, &instructions, &mut stats).await;
        drop((user_slot, pod_slot));
        log(&format!(
            "realtime {model} {:.0}s {end:?}  rider={} context={context:?} session={} model_session={} past_locations={}",
            t0.elapsed().as_secs_f64(),
            rider.id,
            stats.id,
            stats.model_session_id,
            stats.past_locations.len()
        ));
        let who = Who { id: &rider.id, app: rider.app, city: rider.city.as_deref() };
        events.publish(rider.app, rider.id.clone(), stats.to_event(&who, &model, &format!("{end:?}")));
    })
}

/// Passes frames both ways until one side closes, the app is quiet for `idle`, or `max_session`
/// passes; then closes both. With `turns` (a manual-turn model), the end of each user turn is found
/// here and sent to the model.
#[allow(clippy::too_many_arguments)]
async fn relay(
    app: WebSocket,
    model: Upstream,
    idle: Duration,
    max_session: Duration,
    mut turns: Option<ManualTurns>,
    instructions: &SessionInstructions,
    stats: &mut SessionStats,
) -> (End, ContextFrom) {
    let mut context = ContextFrom::Unmarked;
    let (mut app_tx, mut app_rx) = app.split();
    let (mut model_tx, mut model_rx) = model.split();
    let deadline = Instant::now() + max_session;
    let mut last_from_app = Instant::now();
    let end = loop {
        tokio::select! {
            _ = sleep_until(deadline) => break End::MaxSession,
            _ = sleep_until(last_from_app + idle) => break End::Idle,
            frame = app_rx.next() => {
                let (mut then, mut tell_app): (Vec<&str>, Vec<&str>) = (vec![], vec![]);
                let forward = match frame {
                    Some(Ok(AppMsg::Text(t))) => {
                        stats.on_app_text(t.as_str());
                        let text = match instructions.edit(t.as_str()) {
                            Some(edited) => {
                                context = edited.from;
                                stats.on_instructions(&format!("{context:?}"), edited.app_version, edited.past_locations);
                                edited.frame
                            }
                            None => t.as_str().to_string(),
                        };
                        match turns.as_mut() {
                            Some(turns) => {
                                let sent = turns.on_app_text(&text);
                                (then, tell_app) = (sent.to_model, sent.to_app);
                                ModelMsg::Text(sent.forward.into())
                            }
                            None => ModelMsg::Text(text.into()),
                        }
                    }
                    Some(Ok(AppMsg::Binary(b))) => ModelMsg::Binary(b),
                    // Pings keep the session alive (axum answers them).
                    Some(Ok(AppMsg::Ping(_) | AppMsg::Pong(_))) => { last_from_app = Instant::now(); continue; }
                    Some(Ok(AppMsg::Close(_)) | Err(_)) | None => break End::AppClosed,
                };
                last_from_app = Instant::now();
                if model_tx.send(forward).await.is_err() { break End::ModelClosed; }
                if !send_all(&mut model_tx, &then).await { break End::ModelClosed; }
                if !tell_all(&mut app_tx, &tell_app).await { break End::AppClosed; }
            }
            frame = model_rx.next() => {
                let mut then: Vec<&str> = vec![];
                let forward = match frame {
                    Some(Ok(ModelMsg::Text(t))) => {
                        stats.on_model_text(t.as_str());
                        if let Some(turns) = turns.as_mut() { then = turns.on_model_text(t.as_str()); }
                        AppMsg::Text(t.as_str().into())
                    }
                    Some(Ok(ModelMsg::Binary(b))) => AppMsg::Binary(b),
                    Some(Ok(ModelMsg::Ping(_) | ModelMsg::Pong(_) | ModelMsg::Frame(_))) => continue,
                    Some(Ok(ModelMsg::Close(frame))) => {
                        if let Some(f) = frame { stats.on_model_close(f.code.into(), f.reason.as_str()); }
                        break End::ModelClosed;
                    }
                    Some(Err(_)) | None => break End::ModelClosed,
                };
                if app_tx.send(forward).await.is_err() { break End::AppClosed; }
                if !send_all(&mut model_tx, &then).await { break End::ModelClosed; }
            }
        }
    };
    // Always both: Grid frees the key's slot only when its socket closes.
    let _ = model_tx.send(ModelMsg::Close(None)).await;
    let _ = model_tx.close().await;
    let reason = match end {
        End::AppClosed => "",
        End::ModelClosed => "model closed",
        End::Idle => "idle",
        End::MaxSession => "session too long",
    };
    let _ = app_tx.send(AppMsg::Close(Some(CloseFrame { code: 1000, reason: reason.into() }))).await;
    let _ = app_tx.close().await;
    (end, context)
}

/// Events the service adds for the app (manual turns); false once its socket is gone.
async fn tell_all<S: SinkExt<AppMsg> + Unpin>(app_tx: &mut S, events: &[&str]) -> bool {
    for event in events {
        if app_tx.send(AppMsg::Text((*event).into())).await.is_err() {
            return false;
        }
    }
    true
}

/// Events the service adds for the model (manual turns); false once its socket is gone.
async fn send_all<S: SinkExt<ModelMsg> + Unpin>(model_tx: &mut S, events: &[&str]) -> bool {
    for event in events {
        if model_tx.send(ModelMsg::Text((*event).into())).await.is_err() {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        accept_hdr_async, connect_async,
        tungstenite::{Message, client::IntoClientRequest, handshake::server},
    };

    use crate::environment::{AuthMode, Config, Limits, PromptDb, RateLimitOptions, Realtime};

    /// A stand-in for Grid: checks the key, echoes text frames, sends one binary frame on "audio".
    async fn fake_grid() -> (String, tokio::sync::oneshot::Receiver<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let check = |req: &server::Request, res: server::Response| {
                assert_eq!(req.headers()["authorization"], "Bearer test-key");
                assert_eq!(req.headers()["openai-beta"], "realtime=v1");
                assert!(req.uri().query().unwrap().contains("model=model-a"));
                Ok(res)
            };
            let mut ws = accept_hdr_async(tcp, check).await.unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                match msg {
                    Message::Text(t) if t.as_str() == "audio" => ws.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap(),
                    Message::Text(t) => ws.send(Message::Text(format!("echo {t}").into())).await.unwrap(),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            let _ = closed_tx.send(());
        });
        (url, closed_rx)
    }

    async fn service(grid_url: String) -> String {
        service_with_limit(grid_url, String::new(), 0).await
    }

    async fn service_with_limit(grid_url: String, redis_url: String, sessions: u32) -> String {
        let cfg = Config {
            port: 0,
            grid_key: Some("test-key".into()),
            grid_base_url: grid_url,
            auth: AuthMode::Off,
            auth_cache: std::time::Duration::from_secs(1),
            limits: Limits {
                redis_url,
                redis_cluster: false,
                api: RateLimitOptions { limit: 0, limit_reset_time_in_sec: 60 },
                sessions: RateLimitOptions { limit: sessions, limit_reset_time_in_sec: 3 },
            },
            realtime: Realtime {
                models: vec!["model-a".into()],
                max_per_user: 1,
                max_open: 4,
                max_session: std::time::Duration::from_secs(30),
                idle: std::time::Duration::from_secs(30),
                manual_turns: vec![],
                turns: Default::default(),
                instructions_at: Default::default(),
                instructions: String::new(),
            },
            prompts: PromptDb { rider_url: None, driver_url: None, cache: std::time::Duration::from_secs(60) },
            events: crate::environment::Events {
                kafka_brokers: None,
                rider_topic: "voice-assistant-rider-sessions".into(),
                driver_topic: "voice-assistant-driver-sessions".into(),
                transcripts: false,
            },
        };
        let app = crate::server::router(Arc::new(cfg), reqwest::Client::new()).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("ws://{addr}/realtime")
    }

    #[tokio::test]
    async fn relays_both_ways_and_closes_grid_when_the_app_leaves() {
        let (grid, grid_closed) = fake_grid().await;
        let url = service(grid).await;
        let (mut app, _) = connect_async(format!("{url}?model=model-a").into_client_request().unwrap()).await.unwrap();

        // A second session for the same user is refused while the first is open.
        let second = connect_async(format!("{url}?model=model-a").into_client_request().unwrap()).await;
        assert!(matches!(second, Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status() == 429));

        app.send(Message::Text("hello".into())).await.unwrap();
        assert_eq!(app.next().await.unwrap().unwrap(), Message::Text("echo hello".into()));
        app.send(Message::Text("audio".into())).await.unwrap();
        assert_eq!(app.next().await.unwrap().unwrap(), Message::Binary(vec![1, 2, 3].into()));

        app.close(None).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), grid_closed).await.expect("Grid socket closed").unwrap();
    }

    /// Against a local Redis (REDIS_TEST_URL); skipped without.
    #[tokio::test]
    async fn refuses_past_the_session_limit_and_a_failed_connect_costs_nothing() {
        let Ok(redis) = std::env::var("REDIS_TEST_URL") else { return };
        let open = async |url: &str| connect_async(url.into_client_request().unwrap()).await;
        let status = |r: Result<_, tokio_tungstenite::tungstenite::Error>| match r {
            Err(tokio_tungstenite::tungstenite::Error::Http(res)) => res.status().as_u16(),
            Ok(_) => 101,
            Err(e) => panic!("{e}"),
        };
        // Grid down: never the limit's 429, however often.
        let down = service_with_limit("http://127.0.0.1:1".into(), redis.clone(), 1).await;
        for _ in 0..3 {
            assert!(status(open(&down).await) >= 500);
        }
        // The limit here is 1: the next session is refused after the first has closed.
        let (grid, grid_closed) = fake_grid().await;
        let url = service_with_limit(grid, redis, 1).await;
        let (mut app, _) = open(&url).await.unwrap();
        app.close(None).await.unwrap();
        grid_closed.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let Err(tokio_tungstenite::tungstenite::Error::Http(res)) = open(&url).await else {
            panic!("let in past the limit");
        };
        assert_eq!(res.status(), 429);
        assert!((1..=3).contains(&res.headers()["retry-after"].to_str().unwrap().parse::<u64>().unwrap()));
    }

    #[tokio::test]
    async fn uses_the_configured_model_whatever_the_app_asks_for() {
        // fake_grid checks the model it is opened with is model-a, the first of REALTIME_MODELS.
        let (grid, grid_closed) = fake_grid().await;
        let url = service(grid).await;
        let (mut app, _) = connect_async(format!("{url}?model=model-b").into_client_request().unwrap()).await.unwrap();
        app.send(Message::Text("hello".into())).await.unwrap();
        assert_eq!(app.next().await.unwrap().unwrap(), Message::Text("echo hello".into()));
        app.close(None).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), grid_closed).await.expect("Grid socket closed").unwrap();
    }
}
