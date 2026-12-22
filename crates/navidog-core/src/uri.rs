use anyhow::{Context, Result, bail};
use url::Url;

use crate::config::{ConnectionConfig, Dialect, RedisConnectionMode, SslMode};

/// Result of parsing a standard database connection URI (`mysql://`, `postgres://`, `sqlite://`, `redis://`, `rediss://`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUri {
    pub config: ConnectionConfig,
    pub password: Option<String>,
}

/// Parses a database URI into a [`ConnectionConfig`] plus its extracted password (kept separate
/// from persisted config JSON).
pub fn parse_connection_uri(raw: &str) -> Result<ParsedUri> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("connection URI is empty");
    }

    let url = Url::parse(trimmed).with_context(|| format!("invalid connection URI: {trimmed}"))?;
    let scheme = url.scheme().to_ascii_lowercase();
    let dialect = match scheme.as_str() {
        "mysql" => Dialect::MySql,
        "mariadb" => Dialect::MariaDb,
        "postgres" | "postgresql" => Dialect::Postgres,
        "sqlite" | "sqlite3" | "file" => Dialect::Sqlite,
        "redis" | "rediss" => Dialect::Redis,
        other => bail!("unsupported URI scheme: {other}"),
    };

    if dialect == Dialect::Sqlite {
        let mut path = url.path().to_owned();
        if let Some(host) = url.host_str()
            && !host.is_empty()
            && host != "localhost"
        {
            path = format!("{host}{path}");
        }
        if path.is_empty() {
            bail!("sqlite URI must contain a file path");
        }
        let name = std::path::Path::new(&path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("SQLite")
            .to_owned();
        let mut config = ConnectionConfig::new(name, Dialect::Sqlite);
        config.sqlite_path = Some(path);
        return Ok(ParsedUri {
            config,
            password: None,
        });
    }

    let host = url.host_str().unwrap_or("127.0.0.1").to_owned();
    let port = url.port().unwrap_or_else(|| dialect.default_port());
    let username = percent_decode(url.username());
    let password = url.password().map(percent_decode);
    let database = url
        .path()
        .trim_start_matches('/')
        .split('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(percent_decode);

    let label = match &database {
        Some(db) => format!("{host}/{db}"),
        None => host.clone(),
    };

    let mut config = ConnectionConfig::new(label, dialect);
    config.host = host;
    config.port = port;
    if !username.is_empty() {
        config.username = username;
    }
    if dialect == Dialect::Redis {
        if scheme == "rediss" {
            config.ssl.enabled = true;
            config.ssl.mode = SslMode::VerifyFull;
        }
        if let Some(ref db_str) = database {
            let trimmed_db = db_str.trim().trim_start_matches("db").trim_start_matches("DB");
            if let Ok(idx) = trimmed_db.parse::<u32>() {
                config.redis.db = idx;
                config.database = Some(idx.to_string());
            } else {
                bail!("invalid Redis database index in URI path: {db_str}");
            }
        }
    } else {
        config.database = database;
    }

    for (k, v) in url.query_pairs() {
        match k.to_ascii_lowercase().as_str() {
            "sslmode" | "ssl-mode" => {
                let mode = match v.to_ascii_lowercase().as_str() {
                    "disable" => SslMode::Disable,
                    "prefer" => SslMode::Prefer,
                    "require" => SslMode::Require,
                    "verify-ca" => SslMode::VerifyCa,
                    "verify-full" | "verify_identity" => SslMode::VerifyFull,
                    _ => SslMode::Prefer,
                };
                config.ssl.enabled = mode != SslMode::Disable;
                config.ssl.mode = mode;
            }
            "charset" => config.charset = Some(v.into_owned()),
            "mode" if dialect == Dialect::Redis => {
                config.redis.mode = match v.to_ascii_lowercase().as_str() {
                    "sentinel" => RedisConnectionMode::Sentinel,
                    "cluster" => RedisConnectionMode::Cluster,
                    _ => RedisConnectionMode::Standalone,
                };
            }
            "master" | "sentinel_master" | "service_name" if dialect == Dialect::Redis => {
                let master = v.trim();
                if !master.is_empty() {
                    config.redis.sentinel_master_name = Some(master.to_owned());
                }
            }
            "nodes" if dialect == Dialect::Redis => {
                config.redis.nodes = v
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
            }
            "separator" | "key_separator" if dialect == Dialect::Redis => {
                if !v.is_empty() {
                    config.redis.key_separator = v.into_owned();
                }
            }
            "insecure" if dialect == Dialect::Redis => {
                if matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes") {
                    config.ssl.enabled = true;
                    config.ssl.mode = SslMode::Require;
                }
            }
            // Never persist plaintext Sentinel passwords into `connections.json`.
            "sentinelpassword" | "sentinel_password" if dialect == Dialect::Redis => {}
            _ => {
                config.extra_params.insert(k.into_owned(), v.into_owned());
            }
        }
    }

    Ok(ParsedUri { config, password })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3])
                && let Ok(val) = u8::from_str_radix(hex_str, 16)
            {
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_postgres_and_mysql_and_sqlite_uris() {
        let pg = parse_connection_uri(
            "postgres://alice:p%40ss@db.internal:5433/prod?sslmode=verify-full",
        )
        .unwrap();
        assert_eq!(pg.config.dialect, Dialect::Postgres);
        assert_eq!(pg.config.host, "db.internal");
        assert_eq!(pg.config.port, 5433);
        assert_eq!(pg.config.username, "alice");
        assert_eq!(pg.password.as_deref(), Some("p@ss"));
        assert_eq!(pg.config.database.as_deref(), Some("prod"));
        assert!(pg.config.ssl.enabled);
        assert_eq!(pg.config.ssl.mode, SslMode::VerifyFull);

        let my = parse_connection_uri("mysql://root@127.0.0.1/shop").unwrap();
        assert_eq!(my.config.dialect, Dialect::MySql);
        assert_eq!(my.config.port, 3306);
        assert_eq!(my.config.database.as_deref(), Some("shop"));

        let lite = parse_connection_uri("sqlite:///tmp/demo.db").unwrap();
        assert_eq!(lite.config.dialect, Dialect::Sqlite);
        assert_eq!(lite.config.sqlite_path.as_deref(), Some("/tmp/demo.db"));
    }

    #[test]
    fn parses_redis_and_rediss_uris() {
        let plain = parse_connection_uri("redis://default:s%40cret@cache.local:6380/3").unwrap();
        assert_eq!(plain.config.dialect, Dialect::Redis);
        assert_eq!(plain.config.host, "cache.local");
        assert_eq!(plain.config.port, 6380);
        assert_eq!(plain.config.username, "default");
        assert_eq!(plain.password.as_deref(), Some("s@cret"));
        assert_eq!(plain.config.redis.db, 3);
        assert_eq!(plain.config.database.as_deref(), Some("3"));
        assert!(!plain.config.ssl.enabled);

        let tls = parse_connection_uri(
            "rediss://:pw@sentinel.local:26379/0?mode=sentinel&master=mymaster&nodes=s1:26379,s2:26379&sslmode=verify-full",
        )
        .unwrap();
        assert_eq!(tls.config.dialect, Dialect::Redis);
        assert!(tls.config.ssl.enabled);
        assert_eq!(tls.config.ssl.mode, SslMode::VerifyFull);
        assert_eq!(tls.config.redis.mode, RedisConnectionMode::Sentinel);
        assert_eq!(
            tls.config.redis.sentinel_master_name.as_deref(),
            Some("mymaster")
        );
        assert_eq!(tls.config.redis.nodes, vec!["s1:26379", "s2:26379"]);
        assert_eq!(tls.password.as_deref(), Some("pw"));

        let tls_default = parse_connection_uri("rediss://secure.local:6379/1").unwrap();
        assert!(tls_default.config.ssl.enabled);
        assert_eq!(tls_default.config.ssl.mode, SslMode::VerifyFull);

        let tls_insecure = parse_connection_uri("rediss://selfsigned.local:6379?insecure=true").unwrap();
        assert!(tls_insecure.config.ssl.enabled);
        assert_eq!(tls_insecure.config.ssl.mode, SslMode::Require);

        let cluster = parse_connection_uri(
            "redis://c1:7000?mode=cluster&nodes=c2:7001,c3:7002&separator=/",
        )
        .unwrap();
        assert_eq!(cluster.config.redis.mode, RedisConnectionMode::Cluster);
        assert_eq!(cluster.config.redis.nodes, vec!["c2:7001", "c3:7002"]);
        assert_eq!(cluster.config.redis.key_separator, "/");

        assert!(parse_connection_uri("redis://127.0.0.1/notadb").is_err());
    }
}
