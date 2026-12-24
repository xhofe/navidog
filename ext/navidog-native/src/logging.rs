//! Structured file logging with live-reloadable INFO / DEBUG filtering and SQL redaction.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use navidog_core::app_data_root;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Registry, fmt, reload};

type ReloadHandle = reload::Handle<EnvFilter, Registry>;

struct LoggingRuntime {
    handle: ReloadHandle,
    // Keep the non-blocking file worker alive for the lifetime of the process.
    _guard: WorkerGuard,
}

static LOGGING_STATE: OnceLock<Mutex<Option<LoggingRuntime>>> = OnceLock::new();
static DEBUG_ENABLED: AtomicBool = AtomicBool::new(false);

const INFO_DIRECTIVES: &str = "warn,navidog_native=info,navidog_core=info,navidog_db=info,navidog_mysql=info,navidog_postgres=info,navidog_sqlite=info,navidog_redis=info,navidog_sql=info,navidog_schema=info,navidog_mcp=info,navidog_ai=info";
const DEBUG_DIRECTIVES: &str = "info,hyper=warn,h2=warn,rustls=warn,tokio_util=warn,navidog_native=debug,navidog_core=debug,navidog_db=debug,navidog_mysql=debug,navidog_postgres=debug,navidog_sqlite=debug,navidog_redis=debug,navidog_sql=debug,navidog_schema=debug,navidog_mcp=debug,navidog_ai=debug";

fn state_lock() -> &'static Mutex<Option<LoggingRuntime>> {
    LOGGING_STATE.get_or_init(|| Mutex::new(None))
}

/// Returns the canonical log directory under `<app_data_root>/logs`.
pub fn log_dir() -> PathBuf {
    app_data_root().join("logs")
}

/// Builds the `EnvFilter` for standard INFO logging or verbose DEBUG diagnostics.
pub fn build_env_filter(debug_enabled: bool) -> EnvFilter {
    let directives = if debug_enabled {
        DEBUG_DIRECTIVES
    } else {
        INFO_DIRECTIVES
    };
    EnvFilter::try_new(directives).unwrap_or_else(|_| EnvFilter::new("info"))
}

fn ensure_initialized_locked(
    slot: &mut Option<LoggingRuntime>,
    initial_debug: bool,
) -> Result<&LoggingRuntime, String> {
    if slot.is_none() {
        let dir = log_dir();
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create log directory {}: {e}", dir.display()))?;

        let file_appender = RollingFileAppender::builder()
            .rotation(Rotation::DAILY)
            .filename_prefix("navidog.log")
            .build(&dir)
            .map_err(|e| format!("failed to initialize rolling log file in {}: {e}", dir.display()))?;
        let (non_blocking, guard) = tracing_appender::non_blocking(file_appender);

        let (filter_layer, handle) = reload::Layer::new(build_env_filter(initial_debug));
        let fmt_layer = fmt::layer()
            .with_ansi(false)
            .with_target(true)
            .with_writer(non_blocking);

        tracing_subscriber::registry()
            .with(filter_layer)
            .with(fmt_layer)
            .try_init()
            .map_err(|e| format!("failed to attach file logger (global tracing subscriber already set): {e}"))?;

        DEBUG_ENABLED.store(initial_debug, Ordering::Relaxed);
        *slot = Some(LoggingRuntime {
            handle,
            _guard: guard,
        });
        tracing::info!(
            debug_enabled = initial_debug,
            log_dir = %dir.display(),
            "navidog file logging initialized"
        );
    }

    Ok(slot.as_ref().expect("logging runtime initialized"))
}

/// Initializes logging once with default INFO level if not already initialized.
/// Failures are left retryable so a later `set_debug_logging` or `open_log_dir` can retry.
pub fn init_default() {
    if let Ok(mut guard) = state_lock().lock() {
        let _ = ensure_initialized_locked(&mut guard, false);
    }
}

/// Dynamically switches logging between basic INFO and detailed DEBUG diagnostics.
pub fn set_debug_logging(enabled: bool) -> Result<bool, String> {
    let mut guard = state_lock()
        .lock()
        .map_err(|_| "logging state lock poisoned".to_owned())?;
    let runtime = ensure_initialized_locked(&mut guard, enabled)?;
    runtime
        .handle
        .reload(build_env_filter(enabled))
        .map_err(|e| format!("failed to reload log filter: {e}"))?;

    let prev = DEBUG_ENABLED.swap(enabled, Ordering::Relaxed);
    if prev != enabled {
        tracing::info!(
            debug_enabled = enabled,
            log_dir = %log_dir().display(),
            "logging level changed"
        );
    }
    Ok(enabled)
}

/// Returns whether verbose DEBUG logging is currently active.
pub fn is_debug_logging() -> bool {
    DEBUG_ENABLED.load(Ordering::Relaxed)
}

/// Ensures the log directory exists and opens it in the OS file manager.
pub fn open_log_dir() -> Result<String, String> {
    let dir = log_dir();
    fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create log directory {}: {e}", dir.display()))?;
    if let Ok(mut guard) = state_lock().lock() {
        let _ = ensure_initialized_locked(&mut guard, is_debug_logging());
    }
    opener::open(&dir)
        .map_err(|e| format!("failed to open log directory {}: {e}", dir.display()))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Strips SQL comments, redacts string/hex/numeric literals, collapses whitespace,
/// and truncates to a single-line char-boundary-safe diagnostic preview.
pub fn sql_preview(sql: &str) -> String {
    const MAX_CHARS: usize = 180;
    let redacted = redact_sql_literals(sql);
    let mut out = String::new();
    let mut prev_ws = false;
    let mut count = 0usize;
    let mut truncated = false;

    for ch in redacted.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                if count >= MAX_CHARS {
                    truncated = true;
                    break;
                }
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
        } else {
            if count >= MAX_CHARS {
                truncated = true;
                break;
            }
            out.push(ch);
            count += 1;
            prev_ws = false;
        }
    }

    if truncated {
        out.push_str("...");
    }
    out
}

/// Redacts SQL comments and literal values (`'...'`, `0x...`, standalone numbers) so
/// diagnostic logs preserve query shape without writing credentials or PII to disk.
fn redact_sql_literals(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len.min(256));
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        // Line comments: `-- ...` or `# ...`
        if (b == b'-' && i + 1 < len && bytes[i + 1] == b'-') || b == b'#' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Block comments: `/* ... */`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            out.push(' ');
            continue;
        }
        // Single-quoted SQL string literals (handling `''` and `\'` escapes)
        if b == b'\'' {
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                } else if bytes[i] == b'\'' {
                    i += 1;
                    if i < len && bytes[i] == b'\'' {
                        i += 1;
                    } else {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            out.push_str("'?'");
            continue;
        }
        // Double-quoted literals (MySQL without ANSI_QUOTES, SQLite DQS) — redact defensively
        if b == b'"' {
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    if i < len && bytes[i] == b'"' {
                        i += 1;
                    } else {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            out.push_str("\"?\"");
            continue;
        }
        // Dollar-quoted PostgreSQL literals (`$tag$...$tag$` or `$$...$$`)
        if b == b'$' {
            let mut end_tag = i + 1;
            while end_tag < len
                && (bytes[end_tag].is_ascii_alphanumeric() || bytes[end_tag] == b'_')
            {
                end_tag += 1;
            }
            if end_tag < len && bytes[end_tag] == b'$' {
                let tag = &sql[i..=end_tag];
                i = end_tag + 1;
                if let Some(close_rel) = sql[i..].find(tag) {
                    i += close_rel + tag.len();
                } else {
                    i = len;
                }
                out.push_str("'?'");
                continue;
            }
        }
        // Numeric and hex literals (`0xDEADBEEF`, `42`, `3.14`) when not part of an identifier
        let prev_is_ident = out
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        if b.is_ascii_digit() && !prev_is_ident {
            if b == b'0' && i + 1 < len && (bytes[i + 1] == b'x' || bytes[i + 1] == b'X') {
                i += 2;
                while i < len && bytes[i].is_ascii_hexdigit() {
                    i += 1;
                }
            } else {
                while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
            }
            out.push('?');
            continue;
        }

        // Regular UTF-8 character
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Sanitizes an error chain for default log output, avoiding embedded raw SQL statements
/// (such as SQLite's `SQL prepare error in: <sql>`) and single-quoted literal values.
pub fn sanitize_error(err: &anyhow::Error) -> String {
    let raw = err.root_cause().to_string();
    let stripped = if let Some(idx) = raw.find("SQL prepare error in:") {
        format!("{}SQL prepare error", &raw[..idx])
    } else {
        raw
    };
    sql_preview(&stripped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct SharedBuf(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuf {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn env_filter_switches_between_info_and_debug_for_navidog_targets() {
        let buf = SharedBuf::default();
        let make_writer = {
            let buf = buf.clone();
            move || buf.clone()
        };

        let (filter_layer, handle) = reload::Layer::new(build_env_filter(false));
        let subscriber = tracing_subscriber::registry()
            .with(filter_layer)
            .with(fmt::layer().with_ansi(false).with_writer(make_writer));

        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "navidog_native", "info_while_off");
            tracing::debug!(target: "navidog_native", "debug_while_off");

            handle.reload(build_env_filter(true)).unwrap();
            tracing::debug!(target: "navidog_native", "debug_while_on");

            handle.reload(build_env_filter(false)).unwrap();
            tracing::debug!(target: "navidog_native", "debug_after_off");
        });

        let output = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
        assert!(output.contains("info_while_off"));
        assert!(!output.contains("debug_while_off"));
        assert!(output.contains("debug_while_on"));
        assert!(!output.contains("debug_after_off"));
    }

    #[test]
    fn sql_preview_redacts_literals_and_comments_and_truncates_utf8_safely() {
        let preview = sql_preview(
            "/* secret note */ CREATE USER analyst PASSWORD 'super_secret' -- inline\n; SELECT \"mysql_secret\", * FROM users2 WHERE id = 42 AND token = 0xDEADBEEF AND bio = $$top secret$$",
        );
        assert!(!preview.contains("super_secret"));
        assert!(!preview.contains("mysql_secret"));
        assert!(!preview.contains("secret note"));
        assert!(!preview.contains("DEADBEEF"));
        assert!(!preview.contains("top secret"));
        assert!(preview.contains("CREATE USER analyst PASSWORD '?'"));
        assert!(preview.contains("SELECT \"?\", * FROM users2 WHERE id = ? AND token = ? AND bio = '?'"));

        let long_cjk = "查询".repeat(120);
        let truncated = sql_preview(&long_cjk);
        assert!(truncated.ends_with("..."));
        assert_eq!(truncated.chars().count(), 183);
    }

    #[test]
    fn sanitize_error_strips_sqlite_prepare_sql_and_literals() {
        let root = anyhow::anyhow!("no such table: missing_table");
        let wrapped = root.context("SQL prepare error in: INSERT INTO missing_table VALUES ('secret_val')");
        let sanitized = sanitize_error(&wrapped);
        assert!(!sanitized.contains("secret_val"));
        assert!(sanitized.contains("no such table: missing_table"));

        let direct = anyhow::anyhow!("SQL prepare error in: SELECT 'token123'");
        let direct_sanitized = sanitize_error(&direct);
        assert!(!direct_sanitized.contains("token123"));
        assert!(direct_sanitized.contains("SQL prepare error"));
    }
}
