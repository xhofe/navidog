//! Regression tests for password-protected Redis servers.
//!
//! A server with `requirepass` replies `NOAUTH` to an unauthenticated `PING`.
//! That reply must surface as an error so connection testing does not report
//! success when the password field was left empty.

use navidog_core::parse_connection_uri;
use navidog_db::{ConnectSecrets, Session};
use navidog_redis::RedisSession;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

/// Spawns a minimal fake Redis that requires the password `secret`.
async fn spawn_password_protected_redis() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake Redis");
    let port = listener.local_addr().expect("fake Redis addr").port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(handle_connection(stream));
        }
    });
    port
}

async fn handle_connection(stream: TcpStream) {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut authenticated = false;
    loop {
        let Some(argv) = read_command(&mut reader).await else {
            break;
        };
        let command = argv.first().map(|s| s.to_ascii_uppercase());
        let reply: &[u8] = match command.as_deref() {
            // Client libraries may identify themselves before authenticating.
            Some("CLIENT") => b"+OK\r\n",
            Some("AUTH") => {
                if argv.last().map(String::as_str) == Some("secret") {
                    authenticated = true;
                    b"+OK\r\n"
                } else {
                    b"-WRONGPASS invalid username-password pair or user is disabled.\r\n"
                }
            }
            _ if !authenticated => b"-NOAUTH Authentication required.\r\n",
            Some("PING") => b"+PONG\r\n",
            _ => b"-ERR unknown command\r\n",
        };
        if write.write_all(reply).await.is_err() {
            break;
        }
    }
}

/// Reads one RESP array command, returning its arguments.
async fn read_command(
    reader: &mut BufReader<tokio::net::tcp::OwnedReadHalf>,
) -> Option<Vec<String>> {
    let mut line = String::new();
    if reader.read_line(&mut line).await.ok()? == 0 {
        return None;
    }
    let count: usize = line.trim().strip_prefix('*')?.parse().ok()?;
    let mut argv = Vec::with_capacity(count);
    for _ in 0..count {
        let mut len_line = String::new();
        reader.read_line(&mut len_line).await.ok()?;
        let len: usize = len_line.trim().strip_prefix('$')?.parse().ok()?;
        let mut buf = vec![0u8; len + 2];
        tokio::io::AsyncReadExt::read_exact(reader, &mut buf)
            .await
            .ok()?;
        argv.push(String::from_utf8_lossy(&buf[..len]).into_owned());
    }
    Some(argv)
}

async fn connect(port: u16, password: Option<&str>) -> RedisSession {
    let parsed = parse_connection_uri(&format!("redis://127.0.0.1:{port}/0"))
        .expect("valid Redis URI");
    let secrets = ConnectSecrets {
        db_password: password.map(str::to_owned),
        ssh_secret: None,
    };
    RedisSession::connect(&parsed.config, &secrets)
        .await
        .expect("connect to fake Redis")
}

#[tokio::test]
async fn ping_without_password_fails_on_password_protected_server() {
    let port = spawn_password_protected_redis().await;
    let session = connect(port, None).await;
    let err = session
        .ping()
        .await
        .expect_err("ping without a password must fail");
    assert!(
        err.to_string().contains("NOAUTH"),
        "expected NOAUTH error, got: {err}"
    );
}

#[tokio::test]
async fn ping_with_password_succeeds_on_password_protected_server() {
    let port = spawn_password_protected_redis().await;
    let session = connect(port, Some("secret")).await;
    session
        .ping()
        .await
        .expect("ping with the correct password must succeed");
}
