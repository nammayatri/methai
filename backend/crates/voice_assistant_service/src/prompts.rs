//! The system prompt from the apps' own databases, so it can change without an app release or a
//! deploy: `voice_assistant_prompt` in the rider app's (atlas_app) and the driver app's
//! (atlas_driver_offer_bpp), created by the nammayatri backend's migrations. A session gets the
//! active row for the user's city, else the active default row (no city); None when there is
//! neither, the database isn't set up or can't be read, and the caller falls back to
//! REALTIME_INSTRUCTIONS. Each city's answer is reused for PROMPT_CACHE_SECS, so an edit reaches new
//! sessions within that, and a session start costs no query most of the time.

use std::{sync::Arc, time::Duration};

use moka::future::Cache;
use sqlx::{PgPool, postgres::PgPoolOptions};

use crate::{common::log, environment::PromptDb, middleware::auth::App};

/// The newest active prompt for the city ($1), else the default (no city).
fn query(schema: &str) -> String {
    format!(
        "SELECT instructions FROM {schema}.voice_assistant_prompt \
         WHERE is_active AND (merchant_operating_city_id = $1 OR merchant_operating_city_id IS NULL) \
         ORDER BY merchant_operating_city_id IS NULL, version DESC LIMIT 1"
    )
}

fn schema(app: App) -> &'static str {
    match app {
        App::Rider => "atlas_app",
        App::Driver => "atlas_driver_offer_bpp",
    }
}

pub struct Prompts {
    rider: Option<PgPool>,
    driver: Option<PgPool>,
    /// (app, city or "") → the prompt, or None when there is no active row.
    cache: Cache<(App, String), Option<Arc<str>>>,
}

/// A pool that connects on first use: a database that is down at start-up doesn't stop the service.
fn pool(app: App, url: Option<&str>) -> Option<PgPool> {
    let url = url?;
    match PgPoolOptions::new().max_connections(4).acquire_timeout(Duration::from_secs(2)).connect_lazy(url) {
        Ok(pool) => {
            log(&format!("system prompt from the {} database", app.name()));
            Some(pool)
        }
        Err(e) => {
            log(&format!("system prompt: bad {} database url ({e}); using REALTIME_INSTRUCTIONS", app.name()));
            None
        }
    }
}

impl Prompts {
    pub fn new(db: &PromptDb) -> Self {
        Self {
            rider: pool(App::Rider, db.rider_url.as_ref().map(|u| u.0.as_str())),
            driver: pool(App::Driver, db.driver_url.as_ref().map(|u| u.0.as_str())),
            cache: Cache::builder().max_capacity(10_000).time_to_live(db.cache).build(),
        }
    }

    /// The prompt for `app` in `city`; None: use REALTIME_INSTRUCTIONS.
    pub async fn instructions(&self, app: App, city: Option<&str>) -> Option<String> {
        let pool = match app {
            App::Rider => self.rider.clone(),
            App::Driver => self.driver.clone(),
        }?;
        let city = city.unwrap_or_default().to_string();
        let key = (app, city.clone());
        let found = self
            .cache
            // Sessions starting together share one read; a failed read isn't kept, the next one retries.
            .try_get_with(key, async move {
                let sql = query(schema(app));
                let read = sqlx::query_scalar::<_, String>(&sql).bind(Some(city).filter(|c| !c.is_empty())).fetch_optional(&pool);
                match tokio::time::timeout(Duration::from_secs(3), read).await {
                    Ok(Ok(row)) => Ok(row.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).map(Arc::from)),
                    Ok(Err(e)) => Err(e.to_string()),
                    Err(_) => Err("timed out".to_string()),
                }
            })
            .await;
        match found {
            Ok(prompt) => prompt.map(|p| p.to_string()),
            Err(e) => {
                log(&format!("system prompt: can't read the {} database ({e}); using REALTIME_INSTRUCTIONS", app.name()));
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::environment::DbUrl;

    fn db(url: Option<&str>) -> PromptDb {
        PromptDb { rider_url: url.map(|u| DbUrl(u.into())), driver_url: None, cache: Duration::from_secs(60) }
    }

    #[tokio::test]
    async fn without_a_database_the_service_rules_are_used() {
        let prompts = Prompts::new(&db(None));
        assert_eq!(prompts.instructions(App::Rider, Some("c")).await, None);
        assert_eq!(prompts.instructions(App::Driver, None).await, None);
    }

    #[tokio::test]
    async fn an_unreachable_database_falls_back_instead_of_failing_the_session() {
        let prompts = Prompts::new(&db(Some("postgres://u:p@127.0.0.1:1/none")));
        assert_eq!(prompts.instructions(App::Rider, Some("c")).await, None);
    }

    #[test]
    fn each_app_reads_its_own_schema() {
        assert!(query(schema(App::Rider)).contains("FROM atlas_app.voice_assistant_prompt"));
        assert!(query(schema(App::Driver)).contains("FROM atlas_driver_offer_bpp.voice_assistant_prompt"));
    }

    /// Against a real Postgres: set TEST_DATABASE_URL (a scratch database; the test creates the
    /// atlas_app schema and table there, as the nammayatri migration does). Skipped otherwise.
    #[tokio::test]
    async fn picks_the_citys_active_prompt_else_the_default() {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else { return };
        let pool = PgPool::connect(&url).await.unwrap();
        let migration = include_str!("../tests/voice_assistant_prompt.sql");
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
        sqlx::raw_sql(
            "TRUNCATE atlas_app.voice_assistant_prompt;
             INSERT INTO atlas_app.voice_assistant_prompt (id, merchant_operating_city_id, version, instructions, is_active) VALUES
               ('p1', NULL, 1, 'default rules', true),
               ('p2', 'chennai', 1, 'old chennai rules', false),
               ('p3', 'chennai', 2, ' chennai rules ', true),
               ('p4', 'kochi', 1, 'kochi draft', false);",
        )
        .execute(&pool)
        .await
        .unwrap();
        let prompts = Prompts::new(&db(Some(&url)));
        assert_eq!(prompts.instructions(App::Rider, Some("chennai")).await.as_deref(), Some("chennai rules"));
        // Kochi has only an inactive draft, and an unknown city or none gets the default.
        assert_eq!(prompts.instructions(App::Rider, Some("kochi")).await.as_deref(), Some("default rules"));
        assert_eq!(prompts.instructions(App::Rider, None).await.as_deref(), Some("default rules"));
        // The driver database isn't set in this test.
        assert_eq!(prompts.instructions(App::Driver, Some("chennai")).await, None);
    }
}
