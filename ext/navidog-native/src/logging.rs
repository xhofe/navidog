//! Structured file logging with live-reloadable INFO / DEBUG filtering.

use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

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

static LOGGING_RUNTIME: OnceLock<Result<LoggingRuntime, String>> = OnceLock::new();
static DEBUG_ENABLED: AtomicBool = AtomicBool::new(false);

const INFO_DIRECTIVES: &str = "warn,navidog_native=info,navidog_core=info,navidog_db=info,navidog_mysql=info,navidog_postgres=info,navidog_sqlite=info,navidog_redis=info,navidog_sql=info,navidog_schema=info,navidog_mcp=info,navidog_ai=info";
const DEBUG_DIRECTIVES: &str = "info,hyper=warn,h2=warn,rustls=warn,tokio_util=warn,navidog_native=debug,navidog_core=debug,navidog_db=debug,navidog_mysql=debug,navidog_postgres=debug,navidog_sqlite=debug,navidog_redis=debug,navidog_sql=debug,navidog_schema=debug,navidog_mcp=debug,navidog_ai=debug";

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

fn ensure_initialized(initial_debug: bool) -> Result<&'static LoggingRuntime, String> {
    let res = LOGGING_RUNTIME.get_or_init(|| {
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

        // Use `try_init` so tests or an existing host subscriber never panic.
        let _ = tracing_subscriber::registry()
            .with(filter_layer)
            .with(fmt_layer)
            .try_init();

        DEBUG_ENABLED.store(initial_debug, Ordering::Relaxed);
        tracing::info!(
            debug_enabled = initial_debug,
            log_dir = %dir.display(),
            "navidog file logging initialized"
        );

        Ok(LoggingRuntime {
            handle,
            _guard: guard,
        })
    });

    res.as_ref().map_err(Clone::clone)
}

/// Initializes logging once with default INFO level if not already initialized.
pub fn init_default() {
    let _ = ensure_initialized(false);
}

/// Dynamically switches logging between basic INFO and detailed DEBUG diagnostics.
pub fn set_debug_logging(enabled: bool) -> Result<bool, String> {
    let runtime = ensure_initialized(enabled)?;
    let prev = DEBUG_ENABLED.swap(enabled, Ordering::Relaxed);
    runtime
        .handle
        .reload(build_env_filter(enabled))
        .map_err(|e| format!("failed to reload log filter: {e}"))?;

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
    let _ = ensure_initialized(is_debug_logging());
    opener::open(&dir)
        .map_err(|e| format!("failed to open log directory {}: {e}", dir.display()))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Produces a single-line, char-boundary-safe SQL preview for debug logs.
pub fn sql_preview(sql: &str) -> String {
    const MAX_CHARS: usize = 180;
    let mut out = String::new();
    let mut prev_ws = false;
    let mut count = 0usize;
    let mut truncated = false;

    for ch in sql.trim().chars() {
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
    fn sql_preview_collapses_whitespace_and_truncates_utf8_safely() {
        let short = sql_preview("SELECT  *\n  FROM\tusers   WHERE id = 1");
        assert_eq!(short, "SELECT * FROM users WHERE id = 1");

        let long_cjk = "查询".repeat(120);
        let preview = sql_preview(&long_cjk);
        assert!(preview.ends_with("..."));
        assert_eq!(preview.chars().count(), 183);
    }
}
