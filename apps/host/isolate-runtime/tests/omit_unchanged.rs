//! End-to-end `/exec` checks for `omitUnchangedManifest`, lazy manifest parsing, and RawValue reply forwarding
//! against Kantel's real guest shell and default `ManifestProvider`.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, put};
use axum::{Json, Router};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use kantel_isolate::bridges::Target;
use kantel_isolate::server::{App, router};
use kantel_isolate::{Config, Embedding, Engine};
use serde_json::{Value, json};
use sha2::Digest;
use tokio::net::{TcpListener, TcpStream};

const GUEST: &str = include_str!("../guest/dist/guest.js");

type Blobs = Arc<Mutex<HashMap<String, Vec<u8>>>>;

async fn start_store(blobs: Blobs) -> SocketAddr {
    let app = Router::new()
        .route(
            "/blobs/{sha}",
            get(
                |State(blobs): State<Blobs>, Path(sha): Path<String>| async move {
                    match blobs.lock().unwrap().get(&sha).cloned() {
                        Some(bytes) => (StatusCode::OK, bytes).into_response(),
                        None => (StatusCode::NOT_FOUND, "not found").into_response(),
                    }
                },
            ),
        )
        .route(
            "/blobs",
            put(|State(blobs): State<Blobs>, body: Bytes| async move {
                let sha = hex::encode(sha2::Sha256::digest(&body));
                blobs.lock().unwrap().insert(sha.clone(), body.to_vec());
                Json(json!({ "sha": sha }))
            }),
        )
        .with_state(blobs);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

async fn post_exec(addr: SocketAddr, body: Value) -> Value {
    let stream = TcpStream::connect(addr).await.expect("connect");
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .expect("handshake");
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = hyper::Request::builder()
        .method("POST")
        .uri("/exec")
        .header("host", addr.to_string())
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .expect("request");
    let res = sender.send_request(req).await.expect("send");
    assert_eq!(res.status(), StatusCode::OK, "POST /exec: {}", res.status());
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    serde_json::from_slice(&bytes).expect("json")
}

#[test]
fn omit_unchanged_manifest_and_raw_exec_preserve_every_outcome() {
    kantel_isolate::init_v8();
    let io = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    let blobs: Blobs = Arc::default();
    let payload = b"hello world\n".to_vec();
    let sha = hex::encode(sha2::Sha256::digest(&payload));
    blobs.lock().unwrap().insert(sha.clone(), payload.clone());

    let store_addr = io.block_on(start_store(blobs.clone()));
    let mut cfg = Config {
        pool: 0,
        node_pool: 0,
        python_pool: 0,
        ..Config::new(std::env::temp_dir())
    };
    cfg.store = Target::parse(&format!("http://{store_addr}")).unwrap();
    Engine::init(
        cfg.clone(),
        Embedding::new(GUEST),
        io.handle().clone(),
        false,
    )
    .unwrap();

    io.block_on(async move {
        let app = App::new(cfg);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router(app)).await;
        });

        let manifest = json!({
            "a.txt": { "kind": "file", "sha": sha, "size": payload.len(), "mode": 0o644 },
        });

        // 1. Opt-in unchanged (`true`): manifest omitted, changed empty, hit/ms spliced.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "true",
                "manifest": manifest,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["changed"], json!([]), "{reply}");
        assert!(
            reply.get("manifest").is_none(),
            "expected omitted manifest: {reply}"
        );
        assert!(reply["hit"].as_str().is_some(), "{reply}");
        assert!(reply["ms"].as_f64().is_some(), "{reply}");

        // 2. Opt-in read-only (`cat a.txt`): lazy ManifestWorkspace parses on read, manifest still omitted.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "cat a.txt",
                "manifest": manifest,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["stdout"], "hello world\n", "{reply}");
        assert_eq!(reply["changed"], json!([]), "{reply}");
        assert!(reply.get("manifest").is_none(), "{reply}");

        // 3. Opt-in with write (`echo hi > out`): manifest included with both files, new blob stored.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "echo hi > out",
                "manifest": manifest,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["changed"], json!(["out"]), "{reply}");
        assert_eq!(reply["manifest"]["a.txt"]["sha"], sha, "{reply}");
        assert_eq!(reply["manifest"]["out"]["size"], 3, "{reply}");

        // 4. Opt-in removing all files (`rm a.txt`): manifest MUST be returned as `{}` (not omitted).
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "rm a.txt",
                "manifest": manifest,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["changed"], json!(["a.txt"]), "{reply}");
        assert_eq!(reply["manifest"], json!({}), "{reply}");

        // 5. Opt-in prescan refusal (`git status`): nothing ran, manifest omitted.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "git status",
                "manifest": manifest,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 127, "{reply}");
        assert_eq!(reply["effects"], "none", "{reply}");
        assert!(reply.get("manifest").is_none(), "{reply}");

        // 6. Opt-in wall timeout before commit: known unchanged, manifest omitted.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "while true; do :; done",
                "manifest": manifest,
                "timeoutMs": 150,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["terminated"], "wall", "{reply}");
        assert_eq!(reply["changed"], json!([]), "{reply}");
        assert!(reply.get("manifest").is_none(), "{reply}");

        // 7. Old agent (no `omitUnchangedManifest` flag): manifest always returned even when unchanged.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "true",
                "manifest": manifest,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["manifest"], manifest, "{reply}");

        // 8. Non-object manifest with `omitUnchangedManifest: true`: returns `{}` rather than omitting.
        let reply = post_exec(
            addr,
            json!({
                "sandboxId": "s1",
                "command": "true",
                "manifest": null,
                "omitUnchangedManifest": true,
            }),
        )
        .await;
        assert_eq!(reply["exitCode"], 0, "{reply}");
        assert_eq!(reply["manifest"], json!({}), "{reply}");
    });
}
