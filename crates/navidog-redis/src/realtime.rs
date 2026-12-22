//! Real-time streaming Redis connections for Pub/Sub and `MONITOR`.
//!
//! Each stream opens a dedicated non-multiplexed connection so blocking subscriptions
//! or `MONITOR` traffic never stalls normal key browsing or console commands.

use anyhow::{Context, Result, bail};
use chrono::Utc;
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;

use crate::connect::RedisTransport;
use crate::types::{RedisMonitorEvent, RedisPubSubEvent};

/// Runs a dedicated Pub/Sub subscription loop until `cancel` fires or the connection drops.
pub(crate) async fn run_pubsub<F>(
    transport: &RedisTransport,
    channels: Vec<String>,
    patterns: Vec<String>,
    cancel: CancellationToken,
    mut emit: F,
) -> Result<()>
where
    F: FnMut(RedisPubSubEvent),
{
    let clean_channels: Vec<String> = channels
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let clean_patterns: Vec<String> = patterns
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();

    if clean_channels.is_empty() && clean_patterns.is_empty() {
        bail!("Specify at least one channel or pattern to subscribe to");
    }

    // Race full setup (client resolution + dial + SUBSCRIBE/PSUBSCRIBE) against cancellation and timeout.
    let setup_timeout = transport.connect_timeout();
    let setup_fut = async {
        let client = transport.dedicated_client(0).await?;
        let mut pubsub = client
            .get_async_pubsub()
            .await
            .context("failed to open dedicated Redis Pub/Sub connection")?;

        for ch in &clean_channels {
            pubsub
                .subscribe(ch)
                .await
                .with_context(|| format!("failed to SUBSCRIBE to `{ch}`"))?;
        }
        for pat in &clean_patterns {
            pubsub
                .psubscribe(pat)
                .await
                .with_context(|| format!("failed to PSUBSCRIBE to `{pat}`"))?;
        }
        Ok::<_, anyhow::Error>(pubsub)
    };

    let mut pubsub = tokio::select! {
        _ = cancel.cancelled() => {
            emit(RedisPubSubEvent::Closed);
            return Ok(());
        }
        res = tokio::time::timeout(setup_timeout, setup_fut) => {
            res.context("timed out establishing Redis Pub/Sub subscription")??
        }
    };

    emit(RedisPubSubEvent::Subscribed {
        channels: clean_channels,
        patterns: clean_patterns,
    });

    let mut stream = pubsub.on_message();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                break;
            }
            next = stream.next() => {
                match next {
                    Some(msg) => {
                        let channel = msg.get_channel_name().to_owned();
                        let pattern = msg.get_pattern::<String>().ok();
                        let payload = match msg.get_payload::<Vec<u8>>() {
                            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                            Err(_) => String::new(),
                        };
                        emit(RedisPubSubEvent::Message {
                            channel,
                            pattern,
                            payload,
                            timestamp_ms: Utc::now().timestamp_millis(),
                        });
                    }
                    None => break,
                }
            }
        }
    }

    emit(RedisPubSubEvent::Closed);
    Ok(())
}

/// Runs a dedicated Redis `MONITOR` stream until `cancel` fires or the connection drops.
pub(crate) async fn run_monitor<F>(
    transport: &RedisTransport,
    cancel: CancellationToken,
    mut emit: F,
) -> Result<()>
where
    F: FnMut(RedisMonitorEvent),
{
    let setup_timeout = transport.connect_timeout();
    let setup_fut = async {
        let client = transport.dedicated_client(0).await?;
        client
            .get_async_monitor()
            .await
            .context("failed to open dedicated Redis MONITOR connection (check ACL permissions)")
    };

    let mut monitor = tokio::select! {
        _ = cancel.cancelled() => {
            emit(RedisMonitorEvent::Closed);
            return Ok(());
        }
        res = tokio::time::timeout(setup_timeout, setup_fut) => {
            res.context("timed out establishing Redis MONITOR stream")??
        }
    };

    emit(RedisMonitorEvent::Started);

    let mut stream = monitor.on_message::<String>();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                break;
            }
            next = stream.next() => {
                match next {
                    Some(line) => {
                        emit(RedisMonitorEvent::Line {
                            line,
                            timestamp_ms: Utc::now().timestamp_millis(),
                        });
                    }
                    None => break,
                }
            }
        }
    }

    emit(RedisMonitorEvent::Closed);
    Ok(())
}
