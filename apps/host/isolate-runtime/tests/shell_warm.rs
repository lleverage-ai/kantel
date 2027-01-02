//! `/healthz` must not report `"warm": true` until every pooled shell isolate has finished V8 startup and warmup,
//! even when `--python-pool 0` and `idle == want`.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use kantel_isolate::server::{App, router, warm_pool};
use kantel_isolate::{Config, Embedding, Engine};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};

// Deliberately spends ~250 ms in the start-up warmup exec (`command === "true"`) so /healthz is observed while
// `pool.len() == want` and warmup is still in flight.
const SLOW_WARMUP_GUEST: &str = r#"
globalThis.__kantel = {
  init() {
    for (const name of ["Deno", "__bootstrap", "__kantel"]) delete globalThis[name];
    return {
      exec: async (raw) => {
        const req = JSON.parse(raw);
        const until = Date.now() + 250;
        while (Date.now() < until) {}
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

async fn healthz(addr: SocketAddr) -> Value {
    request(addr, "GET", "/healthz", None).await
}

#[test]
fn healthz_waits_for_shell_warmup_before_reporting_warm() {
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
        Embedding::new(SLOW_WARMUP_GUEST),
        io.handle().clone(),
        false,
    )
    .unwrap();

    io.block_on(async move {
        let app = App::new(cfg);
        warm_pool(&app);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router(app)).await;
        });

        // Right after warm_pool pushes handles, idle == want == 2, but warmup takes ~250 ms so warm MUST be false.
        let early = healthz(addr).await;
        assert_eq!(early["idle"], 2, "expected pool handles queued: {early}");
        assert_eq!(early["want"], 2, "expected want == 2: {early}");
        assert_eq!(
            early["warm"], false,
            "reported warm before shell warmup finished: {early}"
        );

        // Lowering `want` via /warm while those retained handles are still warming must still report warm == false.
        let _ = request(addr, "POST", "/warm", Some(json!({ "size": 0 }))).await;
        let lowered = healthz(addr).await;
        assert_eq!(lowered["want"], 0, "expected want == 0: {lowered}");
        assert_eq!(
            lowered["warm"], false,
            "reported warm after lowering want while retained shells were still warming: {lowered}"
        );

        // Once both shell threads finish warmup, warm flips to true.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut warmed = false;
        while Instant::now() < deadline {
            let hz = healthz(addr).await;
            if hz["warm"] == true {
                warmed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(warmed, "/healthz never became warm after shell warmup");
    });
}
