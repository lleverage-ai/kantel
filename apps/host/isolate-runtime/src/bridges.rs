//! The two bridges kantel-host serves: STORE (its blob store for this VM's account) and EGRESS (its egress proxy).
//! The runtime talks to nothing else. Each is reached over TCP (host:port or an http:// URL) or a Unix socket
//! (`unix:/absolute/path`) — in native mode kantel-host puts each account's bridges on Unix sockets in a 0700
//! per-account directory, so one account's runtime can't reach another's over loopback.

use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::{Result, anyhow, bail};
use http_body_util::BodyExt;
use hyper::body::{Body as _, Incoming};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::limits::Budget;

mod egress;
mod store;

pub use egress::{FetchReq, egress_fetch, pack};
pub use store::{MAX_BLOB, Store};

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
pub(super) trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}
pub(super) type BoxStream = Pin<Box<dyn Stream>>;

pub(super) async fn dial(target: &Target) -> Result<BoxStream> {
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

/// Collect a body up to `cap` directly into `out`, charging each frame against `charge` as it arrives (so a slow
/// stream can't grow unbounded, and the bytes count against the isolate's memory and the process-wide in-flight cap).
/// When `trusted_length` is set (the local host's blob store), an exact `Content-Length` is charged and reserved
/// upfront (`reserve_exact`), avoiding both power-of-two growth copies and slack capacity retained in V8.
pub(super) async fn read_body_into(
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

pub(super) async fn read_body(
    body: Incoming,
    cap: usize,
    charge: Option<&mut Charge>,
    trusted_length: bool,
) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    read_body_into(body, &mut out, cap, charge, trusted_length).await?;
    Ok(out)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// A one-request egress proxy stand-in on loopback: answers 200 and hands back the request head it got.
    pub(super) async fn proxy() -> (Target, tokio::task::JoinHandle<String>) {
        proxy_answering("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok").await
    }

    /// The stand-in, answering `response` to the one request it takes.
    pub(super) async fn proxy_answering(
        response: &'static str,
    ) -> (Target, tokio::task::JoinHandle<String>) {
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
    fn sha_validation() {
        assert!(valid_sha(&"a".repeat(64)));
        assert!(!valid_sha(&"A".repeat(64)));
        assert!(!valid_sha("abc"));
    }
}
