//! Reads the active voice_assistant_prompt rows from the apps' databases.

use std::{sync::Arc, time::Duration};

use moka::future::Cache;
use sqlx::{PgPool, postgres::PgPoolOptions};

use crate::{common::log, environment::PromptDb, middleware::auth::App};

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Prompt {
    pub for_city: bool,
    pub instructions: Option<String>,
    pub app_context: Option<String>,
    pub min_app_version: Option<String>,
    /// The row's own version: breaks ties between equal min_app_versions newest-first.
    pub version: i64,
}

impl Prompt {
    fn cleaned(self) -> Self {
        let clean = |v: Option<String>| v.map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        Self {
            for_city: self.for_city,
            instructions: clean(self.instructions),
            app_context: clean(self.app_context),
            min_app_version: clean(self.min_app_version),
            version: self.version,
        }
    }
}

fn query(schema: &str) -> String {
    // 50 newest per scope, so a flood of default rows cannot starve the city's rows
    // (or vice versa) before min_app_version fitting even sees them.
    format!(
        "(SELECT merchant_operating_city_id IS NOT NULL, instructions, app_context, min_app_version, version \
          FROM {schema}.voice_assistant_prompt \
          WHERE is_active AND merchant_operating_city_id = $1 ORDER BY version DESC LIMIT 50) \
         UNION ALL \
         (SELECT merchant_operating_city_id IS NOT NULL, instructions, app_context, min_app_version, version \
          FROM {schema}.voice_assistant_prompt \
          WHERE is_active AND merchant_operating_city_id IS NULL ORDER BY version DESC LIMIT 50) \
         ORDER BY version DESC"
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
    cache: Cache<(App, String), Arc<[Prompt]>>,
}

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

    pub async fn prompts(&self, app: App, city: Option<&str>) -> Arc<[Prompt]> {
        let Some(pool) = (match app {
            App::Rider => self.rider.clone(),
            App::Driver => self.driver.clone(),
        }) else {
            return Arc::from([]);
        };
        let city = city.unwrap_or_default().to_string();
        let key = (app, city.clone());
        let found = self
            .cache
            .try_get_with(key, async move {
                let sql = query(schema(app));
                type Row = (bool, Option<String>, Option<String>, Option<String>, i64);
                let read = sqlx::query_as::<_, Row>(&sql).bind(Some(city).filter(|c| !c.is_empty())).fetch_all(&pool);
                match tokio::time::timeout(Duration::from_secs(3), read).await {
                    Ok(Ok(rows)) => Ok(rows
                        .into_iter()
                        .map(|(for_city, instructions, app_context, min_app_version, version)| Prompt { for_city, instructions, app_context, min_app_version, version }.cleaned())
                        .collect::<Arc<[Prompt]>>()),
                    Ok(Err(e)) => Err(e.to_string()),
                    Err(_) => Err("timed out".to_string()),
                }
            })
            .await;
        match found {
            Ok(rows) => rows,
            Err(e) => {
                log(&format!("system prompt: can't read the {} database ({e}); using the app's and REALTIME_INSTRUCTIONS", app.name()));
                Arc::from([])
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
        assert!(prompts.prompts(App::Rider, Some("c")).await.is_empty());
        assert!(prompts.prompts(App::Driver, None).await.is_empty());
    }

    #[tokio::test]
    async fn an_unreachable_database_falls_back_instead_of_failing_the_session() {
        let prompts = Prompts::new(&db(Some("postgres://u:p@127.0.0.1:1/none")));
        assert!(prompts.prompts(App::Rider, Some("c")).await.is_empty());
    }

    #[test]
    fn each_app_reads_its_own_schema() {
        assert!(query(schema(App::Rider)).contains("FROM atlas_app.voice_assistant_prompt"));
        assert!(query(schema(App::Driver)).contains("FROM atlas_driver_offer_bpp.voice_assistant_prompt"));
    }

    #[tokio::test]
    async fn reads_the_citys_active_rows_and_the_default_ones() {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else { return };
        let pool = PgPool::connect(&url).await.unwrap();
        let migration = include_str!("../tests/voice_assistant_prompt.sql");
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
        sqlx::raw_sql(
            "TRUNCATE atlas_app.voice_assistant_prompt;
             INSERT INTO atlas_app.voice_assistant_prompt (id, merchant_operating_city_id, version, app_context, instructions, min_app_version, is_active) VALUES
               ('p1', NULL, 1, 'default context', 'default rules', NULL, true),
               ('p2', 'chennai', 1, 'old chennai', NULL, NULL, false),
               ('p3', 'chennai', 2, ' chennai ', NULL, NULL, true),
               ('p4', 'chennai', 3, 'chennai with airport', NULL, '3.7.0', true),
               ('p5', 'kochi', 1, 'kochi draft', NULL, NULL, false);",
        )
        .execute(&pool)
        .await
        .unwrap();
        let prompts = Prompts::new(&db(Some(&url)));
        let chennai = prompts.prompts(App::Rider, Some("chennai")).await;
        let contexts: Vec<_> = chennai.iter().map(|p| (p.for_city, p.app_context.as_deref().unwrap())).collect();
        assert_eq!(contexts, vec![(true, "chennai with airport"), (true, "chennai"), (false, "default context")]);
        let kochi = prompts.prompts(App::Rider, Some("kochi")).await;
        assert_eq!(kochi.iter().map(|p| p.for_city).collect::<Vec<_>>(), vec![false]);
        assert!(prompts.prompts(App::Driver, Some("chennai")).await.is_empty());
    }
}
