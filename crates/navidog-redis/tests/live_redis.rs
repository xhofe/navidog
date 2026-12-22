//! Live Redis integration tests driven by `NAVIDOG_REDIS_URL` (e.g. `redis://127.0.0.1:16379/0`).
//!
//! Run locally with:
//! ```bash
//! docker compose up -d --wait redis
//! NAVIDOG_REDIS_URL="redis://127.0.0.1:16379/0" cargo test -p navidog-redis -- --ignored --nocapture
//! ```

use std::io::Write;
use std::sync::Arc;
use std::time::Duration;

use flate2::write::GzEncoder;
use flate2::Compression;
use navidog_core::parse_connection_uri;
use navidog_db::{ConnectSecrets, Driver, Session};
use navidog_redis::{
    RedisCreateKeyRequest, RedisDriver, RedisMonitorEvent, RedisPubSubEvent, RedisSession,
    RedisValueEncoding,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

async fn open_live_session(read_only: bool) -> Option<Arc<RedisSession>> {
    let url = match std::env::var("NAVIDOG_REDIS_URL") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => return None,
    };
    let parsed = parse_connection_uri(&url).expect("valid NAVIDOG_REDIS_URL");
    let mut cfg = parsed.config;
    cfg.read_only = read_only;
    let secrets = ConnectSecrets {
        db_password: parsed.password,
        ssh_secret: None,
    };
    let session = RedisSession::connect(&cfg, &secrets)
        .await
        .expect("connect to live Redis");
    Some(Arc::new(session))
}

#[tokio::test]
#[ignore]
async fn live_redis_full_data_types_and_key_lifecycle() {
    let Some(session) = open_live_session(false).await else {
        eprintln!("NAVIDOG_REDIS_URL not set; skipping live Redis test");
        return;
    };

    // Use a dedicated logical DB (db5) so tests stay isolated and clean.
    let db = 5;
    session.flush_db(db).await.expect("flush test db");

    // 1. Ping, version, and DB discovery.
    session.ping().await.expect("ping");
    let version = session.server_version().await.expect("server_version");
    assert!(!version.is_empty(), "server version should not be empty");
    let dbs = session.list_dbs().await.expect("list_dbs");
    assert!(dbs.len() >= 16, "expected >=16 default logical DBs, got {}", dbs.len());

    // 2. String CRUD + JSON auto-detection + KEEPTTL preservation + atomic collision rejection.
    session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:user:1".into(),
            key_type: "string".into(),
            value: Some(r#"{"id":1,"name":"alice"}"#.into()),
            field: None,
            score: None,
            ttl_secs: Some(600),
        })
        .await
        .expect("create string key");

    // Creating an already-existing key must fail atomically without overwriting it.
    let dup_err = session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:user:1".into(),
            key_type: "hash".into(),
            value: Some("should-not-overwrite".into()),
            field: Some("f".into()),
            score: None,
            ttl_secs: None,
        })
        .await
        .expect_err("duplicate create_key must fail");
    assert!(dup_err.to_string().contains("already exists"));

    // Connection-state-mutating SELECT must be blocked on shared multiplexed connections.
    let sel_err = session
        .execute_commands(db, "SELECT 1")
        .await
        .expect_err("SELECT must be blocked on multiplexed connections");
    assert!(sel_err.to_string().contains("SELECT"));

    let detail = session
        .get_key_detail(db, "navidog:user:1")
        .await
        .expect("get string detail");
    assert_eq!(detail.key_type, "string");
    assert!(detail.ttl > 0 && detail.ttl <= 600);
    let sp = detail.string_value.expect("string payload");
    assert_eq!(sp.detected_encoding, RedisValueEncoding::Json);
    assert!(sp.decoded_preview.as_deref().unwrap_or("").contains("\"alice\""));

    // Updating string value without explicit TTL preserves existing TTL (KEEPTTL).
    session
        .set_string(db, "navidog:user:1", r#"{"id":1,"name":"bob"}"#, None)
        .await
        .expect("set_string KEEPTTL");
    let after_set = session.get_key_detail(db, "navidog:user:1").await.expect("detail");
    assert!(after_set.ttl > 0, "TTL should be preserved on set_string");

    // Gzipped binary string value auto-decompression preview.
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(br#"{"compressed":true,"items":[1,2,3]}"#)
        .unwrap();
    let gz_bytes = enc.finish().unwrap();
    {
        let raw_url = std::env::var("NAVIDOG_REDIS_URL").unwrap();
        let client = redis::Client::open(raw_url).expect("redis client");
        let mut conn = client
            .get_multiplexed_async_connection()
            .await
            .expect("multiplexed conn");
        let _: () = redis::cmd("SELECT").arg(db).query_async(&mut conn).await.unwrap();
        let _: () = redis::cmd("SET")
            .arg("navidog:blob:gz")
            .arg(gz_bytes)
            .query_async(&mut conn)
            .await
            .expect("SET gz bytes");
    }
    let gz_detail = session
        .get_key_detail(db, "navidog:blob:gz")
        .await
        .expect("gz detail");
    let gz_sp = gz_detail.string_value.expect("gz string payload");
    assert_eq!(gz_sp.detected_encoding, RedisValueEncoding::Gzip);
    assert!(
        gz_sp
            .decoded_preview
            .as_deref()
            .unwrap_or("")
            .contains("\"compressed\": true"),
        "expected pretty-printed decompressed JSON, got {:?}",
        gz_sp.decoded_preview
    );

    // 3. Hash CRUD.
    session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:hash:1".into(),
            key_type: "hash".into(),
            value: Some("admin".into()),
            field: Some("role".into()),
            score: None,
            ttl_secs: None,
        })
        .await
        .expect("create hash");
    session
        .hash_set(db, "navidog:hash:1", "email", "a@example.com")
        .await
        .expect("hash_set");
    let hpage = session
        .hash_scan(db, "navidog:hash:1", "0", "*", 50)
        .await
        .expect("hash_scan");
    assert_eq!(hpage.total, 2);
    assert_eq!(hpage.entries.len(), 2);
    let removed = session
        .hash_del(db, "navidog:hash:1", &["role".into()])
        .await
        .expect("hash_del");
    assert_eq!(removed, 1);

    // 4. List CRUD.
    session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:list:1".into(),
            key_type: "list".into(),
            value: Some("middle".into()),
            field: None,
            score: None,
            ttl_secs: None,
        })
        .await
        .expect("create list");
    session
        .list_push(db, "navidog:list:1", "first", true)
        .await
        .expect("LPUSH");
    session
        .list_push(db, "navidog:list:1", "last", false)
        .await
        .expect("RPUSH");
    session
        .list_set(db, "navidog:list:1", 1, "center")
        .await
        .expect("LSET");
    let lpage = session
        .list_range(db, "navidog:list:1", 0, 10)
        .await
        .expect("LRANGE");
    assert_eq!(lpage.total, 3);
    assert_eq!(lpage.items[0].value, "first");
    assert_eq!(lpage.items[1].value, "center");
    assert_eq!(lpage.items[2].value, "last");
    session
        .list_rem(db, "navidog:list:1", "center", 1)
        .await
        .expect("LREM");

    // 5. Set CRUD.
    session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:set:1".into(),
            key_type: "set".into(),
            value: Some("rust".into()),
            field: None,
            score: None,
            ttl_secs: None,
        })
        .await
        .expect("create set");
    session
        .set_add(db, "navidog:set:1", &["redis".into(), "sql".into()])
        .await
        .expect("SADD");
    let set_page = session
        .set_scan(db, "navidog:set:1", "0", "*", 50)
        .await
        .expect("SSCAN");
    assert_eq!(set_page.total, 3);
    session
        .set_rem(db, "navidog:set:1", &["sql".into()])
        .await
        .expect("SREM");

    // 6. Sorted Set (ZSet) CRUD & score sorting.
    session
        .create_key(&RedisCreateKeyRequest {
            db,
            key: "navidog:zset:1".into(),
            key_type: "zset".into(),
            value: Some("alice".into()),
            field: None,
            score: Some(10.0),
            ttl_secs: None,
        })
        .await
        .expect("create zset");
    session
        .zset_add(db, "navidog:zset:1", "bob", 25.5)
        .await
        .expect("ZADD");
    let zasc = session
        .zset_range(db, "navidog:zset:1", 0, 10, false)
        .await
        .expect("ZRANGE asc");
    assert_eq!(zasc.entries[0].member, "alice");
    let zdesc = session
        .zset_range(db, "navidog:zset:1", 0, 10, true)
        .await
        .expect("ZRANGE desc");
    assert_eq!(zdesc.entries[0].member, "bob");
    session
        .zset_rem(db, "navidog:zset:1", &["alice".into()])
        .await
        .expect("ZREM");

    // 7. Stream CRUD + Consumer Groups.
    let sid1 = session
        .stream_add(
            db,
            "navidog:stream:1",
            None,
            &[("event".into(), "signup".into()), ("user".into(), "1".into())],
        )
        .await
        .expect("XADD 1");
    let sid2 = session
        .stream_add(
            db,
            "navidog:stream:1",
            None,
            &[("event".into(), "purchase".into()), ("amount".into(), "42".into())],
        )
        .await
        .expect("XADD 2");
    let spage = session
        .stream_range(db, "navidog:stream:1", None, 10, true)
        .await
        .expect("XREVRANGE");
    assert_eq!(spage.total, 2);
    assert_eq!(spage.entries[0].id, sid2);
    assert_eq!(spage.entries[1].id, sid1);

    // Create a consumer group and inspect via XINFO GROUPS.
    session
        .execute_commands(db, "XGROUP CREATE navidog:stream:1 workers 0")
        .await
        .expect("XGROUP CREATE");
    let groups = session
        .stream_groups(db, "navidog:stream:1")
        .await
        .expect("XINFO GROUPS");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].name, "workers");

    let sdel = session
        .stream_del(db, "navidog:stream:1", &[sid1])
        .await
        .expect("XDEL");
    assert_eq!(sdel, 1);

    // 8. Non-blocking SCAN with pattern & TYPE filter + Rename + TTL + Delete.
    let scan_all = session
        .scan_keys(db, "0", "navidog:*", None, 200)
        .await
        .expect("SCAN all");
    assert!(scan_all.keys.len() >= 7, "expected >=7 keys, got {}", scan_all.keys.len());

    let scan_hashes = session
        .scan_keys(db, "0", "navidog:*", Some("hash"), 200)
        .await
        .expect("SCAN type=hash");
    assert!(scan_hashes.keys.iter().all(|k| k.key_type == "hash"));
    assert_eq!(scan_hashes.keys.len(), 1);

    session
        .set_ttl(db, "navidog:hash:1", 300)
        .await
        .expect("EXPIRE");
    session
        .set_ttl(db, "navidog:hash:1", -1)
        .await
        .expect("PERSIST");
    let h_after = session.get_key_detail(db, "navidog:hash:1").await.expect("detail");
    assert_eq!(h_after.ttl, -1);

    session
        .rename_key(db, "navidog:hash:1", "navidog:hash:renamed")
        .await
        .expect("RENAME");
    let deleted = session
        .delete_keys(db, &["navidog:hash:renamed".into()])
        .await
        .expect("DEL");
    assert_eq!(deleted, 1);

    // 9. Server INFO & SLOWLOG.
    let info = session.server_info().await.expect("INFO");
    assert!(!info.version.is_empty());
    assert!(info.total_keys >= 1);
    assert!(!info.sections.is_empty());

    let _slow = session.slowlog_get(16).await.expect("SLOWLOG GET");
    session.slowlog_reset().await.expect("SLOWLOG RESET");

    // 10. Read-only connection guard & navidog_db::Session trait compatibility.
    let ro = open_live_session(true).await.expect("ro session");
    let ro_err = ro
        .execute_commands(db, "SET navidog:blocked 1")
        .await
        .expect_err("read-only must block SET");
    assert!(ro_err.to_string().to_lowercase().contains("read-only"));

    // Driver trait connect + Session::execute_sql
    let url = std::env::var("NAVIDOG_REDIS_URL").unwrap();
    let parsed = parse_connection_uri(&url).unwrap();
    let driver = RedisDriver;
    let boxed = driver
        .connect(
            &parsed.config,
            &ConnectSecrets {
                db_password: parsed.password,
                ssh_secret: None,
            },
        )
        .await
        .expect("RedisDriver::connect");
    let exec = boxed
        .execute_sql(Some("db5"), "PING")
        .await
        .expect("Session::execute_sql PING");
    assert_eq!(exec.results.len(), 1);
    assert_eq!(exec.results[0].rows.len(), 1);

    // Clean up test DB.
    session.flush_db(db).await.expect("cleanup flush");
}

#[tokio::test]
#[ignore]
async fn live_redis_pubsub_and_monitor_streams() {
    let Some(session) = open_live_session(false).await else {
        eprintln!("NAVIDOG_REDIS_URL not set; skipping live Redis realtime test");
        return;
    };

    // 1. Real-time Pub/Sub (SUBSCRIBE + PSUBSCRIBE + PUBLISH + CancellationToken).
    let (tx, mut rx) = mpsc::channel::<RedisPubSubEvent>(32);
    let cancel = CancellationToken::new();
    let s_clone = Arc::clone(&session);
    let c_clone = cancel.clone();
    let handle = tokio::spawn(async move {
        let _ = s_clone
            .run_pubsub(
                vec!["navidog:ch".to_string()],
                vec!["navidog:pat:*".to_string()],
                c_clone,
                |ev| {
                    let _ = tx.try_send(ev);
                },
            )
            .await;
    });

    // Wait for Subscribed event.
    let first = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timeout waiting for subscribed")
        .expect("channel open");
    assert!(
        matches!(first, RedisPubSubEvent::Subscribed { .. }),
        "expected Subscribed, got {:?}",
        first
    );

    let receivers = session
        .publish("navidog:ch", "hello-pubsub")
        .await
        .expect("PUBLISH");
    assert!(receivers >= 1, "expected >=1 subscriber, got {receivers}");

    let msg_ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timeout waiting for pubsub message")
        .expect("channel open");
    match msg_ev {
        RedisPubSubEvent::Message {
            channel, payload, ..
        } => {
            assert_eq!(channel, "navidog:ch");
            assert_eq!(payload, "hello-pubsub");
        }
        other => panic!("expected Message, got {:?}", other),
    }

    // Pattern match test.
    session
        .publish("navidog:pat:42", "pattern-msg")
        .await
        .expect("PUBLISH pattern");
    let pat_ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timeout waiting for pattern message")
        .expect("channel open");
    match pat_ev {
        RedisPubSubEvent::Message {
            channel,
            pattern,
            payload,
            ..
        } => {
            assert_eq!(channel, "navidog:pat:42");
            assert_eq!(pattern.as_deref(), Some("navidog:pat:*"));
            assert_eq!(payload, "pattern-msg");
        }
        other => panic!("expected pattern Message, got {:?}", other),
    }

    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("pubsub task should exit cleanly")
        .expect("join ok");

    // 2. Real-time MONITOR stream.
    let (mtx, mut mrx) = mpsc::channel::<RedisMonitorEvent>(64);
    let mcancel = CancellationToken::new();
    let ms_clone = Arc::clone(&session);
    let mc_clone = mcancel.clone();
    let mhandle = tokio::spawn(async move {
        let _ = ms_clone
            .run_monitor(mc_clone, |ev| {
                let _ = mtx.try_send(ev);
            })
            .await;
    });

    let started = tokio::time::timeout(Duration::from_secs(5), mrx.recv())
        .await
        .expect("timeout waiting for monitor start")
        .expect("monitor channel open");
    assert!(
        matches!(started, RedisMonitorEvent::Started),
        "expected Monitor Started, got {:?}",
        started
    );

    // Issue a distinctive command and verify MONITOR captures it.
    let _ = session
        .execute_commands(5, "GET navidog:monitor_probe_key")
        .await
        .expect("probe GET");

    let mut saw_probe = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(2), mrx.recv()).await {
            if let RedisMonitorEvent::Line { line, .. } = ev {
                if line.contains("navidog:monitor_probe_key") {
                    saw_probe = true;
                    break;
                }
            }
        }
    }
    assert!(saw_probe, "MONITOR stream should capture GET navidog:monitor_probe_key");

    mcancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), mhandle)
        .await
        .expect("monitor task should exit cleanly")
        .expect("join ok");
}
