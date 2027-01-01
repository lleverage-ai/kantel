//! The two bridges kantel-host serves: STORE (its blob store for this VM's account) and EGRESS (its egress proxy).
//! The runtime talks to nothing else. Each is reached over TCP (host:port or an http:// URL) or a Unix socket
//! (`unix:/absolute/path`) — in native mode kantel-host puts each account's bridges on Unix sockets in a 0700
//! per-account directory, so one account's runtime can't reach another's over loopback.

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Body as _, Incoming};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::limits::Budget;

/// Bytes of in-flight response/blob bodies being collected in Rust across the whole process, so many concurrent
/// fetches can't exhaust host memory regardless of per-isolate budgets.
const MAX_PROCESS_INFLIGHT: usize = 512 * 1024 * 1024;
static PROCESS_INFLIGHT: AtomicUsize = AtomicUsize::new(0);

/// Charges bytes being collected in Rust against the isolate's memory budget and a process-wide in-flight cap, and
/// releases them when dropped (when the collected buffer is handed to V8 and freed). So a response can't be larger
/// than the sandbox's memory, and all in-flight bodies together can't exhaust the host (review findings H5, M7).
pub struct Charge {
    budget: Arc<Budget>,
    taken: usize,
    /// The isolate's memory had no room for bytes asked for (not the process-wide cap's refusal).
    refused: bool,
}

impl Charge {
    pub fn new(budget: Arc<Budget>) -> Charge {
        Charge {
            budget,
            taken: 0,
            refused: false,
        }
    }
    /// Charge `n` more bytes, or refuse (the isolate's memory, or the process-wide in-flight cap).
    pub fn add(&mut self, n: usize) -> Result<()> {
        let before = PROCESS_INFLIGHT.fetch_add(n, Ordering::SeqCst);
        if before.saturating_add(n) > MAX_PROCESS_INFLIGHT {
            PROCESS_INFLIGHT.fetch_sub(n, Ordering::SeqCst);
            bail!("the runtime is busy (too much data in flight); try again");
        }
        if !self.budget.try_take(n) {
            PROCESS_INFLIGHT.fetch_sub(n, Ordering::SeqCst);
            self.refused = true;
            bail!(
                "out of memory: this isolate's memory ({} MiB) has no room for the response; fetch less at once, or use a \
                 microVM for large downloads",
                self.budget.limit() >> 20
            );
        }
        self.taken += n;
        Ok(())
    }
    /// Whether the isolate's memory refused bytes: a collection may make room for them.
    pub fn refused(&self) -> bool {
        self.refused
    }
}

impl Charge {
    /// End the in-flight part of the charge and hand over the rest: the bytes taken from the isolate's budget, which
    /// the caller now owns (and must give back).
    pub fn keep(mut self) -> usize {
        PROCESS_INFLIGHT.fetch_sub(self.taken, Ordering::SeqCst);
        std::mem::take(&mut self.taken)
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        PROCESS_INFLIGHT.fetch_sub(self.taken, Ordering::SeqCst);
        self.budget.give(self.taken);
    }
}

pub fn valid_sha(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Where a bridge listens: a TCP authority (host:port) or a Unix socket path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Tcp(String),
    Unix(PathBuf),
}

impl Target {
    /// Parse `unix:/path`, `http://host:port` or `host:port` (adding `:80` to a bare TCP host).
    pub fn parse(s: &str) -> Result<Target> {
        if let Some(path) = s.strip_prefix("unix:") {
            if path.is_empty() {
                bail!("{s}: empty unix socket path");
            }
            return Ok(Target::Unix(PathBuf::from(path)));
        }
        let rest = s.strip_prefix("http://").unwrap_or(s);
        if rest.contains("://") {
            bail!("{s}: only http://, host:port and unix:/path are supported");
        }
        let host = rest.split('/').next().unwrap_or_default();
        if host.is_empty() {
            bail!("{s}: no host");
        }
        Ok(Target::Tcp(if host.contains(':') {
            host.to_string()
        } else {
            format!("{host}:80")
        }))
    }

    pub fn describe(&self) -> String {
        match self {
            Target::Tcp(a) => a.clone(),
            Target::Unix(p) => format!("unix:{}", p.display()),
        }
    }
}

/// A dialled connection to a bridge: either a TCP or a Unix stream.
trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}
type BoxStream = Pin<Box<dyn Stream>>;

async fn dial(target: &Target) -> Result<BoxStream> {
    match target {
        Target::Tcp(authority) => {
            let stream = tokio::net::TcpStream::connect(authority).await?;
            // Avoid Nagle + delayed-ACK stalls across pipelined/keep-alive small store requests on loopback TCP.
            let _ = stream.set_nodelay(true);
            Ok(Box::pin(stream))
        }
        Target::Unix(path) => {
            let stream = tokio::net::UnixStream::connect(path).await?;
            Ok(Box::pin(stream))
        }
    }
}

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

/// Collect a body up to `cap` directly into `out`, charging each frame against `charge` as it arrives (so a slow
/// stream can't grow unbounded, and the bytes count against the isolate's memory and the process-wide in-flight cap).
/// When `trusted_length` is set (the local host's blob store), an exact `Content-Length` is charged and reserved
/// upfront (`reserve_exact`), avoiding both power-of-two growth copies and slack capacity retained in V8.
async fn read_body_into(
    mut body: Incoming,
    out: &mut Vec<u8>,
    cap: usize,
    mut charge: Option<&mut Charge>,
    trusted_length: bool,
) -> Result<()> {
    let mut precharged: usize = 0;
    if let Some(exact) = body.size_hint().exact() {
        let exact = usize::try_from(exact).unwrap_or(usize::MAX);
        if exact > cap {
            bail!(
                "response body is too large (over {} MiB)",
                cap / (1024 * 1024)
            );
        }
        if trusted_length {
            if let Some(c) = charge.as_deref_mut() {
                c.add(exact)?;
                precharged = exact;
            }
            out.reserve_exact(exact);
        } else {
            // Untrusted egress server: pre-size only small bodies so a spoofed header can't reserve large memory.
            out.reserve(exact.min(64 * 1024));
        }
    }
    let mut read: usize = 0;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|e| anyhow!("response body: {e}"))?;
        if let Some(chunk) = frame.data_ref() {
            let next = read.saturating_add(chunk.len());
            if next > cap {
                bail!(
                    "response body is too large (over {} MiB)",
                    cap / (1024 * 1024)
                );
            }
            if next > precharged
                && let Some(c) = charge.as_deref_mut()
            {
                let already = read.max(precharged);
                c.add(next - already)?;
            }
            out.extend_from_slice(chunk);
            read = next;
        }
    }
    // V8 keeps the whole allocation, and only its length is charged: what growing left spare goes back.
    out.shrink_to_fit();
    Ok(())
}

async fn read_body(
    body: Incoming,
    cap: usize,
    charge: Option<&mut Charge>,
    trusted_length: bool,
) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    read_body_into(body, &mut out, cap, charge, trusted_length).await?;
    Ok(out)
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

#[derive(Deserialize)]
pub struct FetchReq {
    pub url: String,
    pub method: String,
    pub headers: HashMap<String, String>,
    pub follow: bool,
}

/// A buffer the guest decodes: [u32 big-endian meta length][meta JSON][body].
pub fn pack(meta: &Value, data: &[u8]) -> Vec<u8> {
    let m = serde_json::to_vec(meta).unwrap();
    let mut out = Vec::with_capacity(4 + m.len() + data.len());
    out.extend_from_slice(&(m.len() as u32).to_be_bytes());
    out.extend_from_slice(&m);
    out.extend_from_slice(data);
    out
}

/// Hop-by-hop and framing headers a guest request must not carry through the proxy (RFC 9110 and proxy hygiene).
fn is_dropped_header(lower: &str) -> bool {
    lower.starts_with("kantel-")
        || lower.starts_with("proxy-")
        || matches!(
            lower,
            "host"
                | "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "content-length"
                | "te"
                | "trailer"
                | "upgrade"
        )
}

/// Credential headers stripped when a redirect crosses origins (as the Fetch standard does), so a guest's token
/// isn't sent to a host the redirect points at (review finding M10).
fn is_credential_header(lower: &str) -> bool {
    matches!(lower, "authorization" | "cookie" | "cookie2")
}

/// A request-body header (Fetch's "request-body-header name"): dropped with the body when a redirect turns the
/// request into a GET.
fn is_body_header(lower: &str) -> bool {
    matches!(
        lower,
        "content-type" | "content-encoding" | "content-language" | "content-location"
    )
}

/// A status Fetch follows as a redirect (with a `location`).
fn is_redirect(status: hyper::StatusCode) -> bool {
    matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
}

/// Whether following a redirect with `status` turns a `method` request into a GET without its body (Fetch,
/// HTTP-redirect fetch): a POST on 301 or 302, and anything but GET or HEAD on 303. Otherwise the method and the body
/// are kept (so a PUT, PATCH or DELETE redirected by a 301 or 302 is still one, as are 307 and 308 requests).
fn redirect_to_get(status: hyper::StatusCode, method: &str) -> bool {
    match status.as_u16() {
        301 | 302 => method == "POST",
        303 => method != "GET" && method != "HEAD",
        _ => false,
    }
}

fn origin_of(uri: &hyper::Uri) -> (Option<&str>, Option<String>) {
    (
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str().to_ascii_lowercase()),
    )
}

/// One request through the egress proxy, in proxy style (absolute-form target), tagged with the sandbox. The
/// guest's own kantel-* headers (and hop-by-hop/framing headers) are dropped, so it can't claim another sandbox or
/// confuse the proxy's framing. `charge` bounds the response body against the isolate's memory.
///
/// Each hop dials a fresh connection rather than pooling: kantel-host's egress proxy closes each proxy-form
/// connection after one request (`Connection: close`) so sandbox attribution, rules and credentials never cross
/// requests or outlive rule changes.
pub async fn egress_fetch(
    egress: &Target,
    policy: &crate::config::EgressPolicy,
    sandbox: &str,
    req: FetchReq,
    body: Vec<u8>,
    charge: Option<&mut Charge>,
) -> Result<Vec<u8>> {
    let (mut url, mut method, mut body) = (
        req.url.clone(),
        req.method.to_uppercase(),
        Bytes::from(body),
    );
    // The origin the credential headers were meant for (the first request's); cleared once a redirect crosses it.
    let first: hyper::Uri = url.parse().map_err(|e| anyhow!("bad URL {url}: {e}"))?;
    let origin = origin_of(&first);
    let mut credentials_ok = true;
    // Set once a redirect has turned the request into a GET: its body's headers go with the body.
    let mut body_dropped = false;
    for _ in 0..10 {
        // Every request the policy allows, the ones a redirect makes included (a 303 turns a POST into a GET).
        if method == "CONNECT" || !policy.methods.contains(&method) {
            bail!("method {method} is not allowed");
        }
        let uri: hyper::Uri = url.parse().map_err(|e| anyhow!("bad URL {url}: {e}"))?;
        match uri.scheme_str() {
            Some("http") | Some("https") => {}
            _ => bail!("unsupported URL scheme: {url}"),
        }
        if credentials_ok && origin_of(&uri) != origin {
            credentials_ok = false;
        }
        let authority = uri
            .authority()
            .ok_or_else(|| anyhow!("no host in {url}"))?
            .to_string();
        let stream = dial(egress)
            .await
            .map_err(|e| anyhow!("egress proxy: {e}"))?;
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
        tokio::spawn(conn);
        // Absolute-form request target (proxy style), so the proxy sees the real destination.
        let mut builder = hyper::Request::builder()
            .method(method.as_str())
            .uri(uri.clone());
        for (k, v) in &req.headers {
            let lower = k.to_ascii_lowercase();
            if is_dropped_header(&lower)
                || lower.eq_ignore_ascii_case(&policy.sandbox_header)
                || (!credentials_ok && is_credential_header(&lower))
                || (body_dropped && is_body_header(&lower))
            {
                continue;
            }
            builder = builder.header(k.as_str(), v.as_str());
        }
        builder = builder
            .header("host", authority.as_str())
            .header(policy.sandbox_header.as_str(), sandbox);
        // Move the body without retaining a reference when redirects aren't followed; when they are, `Bytes::clone`
        // shares the buffer with no byte copy.
        let req_body = if req.follow {
            body.clone()
        } else {
            std::mem::take(&mut body)
        };
        let request = builder.body(http_body_util::Full::new(req_body))?;
        let resp = sender
            .send_request(request)
            .await
            .map_err(|e| anyhow!("egress request: {e}"))?;
        let status = resp.status();
        if req.follow
            && is_redirect(status)
            && let Some(loc) = resp.headers().get("location").and_then(|l| l.to_str().ok())
        {
            url = resolve_redirect(&uri, &authority, loc);
            if redirect_to_get(status, &method) {
                method = "GET".into();
                body = Bytes::new();
                body_dropped = true;
            }
            continue;
        }
        drop(body);
        let mut headers = serde_json::Map::new();
        for (k, v) in resp.headers() {
            headers.insert(
                k.to_string(),
                Value::String(v.to_str().unwrap_or("").to_string()),
            );
        }
        let meta = json!({ "status": status.as_u16(), "statusText": status.canonical_reason().unwrap_or(""), "headers": headers, "url": url, "redirected": url != req.url });
        let m = serde_json::to_vec(&meta).unwrap();
        let mut out = Vec::with_capacity(4 + m.len());
        out.extend_from_slice(&(m.len() as u32).to_be_bytes());
        out.extend_from_slice(&m);
        read_body_into(resp.into_body(), &mut out, policy.max_body, charge, false).await?;
        // V8 keeps this allocation and charges its length: `read_body_into` leaves it no larger than that.
        return Ok(out);
    }
    bail!("too many redirects")
}

fn resolve_redirect(uri: &hyper::Uri, authority: &str, loc: &str) -> String {
    if loc.starts_with("http://") || loc.starts_with("https://") {
        loc.to_string()
    } else if let Some(rest) = loc.strip_prefix("//") {
        format!("{}://{}", uri.scheme_str().unwrap_or("https"), rest)
    } else if loc.starts_with('/') {
        format!(
            "{}://{}{}",
            uri.scheme_str().unwrap_or("https"),
            authority,
            loc
        )
    } else {
        let path = uri.path();
        let base = &path[..path.rfind('/').map(|i| i + 1).unwrap_or(0)];
        format!(
            "{}://{}{}{}",
            uri.scheme_str().unwrap_or("https"),
            authority,
            base,
            loc
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A one-request egress proxy stand-in on loopback: answers 200 and hands back the request head it got.
    async fn proxy() -> (Target, tokio::task::JoinHandle<String>) {
        proxy_answering("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok").await
    }

    /// The stand-in, answering `response` to the one request it takes.
    async fn proxy_answering(response: &'static str) -> (Target, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = Target::Tcp(listener.local_addr().unwrap().to_string());
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            let mut buf = [0u8; 1024];
            while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                head.extend_from_slice(&buf[..n]);
            }
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&head).to_lowercase()
        });
        (target, task)
    }

    #[tokio::test]
    async fn a_redirect_cant_send_a_method_the_policy_refuses() {
        let (target, head) = proxy_answering(
            "HTTP/1.1 303 See Other\r\nlocation: /next\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        )
        .await;
        let policy = crate::config::EgressPolicy {
            methods: vec!["POST".into()],
            ..Default::default()
        };
        let req = FetchReq {
            url: "http://example.test/form".into(),
            method: "POST".into(),
            headers: HashMap::new(),
            follow: true,
        };
        // The 303 would turn the POST into a GET, which this policy doesn't allow: refused before it is sent (the
        // stand-in takes one request, so a second would fail differently).
        let err = egress_fetch(&target, &policy, "s", req, b"x".to_vec(), None)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("method GET is not allowed"),
            "{err:#}"
        );
        assert!(head.await.unwrap().starts_with("post "));
    }

    #[tokio::test]
    async fn the_policy_names_the_sandbox_header_and_a_guest_cant_set_it() {
        let (target, head) = proxy().await;
        let policy = crate::config::EgressPolicy {
            sandbox_header: "x-embedder-session".into(),
            ..Default::default()
        };
        let req = FetchReq {
            url: "http://example.test/path".into(),
            method: "GET".into(),
            headers: HashMap::from([
                ("X-Embedder-Session".into(), "someone-else".into()),
                ("kantel-isolate-sandbox".into(), "spoofed".into()),
                ("accept".into(), "*/*".into()),
            ]),
            follow: false,
        };
        let out = egress_fetch(&target, &policy, "sandbox-7", req, Vec::new(), None)
            .await
            .unwrap();
        assert!(out.ends_with(b"ok"));
        let head = head.await.unwrap();
        assert!(head.starts_with("get http://example.test/path "), "{head}");
        assert!(head.contains("x-embedder-session: sandbox-7\r\n"), "{head}");
        assert!(
            !head.contains("someone-else") && !head.contains("spoofed"),
            "{head}"
        );
        assert!(head.contains("accept: */*"), "{head}");
    }

    #[test]
    fn redirects_rewrite_the_method_only_as_fetch_does() {
        use hyper::StatusCode as S;
        let s = |n: u16| S::from_u16(n).unwrap();
        // POST becomes GET on 301 and 302; PUT, PATCH, DELETE (and GET, HEAD) keep their method.
        for code in [301, 302] {
            assert!(redirect_to_get(s(code), "POST"), "{code} POST");
            for m in ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"] {
                assert!(!redirect_to_get(s(code), m), "{code} {m}");
            }
        }
        // 303: everything but GET and HEAD becomes GET.
        for m in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
            assert!(redirect_to_get(s(303), m), "303 {m}");
        }
        assert!(!redirect_to_get(s(303), "GET"));
        assert!(!redirect_to_get(s(303), "HEAD"));
        // 307 and 308 keep every method and its body.
        for code in [307, 308] {
            for m in ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] {
                assert!(!redirect_to_get(s(code), m), "{code} {m}");
            }
        }
        // Only those five are followed: 300, 304 and 305 are answered as they are.
        for code in [301, 302, 303, 307, 308] {
            assert!(is_redirect(s(code)));
        }
        for code in [300, 304, 305, 306, 200] {
            assert!(!is_redirect(s(code)));
        }
        assert!(is_body_header("content-type"));
        assert!(!is_body_header("authorization"));
    }

    #[test]
    fn target_parsing() {
        assert_eq!(
            Target::parse("http://127.0.0.1:7001").unwrap(),
            Target::Tcp("127.0.0.1:7001".into())
        );
        assert_eq!(
            Target::parse("127.0.0.1:7001").unwrap(),
            Target::Tcp("127.0.0.1:7001".into())
        );
        assert_eq!(
            Target::parse("store").unwrap(),
            Target::Tcp("store:80".into())
        );
        assert_eq!(
            Target::parse("unix:/run/kantel/store.sock").unwrap(),
            Target::Unix("/run/kantel/store.sock".into())
        );
        assert!(Target::parse("https://x").is_err());
        assert!(Target::parse("unix:").is_err());
    }

    #[test]
    fn drops_hop_by_hop_and_kantel_headers() {
        for h in [
            "kantel-isolate-sandbox",
            "host",
            "connection",
            "content-length",
            "transfer-encoding",
            "proxy-authorization",
            "te",
            "upgrade",
        ] {
            assert!(is_dropped_header(h), "{h} should be dropped");
        }
        assert!(!is_dropped_header("authorization"));
        assert!(!is_dropped_header("content-type"));
    }

    #[test]
    fn redirects_resolve() {
        let uri: hyper::Uri = "http://a.test/x/y".parse().unwrap();
        assert_eq!(
            resolve_redirect(&uri, "a.test", "https://b.test/z"),
            "https://b.test/z"
        );
        assert_eq!(resolve_redirect(&uri, "a.test", "/z"), "http://a.test/z");
        assert_eq!(resolve_redirect(&uri, "a.test", "z"), "http://a.test/x/z");
        assert_eq!(
            resolve_redirect(&uri, "a.test", "//c.test/z"),
            "http://c.test/z"
        );
    }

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

    #[test]
    fn sha_validation() {
        assert!(valid_sha(&"a".repeat(64)));
        assert!(!valid_sha(&"A".repeat(64)));
        assert!(!valid_sha("abc"));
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

    #[tokio::test]
    async fn egress_fetch_streams_body_into_packed_output_and_preserves_body_on_307() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = Target::Tcp(listener.local_addr().unwrap().to_string());
        let server = tokio::spawn(async move {
            let mut bodies = Vec::new();
            for (i, resp) in [
                "HTTP/1.1 307 Temporary Redirect\r\nlocation: /final\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n2\r\nhe\r\n3\r\nllo\r\n0\r\n\r\n",
            ]
            .into_iter()
            .enumerate()
            {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 512];
                // Read header + exact 7-byte body ("payload").
                while !raw.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let header_end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                while raw.len() < header_end + 7 {
                    let n = sock.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                bodies.push((i, raw[header_end..].to_vec()));
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            bodies
        });

        let policy = crate::config::EgressPolicy {
            // Exactly the 5-byte response body: must succeed even though packed meta + body is > 5 bytes.
            max_body: 5,
            ..Default::default()
        };
        let req = FetchReq {
            url: "http://example.test/start".into(),
            method: "POST".into(),
            headers: HashMap::new(),
            follow: true,
        };
        let packed = egress_fetch(&target, &policy, "sb-1", req, b"payload".to_vec(), None)
            .await
            .unwrap();
        let meta_len = u32::from_be_bytes(packed[..4].try_into().unwrap()) as usize;
        let meta: Value = serde_json::from_slice(&packed[4..4 + meta_len]).unwrap();
        let body = &packed[4 + meta_len..];
        assert_eq!(meta["status"], 200);
        assert_eq!(meta["redirected"], true);
        assert_eq!(meta["url"], "http://example.test/final");
        assert_eq!(body, b"hello");
        // V8 keeps the allocation, which is charged by its length.
        assert_eq!(packed.capacity(), packed.len());

        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            vec![(0, b"payload".to_vec()), (1, b"payload".to_vec())]
        );
    }
}
