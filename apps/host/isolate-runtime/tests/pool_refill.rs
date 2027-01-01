//! The shell warm pool refills when `assign` serves a sandbox, whether through `/exec` or `/load`, and whether the
//! assignment hit the pool or missed it while `want > 0`.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use kantel_isolate::server::{App, router, warm_pool};
use kantel_isolate::{Config, Embedding, Engine};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};

const GUEST: &str = r#"
globalThis.__kantel = {
  init() {
    for (const name of ["Deno", "__bootstrap", "__kantel"]) delete globalThis[name];
    return {
      exec: async (raw) => {
        const req = JSON.parse(raw);
        return JSON.stringify({
          exitCode: 0,
          stdout: `${req.command}\n`,
          stderr: "",
          manifest: req.manifest ?? {},
          changed: [],
        });
      },
    };
  },
};
"#;

async fn request(addr: SocketAddr, method: &str, path: &str, body: Option<Value>) -> Value {
    let stream = TcpStream::connect(addr).await.expect("connect");
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .expect("handshake");
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut builder = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header("host", addr.to_string());
    let payload = match body {
        Some(v) => {
            builder = builder.header("content-type", "application/json");
            Bytes::from(v.to_string())
        }
        None => Bytes::new(),
    };
    let req = builder.body(Full::new(payload)).expect("request");
    let res = sender.send_request(req).await.expect("send");
    assert!(
        res.status().is_success(),
        "{method} {path}: {}",
        res.status()
    );
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    serde_json::from_slice(&bytes).expect("json")
}

async fn wait_for_idle(addr: SocketAddr, expected: u64, timeout: Duration) -> u64 {
    let deadline = Instant::now() + timeout;
    loop {
        let hz = request(addr, "GET", "/healthz", None).await;
        let idle = hz["idle"].as_u64().unwrap_or(0);
        if idle >= expected || Instant::now() >= deadline {
            return idle;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[test]
fn warm_pool_refills_after_direct_exec_and_after_miss() {
    kantel_isolate::init_v8();
    let io = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let cfg = Config {
        pool: 2,
        node_pool: 0,
        python_pool: 0,
        ..Config::new(std::env::temp_dir())
    };
    Engine::init(
        cfg.clone(),
        Embedding::new(GUEST),
        io.handle().clone(),
        false,
    )
    .unwrap();

    io.block_on(async move {
        // 1. Direct /exec must refill the warm pool after each fresh sandbox rather than draining it to 0.
        let app = App::new(cfg.clone());
        warm_pool(&app);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router(app)).await;
        });

        assert_eq!(wait_for_idle(addr, 2, Duration::from_secs(2)).await, 2);

        for i in 0..5 {
            let reply = request(
                addr,
                "POST",
                "/exec",
                Some(json!({
                    "sandboxId": format!("exec-{i}"),
                    "command": "ok",
                    "manifest": {},
                })),
            )
            .await;
            assert_eq!(
                reply["hit"], "pool",
                "sandbox exec-{i} missed the warm pool: {reply}"
            );
            let idle = wait_for_idle(addr, 2, Duration::from_secs(2)).await;
            assert_eq!(idle, 2, "pool stayed at {idle} after exec-{i}");
        }

        // 2. A /load that misses an empty pool when want > 0 also refills the pool inside `assign`.
        let cold = App::new(cfg);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cold_addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router(cold)).await;
        });

        let hz = request(cold_addr, "GET", "/healthz", None).await;
        assert_eq!(hz["idle"], 0);
        assert_eq!(hz["want"], 2);

        let reply = request(
            cold_addr,
            "POST",
            "/load",
            Some(json!({ "sandboxId": "cold-1" })),
        )
        .await;
        assert_eq!(reply["hit"], "miss");
        let idle = wait_for_idle(cold_addr, 2, Duration::from_secs(2)).await;
        assert_eq!(idle, 2, "pool stayed at {idle} after /load miss");
    });
}
