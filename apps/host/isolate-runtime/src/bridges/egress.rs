use std::collections::HashMap;

use anyhow::{Result, anyhow, bail};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Charge, Target, dial, read_body_into};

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
    use crate::bridges::tests::{proxy, proxy_answering};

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
