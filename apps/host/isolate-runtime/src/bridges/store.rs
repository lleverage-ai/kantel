use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use bytes::Bytes;
use serde_json::Value;

use super::{Charge, Target, dial, read_body, valid_sha};

/// Idle keep-alive connections kept for the store bridge (within kantel-host's 16 concurrent store turns).
const STORE_MAX_IDLE: usize = 8;
/// Shorter than kantel-host's 5-minute store timeout so idle connections cycle before the host drops them.
const STORE_IDLE_TTL: Duration = Duration::from_secs(30);

type Http1Sender = hyper::client::conn::http1::SendRequest<http_body_util::Full<Bytes>>;

struct IdleConn {
    sender: Http1Sender,
    idle_since: Instant,
}

/// A small idle HTTP/1.1 keep-alive pool for one bridge target. Active connections are unbounded; up to `max_idle`
/// clean connections are kept between requests.
struct Pool {
    target: Target,
    /// When set (the process's shared multi-threaded I/O runtime), sockets and hyper's connection drivers live on it
    /// rather than on an isolate's per-thread runtime, so a pooled connection keeps working after the isolate that
    /// opened it parks in V8 or exits.
    io: Option<tokio::runtime::Handle>,
    idle: Mutex<Vec<IdleConn>>,
    max_idle: usize,
    idle_ttl: Duration,
}

impl Pool {
    fn new(target: Target, io: Option<tokio::runtime::Handle>) -> Pool {
        Pool::with_limits(target, io, STORE_MAX_IDLE, STORE_IDLE_TTL)
    }

    fn with_limits(
        target: Target,
        io: Option<tokio::runtime::Handle>,
        max_idle: usize,
        idle_ttl: Duration,
    ) -> Pool {
        Pool {
            target,
            io,
            idle: Mutex::new(Vec::new()),
            max_idle,
            idle_ttl,
        }
    }

    async fn dial_http1(&self) -> Result<Http1Sender> {
        let connect = |target: Target| async move {
            let stream = dial(&target).await?;
            let (sender, conn) =
                hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
            tokio::spawn(conn);
            Ok::<_, anyhow::Error>(sender)
        };
        if let Some(io) = &self.io {
            let target = self.target.clone();
            io.spawn(connect(target))
                .await
                .map_err(|e| anyhow!("store dial task: {e}"))?
        } else {
            connect(self.target.clone()).await
        }
    }

    fn take_idle(&self) -> Option<Http1Sender> {
        let mut idle = self.idle.lock().unwrap();
        let now = Instant::now();
        while let Some(conn) = idle.pop() {
            if !conn.sender.is_closed()
                && now.saturating_duration_since(conn.idle_since) < self.idle_ttl
            {
                return Some(conn.sender);
            }
        }
        None
    }

    fn put_idle(&self, sender: Http1Sender) {
        if self.max_idle == 0 || sender.is_closed() {
            return;
        }
        let mut idle = self.idle.lock().unwrap();
        let now = Instant::now();
        idle.retain(|c| {
            !c.sender.is_closed() && now.saturating_duration_since(c.idle_since) < self.idle_ttl
        });
        while idle.len() >= self.max_idle {
            idle.remove(0);
        }
        idle.push(IdleConn {
            sender,
            idle_since: now,
        });
    }

    /// Send one HTTP/1.1 request over a pooled or fresh connection and read the whole response directly into a
    /// `Vec<u8>`, charging its bytes as they arrive against `charge` (if any) and refusing past `cap`.
    ///
    /// Connections that closed while idle are discarded before sending (`ready()` fails, safe for any request). If a
    /// reused connection fails mid-send because the peer closed it concurrently, only an `idempotent` request is
    /// retried once on a fresh connection.
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
        mut body: Bytes,
        cap: usize,
        charge: Option<&mut Charge>,
        idempotent: bool,
    ) -> Result<(hyper::StatusCode, hyper::HeaderMap, Vec<u8>)> {
        let mut resp_and_conn = None;
        while let Some(mut sender) = self.take_idle() {
            if sender.ready().await.is_err() {
                continue;
            }
            let attempt_body = if idempotent {
                body.clone()
            } else {
                std::mem::take(&mut body)
            };
            let req = build_request(method, uri, headers, attempt_body)?;
            match sender.send_request(req).await {
                Ok(resp) => {
                    resp_and_conn = Some((resp, sender));
                    break;
                }
                Err(e) if idempotent && is_stale_conn_error(&e) => {
                    // Drop the stale connection and dial one fresh connection below rather than cycling through
                    // other idle connections that may have died in the same host restart.
                    break;
                }
                Err(e) => return Err(e.into()),
            }
        }
        let (resp, sender) = match resp_and_conn {
            Some(pair) => {
                drop(body);
                pair
            }
            None => {
                let mut sender = self.dial_http1().await?;
                sender.ready().await?;
                let req = build_request(method, uri, headers, body)?;
                let resp = sender.send_request(req).await?;
                (resp, sender)
            }
        };
        let status = resp.status();
        let version = resp.version();
        let resp_headers = resp.headers().clone();
        // Store responses come from kantel-host with exact file Content-Length, so we can charge and reserve_exact
        // once instead of growing through power-of-two Vec doublings and leaving slack capacity in V8.
        let data = read_body(resp.into_body(), cap, charge, true).await?;
        if status.is_success()
            && !connection_will_close(version, &resp_headers)
            && !sender.is_closed()
        {
            self.put_idle(sender);
        }
        Ok((status, resp_headers, data))
    }
}

fn build_request(
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Bytes,
) -> Result<hyper::Request<http_body_util::Full<Bytes>>> {
    let mut builder = hyper::Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "kantel");
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    Ok(builder.body(http_body_util::Full::new(body))?)
}

fn connection_will_close(version: hyper::Version, headers: &hyper::HeaderMap) -> bool {
    let mut has_close = false;
    let mut has_keep_alive = false;
    for value in headers.get_all(hyper::header::CONNECTION) {
        if let Ok(s) = value.to_str() {
            for token in s.split(',') {
                let t = token.trim();
                if t.eq_ignore_ascii_case("close") {
                    has_close = true;
                } else if t.eq_ignore_ascii_case("keep-alive") {
                    has_keep_alive = true;
                }
            }
        }
    }
    if has_close {
        return true;
    }
    version < hyper::Version::HTTP_11 && !has_keep_alive
}

fn is_stale_conn_error(e: &hyper::Error) -> bool {
    if e.is_incomplete_message() || e.is_closed() || e.is_canceled() {
        return true;
    }
    std::error::Error::source(e)
        .and_then(|s| s.downcast_ref::<std::io::Error>())
        .is_some_and(|io| {
            matches!(
                io.kind(),
                std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::UnexpectedEof
                    | std::io::ErrorKind::NotConnected
            )
        })
}

/// The largest blob kantel-host's store keeps (its maxBlob). A larger one is refused here, before it is sent: a host
/// from before it refused them kept the first 256 MiB and answered as if that were the file.
pub const MAX_BLOB: usize = 256 * 1024 * 1024;

pub struct Store {
    pool: Pool,
}

impl Store {
    pub fn new(target: Target) -> Store {
        Store {
            pool: Pool::new(target, None),
        }
    }

    /// A store whose pooled connections are dialled and driven on `io` (the process's shared I/O runtime), so any
    /// isolate thread can safely reuse connections opened by another.
    pub fn with_runtime(target: Target, io: tokio::runtime::Handle) -> Store {
        Store {
            pool: Pool::new(target, Some(io)),
        }
    }

    /// Read a blob, capped at `cap` (the sandbox's memory) and charged against its budget — not the egress body cap,
    /// which is unrelated to the host's 256 MiB blob limit (review finding M7).
    pub async fn get(&self, sha: &str, cap: usize, charge: Option<&mut Charge>) -> Result<Vec<u8>> {
        if !valid_sha(sha) {
            bail!("blob: not a SHA-256 digest");
        }
        let (status, _, data) = self
            .pool
            .request(
                "GET",
                &format!("/blobs/{sha}"),
                &[],
                Bytes::new(),
                cap,
                charge,
                true,
            )
            .await?;
        if !status.is_success() {
            bail!("blob {sha}: {status}");
        }
        Ok(data)
    }

    pub async fn put(&self, bytes: Vec<u8>) -> Result<String> {
        if bytes.len() > MAX_BLOB {
            bail!(
                "file too large ({} bytes; an isolate's files are at most {} MiB each)",
                bytes.len(),
                MAX_BLOB >> 20
            );
        }
        let (status, _, data) = self
            .pool
            .request(
                "PUT",
                "/blobs",
                &[("content-type", "application/octet-stream")],
                Bytes::from(bytes),
                1024,
                None,
                // Content-addressed by SHA-256: putting the same bytes twice is idempotent.
                true,
            )
            .await?;
        if !status.is_success() {
            bail!("put blob: {status}");
        }
        let v: Value = serde_json::from_slice(&data)?;
        Ok(v["sha"]
            .as_str()
            .ok_or_else(|| anyhow!("put blob: no sha"))?
            .to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::{AsyncRead, AsyncWrite};

    use super::*;
    use crate::bridges::tests::proxy;
    use crate::limits::Budget;

    #[tokio::test]
    async fn a_blob_larger_than_the_store_keeps_is_refused_before_it_is_sent() {
        let (target, head) = proxy().await;
        let err = Store::new(target)
            .put(vec![0; MAX_BLOB + 1])
            .await
            .unwrap_err();
        assert!(err.to_string().contains("file too large"), "{err:#}");
        assert!(!head.is_finished());
    }

    /// Minimal HTTP/1.1 keep-alive blob store over TCP or Unix socket, counting accepted connections.
    struct MockStore {
        target: Target,
        conns: Arc<AtomicUsize>,
        task: tokio::task::JoinHandle<()>,
        handlers: Arc<Mutex<Vec<tokio::task::AbortHandle>>>,
    }

    impl Drop for MockStore {
        fn drop(&mut self) {
            self.task.abort();
            for h in self.handlers.lock().unwrap().drain(..) {
                h.abort();
            }
        }
    }

    async fn start_mock_store(unix_path: Option<PathBuf>, close_each: bool) -> MockStore {
        use sha2::Digest;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let conns = Arc::new(AtomicUsize::new(0));
        let blobs: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        let handlers: Arc<Mutex<Vec<tokio::task::AbortHandle>>> = Arc::new(Mutex::new(Vec::new()));

        async fn serve_stream<S: AsyncRead + AsyncWrite + Unpin>(
            stream: S,
            blobs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
            close_each: bool,
        ) {
            let mut reader = BufReader::new(stream);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => return,
                    Ok(_) => {}
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let mut content_len = 0usize;
                loop {
                    let mut h = String::new();
                    match reader.read_line(&mut h).await {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {}
                    }
                    if h == "\r\n" || h == "\n" {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 && reader.read_exact(&mut body).await.is_err() {
                    return;
                }
                let conn_hdr = if close_each {
                    "connection: close\r\n"
                } else {
                    ""
                };
                let (status, resp_body) = if method == "PUT" && path == "/blobs" {
                    let sha = hex::encode(sha2::Sha256::digest(&body));
                    blobs.lock().unwrap().insert(sha.clone(), body);
                    ("200 OK", format!("{{\"sha\":\"{sha}\"}}").into_bytes())
                } else if method == "GET"
                    && let Some(sha) = path.strip_prefix("/blobs/")
                {
                    match blobs.lock().unwrap().get(sha).cloned() {
                        Some(b) => ("200 OK", b),
                        None => ("404 Not Found", b"not found".to_vec()),
                    }
                } else {
                    ("404 Not Found", b"not found".to_vec())
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\n{conn_hdr}\r\n",
                    resp_body.len()
                );
                let inner = reader.get_mut();
                if inner.write_all(head.as_bytes()).await.is_err()
                    || inner.write_all(&resp_body).await.is_err()
                    || inner.flush().await.is_err()
                {
                    return;
                }
                if close_each {
                    return;
                }
            }
        }

        let (target, task) = if let Some(path) = unix_path {
            let _ = std::fs::remove_file(&path);
            let listener = tokio::net::UnixListener::bind(&path).unwrap();
            let c = conns.clone();
            let b = blobs.clone();
            let hs = handlers.clone();
            let task = tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    c.fetch_add(1, Ordering::SeqCst);
                    let h = tokio::spawn(serve_stream(stream, b.clone(), close_each));
                    hs.lock().unwrap().push(h.abort_handle());
                }
            });
            (Target::Unix(path), task)
        } else {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target = Target::Tcp(listener.local_addr().unwrap().to_string());
            let c = conns.clone();
            let b = blobs.clone();
            let hs = handlers.clone();
            let task = tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    c.fetch_add(1, Ordering::SeqCst);
                    let h = tokio::spawn(serve_stream(stream, b.clone(), close_each));
                    hs.lock().unwrap().push(h.abort_handle());
                }
            });
            (target, task)
        };
        MockStore {
            target,
            conns,
            task,
            handlers,
        }
    }

    #[tokio::test]
    async fn store_reuses_keep_alive_connection_over_tcp_and_unix() {
        let dir = PathBuf::from("/tmp").join(format!("kt-br-reuse-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("s.sock");

        for unix_path in [None, Some(sock.clone())] {
            let server = start_mock_store(unix_path, false).await;
            let store = Store::new(server.target.clone());
            for i in 0..20 {
                let payload = format!("blob-{i}").into_bytes();
                let sha = store.put(payload.clone()).await.unwrap();
                let got = store.get(&sha, 1024, None).await.unwrap();
                assert_eq!(got, payload);
            }
            assert_eq!(
                server.conns.load(Ordering::SeqCst),
                1,
                "40 sequential put/get requests should reuse one connection"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn store_recovers_when_host_closes_an_idle_connection() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = Target::Tcp(listener.local_addr().unwrap().to_string());
        let conns = Arc::new(AtomicUsize::new(0));
        let c = conns.clone();
        let server = tokio::spawn(async move {
            // Serve two connections: each answers one GET (without Connection: close) and then drops the socket
            // once idle, simulating a server-side idle timeout.
            for body in [&b"first"[..], &b"second"[..]] {
                let (mut sock, _) = listener.accept().await.unwrap();
                c.fetch_add(1, Ordering::SeqCst);
                let mut head = Vec::new();
                let mut buf = [0u8; 512];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    head.extend_from_slice(&buf[..n]);
                }
                let resp = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", body.len());
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(body).await.unwrap();
                // Wait briefly so the client puts the connection in its idle pool, then close without warning.
                tokio::time::sleep(Duration::from_millis(20)).await;
                drop(sock);
            }
        });

        let store = Store::new(target);
        let sha = "a".repeat(64);
        assert_eq!(store.get(&sha, 1024, None).await.unwrap(), b"first");
        // Wait for the server to close the idle socket.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(store.get(&sha, 1024, None).await.unwrap(), b"second");
        assert_eq!(conns.load(Ordering::SeqCst), 2);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn pool_retries_idempotent_but_never_non_idempotent_on_mid_send_close() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // Server answers request 1 keep-alive, then on request 2 reads the request line, increments `second_seen`,
        // and closes without replying (a concurrent close or crash after receiving bytes). A third connection
        // answers 200 if the client retries.
        async fn run_case(idempotent: bool) -> (Result<Vec<u8>>, usize, usize) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target = Target::Tcp(listener.local_addr().unwrap().to_string());
            let conns = Arc::new(AtomicUsize::new(0));
            let second_seen = Arc::new(AtomicUsize::new(0));
            let c = conns.clone();
            let s = second_seen.clone();
            let server = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                c.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await.unwrap();
                sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")
                    .await
                    .unwrap();
                // Wait for the second request on the SAME reused socket, count it, and drop without answering.
                if let Ok(n) = sock.read(&mut buf).await
                    && n > 0
                {
                    s.fetch_add(1, Ordering::SeqCst);
                }
                drop(sock);
                // If the client retries on a fresh connection, answer it.
                if let Ok(Ok((mut sock2, _))) =
                    tokio::time::timeout(Duration::from_millis(200), listener.accept()).await
                {
                    c.fetch_add(1, Ordering::SeqCst);
                    let _ = sock2.read(&mut buf).await.unwrap();
                    s.fetch_add(1, Ordering::SeqCst);
                    sock2
                        .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\nretried")
                        .await
                        .unwrap();
                }
            });

            let pool = Pool::new(target, None);
            let (_, _, first) = pool
                .request("GET", "/one", &[], Bytes::new(), 1024, None, true)
                .await
                .unwrap();
            assert_eq!(first, b"ok");
            let res = pool
                .request(
                    if idempotent { "PUT" } else { "POST" },
                    "/two",
                    &[],
                    Bytes::from_static(b"payload"),
                    1024,
                    None,
                    idempotent,
                )
                .await
                .map(|(_, _, data)| data);
            server.await.unwrap();
            (
                res,
                conns.load(Ordering::SeqCst),
                second_seen.load(Ordering::SeqCst),
            )
        }

        // Idempotent request retries once on a fresh connection and succeeds.
        let (ok_res, ok_conns, ok_seen) = run_case(true).await;
        assert_eq!(ok_res.unwrap(), b"retried");
        assert_eq!(ok_conns, 2);
        assert_eq!(ok_seen, 2);

        // Non-idempotent request must NOT be sent twice once bytes went onto the wire.
        let (err_res, err_conns, err_seen) = run_case(false).await;
        assert!(err_res.is_err());
        assert_eq!(err_conns, 1);
        assert_eq!(err_seen, 1);
    }

    #[tokio::test]
    async fn store_recovers_after_host_agent_restarts_unix_socket() {
        let dir = PathBuf::from("/tmp").join(format!("kt-br-rst-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("s.sock");

        let server1 = start_mock_store(Some(sock.clone()), false).await;
        let store = Store::new(server1.target.clone());
        let sha1 = store.put(b"before-restart".to_vec()).await.unwrap();
        assert_eq!(
            store.get(&sha1, 1024, None).await.unwrap(),
            b"before-restart"
        );
        assert_eq!(server1.conns.load(Ordering::SeqCst), 1);

        // Stop the first host agent and bind a fresh listener at the exact same socket path.
        drop(server1);
        let server2 = start_mock_store(Some(sock.clone()), false).await;
        let sha2 = store.put(b"after-restart".to_vec()).await.unwrap();
        assert_eq!(
            store.get(&sha2, 1024, None).await.unwrap(),
            b"after-restart"
        );
        assert_eq!(server2.conns.load(Ordering::SeqCst), 1);

        drop(server2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_with_runtime_reuses_connection_after_caller_runtime_exits() {
        // Simulates two isolate threads (each with its own current_thread runtime) sharing one Engine::store
        // backed by the shared multi-threaded I/O runtime: dropping isolate 1's runtime must not hang isolate 2.
        let io = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let server = io.block_on(start_mock_store(None, false));
        let store = Arc::new(Store::with_runtime(
            server.target.clone(),
            io.handle().clone(),
        ));

        let sha = {
            let rt1 = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt1.block_on(store.put(b"cross-runtime".to_vec())).unwrap()
        }; // rt1 is dropped completely here

        let rt2 = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let got = rt2
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(2), store.get(&sha, 1024, None)).await
            })
            .expect("second runtime should not hang")
            .unwrap();
        assert_eq!(got, b"cross-runtime");
        assert_eq!(
            server.conns.load(Ordering::SeqCst),
            1,
            "second isolate runtime should reuse the connection opened on the shared io runtime"
        );
        drop(server);
    }

    #[tokio::test]
    async fn pool_respects_connection_close_idle_ttl_and_cap_failures() {
        // 1. Connection: close is never returned to the idle pool.
        let close_server = start_mock_store(None, true).await;
        let close_store = Store::new(close_server.target.clone());
        let s1 = close_store.put(b"a".to_vec()).await.unwrap();
        let _ = close_store.get(&s1, 1024, None).await.unwrap();
        assert_eq!(close_server.conns.load(Ordering::SeqCst), 2);
        assert_eq!(close_store.pool.idle.lock().unwrap().len(), 0);

        // 2. Idle TTL expires connections and a body-over-cap failure doesn't poison the pool.
        let server = start_mock_store(None, false).await;
        let pool = Pool::with_limits(server.target.clone(), None, 2, Duration::from_millis(40));
        let store = Store { pool };
        let big = vec![b'x'; 2048];
        let big_sha = store.put(big.clone()).await.unwrap();
        assert_eq!(server.conns.load(Ordering::SeqCst), 1);

        // Wait past idle_ttl: next request dials a fresh connection.
        tokio::time::sleep(Duration::from_millis(60)).await;
        let got = store.get(&big_sha, 4096, None).await.unwrap();
        assert_eq!(got, big);
        assert_eq!(server.conns.load(Ordering::SeqCst), 2);

        // Fail mid-body (cap smaller than blob): connection must be discarded, not returned to the pool.
        let err = store.get(&big_sha, 64, None).await.unwrap_err();
        assert!(err.to_string().contains("too large"), "{err:#}");
        assert_eq!(store.pool.idle.lock().unwrap().len(), 0);

        // Following read opens a clean connection and succeeds.
        assert_eq!(store.get(&big_sha, 4096, None).await.unwrap(), big);
        assert_eq!(server.conns.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn store_get_uses_exact_capacity_and_charges_budget_cleanly() {
        let server = start_mock_store(None, false).await;
        let store = Store::new(server.target.clone());
        // Non-power-of-two size so Vec doubling would otherwise leave slack capacity.
        let payload = vec![b'q'; 100_000];
        let sha = store.put(payload.clone()).await.unwrap();

        let budget = Budget::new(200_000);
        let mut charge = Charge::new(budget.clone());
        let got = store.get(&sha, 200_000, Some(&mut charge)).await.unwrap();
        assert_eq!(got, payload);
        assert_eq!(got.capacity(), payload.len());
        assert_eq!(charge.keep(), payload.len());
        assert_eq!(budget.used(), payload.len());
        budget.give(payload.len());
        assert_eq!(budget.used(), 0);

        // Smaller budget than the blob: refused before reading, with charge and budget restored.
        let small = Budget::new(50_000);
        let mut small_charge = Charge::new(small.clone());
        let err = store
            .get(&sha, 200_000, Some(&mut small_charge))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("has no room"), "{err:#}");
        assert!(small_charge.refused());
        drop(small_charge);
        assert_eq!(small.used(), 0);
    }
}
