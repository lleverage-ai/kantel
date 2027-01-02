//! kantel-host's isolate protocol: GET /healthz, POST /warm, /load, /exec, /unload. The shapes match
//! apps/host/isolate/src/host.ts; see CONTRACT.md.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::config::{
    Config, DEFAULT_MEMORY_MIB, DEFAULT_WALL, MAX_MEMORY_MIB, MAX_WALL, MIN_MEMORY_MIB,
};
use crate::isolate::{PY_READY, ShellHandle, ShellReply, engine, try_spawn_shell};
use crate::limits::Command;
use crate::workspace::Workspace;
use crate::workspace::manifest::ManifestWorkspace;

const SHELL_REFILL_RETRY_BASE: Duration = Duration::from_millis(500);
const SHELL_REFILL_RETRY_MAX: Duration = Duration::from_secs(10);

struct Session {
    handle: Arc<ShellHandle>,
    last_used: Instant,
    /// Commands running in this sandbox now; a session is idle (evictable) only when this is zero.
    inflight: Arc<AtomicUsize>,
}

/// Keeps a session counted as in-flight for a command's lifetime, so it isn't evicted while executing, and marks it
/// used when the command ends (review finding H6).
struct Busy {
    inflight: Arc<AtomicUsize>,
    sessions: Sessions,
    id: String,
}
impl Drop for Busy {
    fn drop(&mut self) {
        self.inflight.fetch_sub(1, Ordering::SeqCst);
        if let Some(s) = self.sessions.lock().unwrap().get_mut(&self.id) {
            s.last_used = Instant::now();
        }
    }
}

pub struct App {
    sessions: Sessions,
    pool: std::sync::Mutex<VecDeque<ShellHandle>>,
    want: AtomicUsize,
    refill_retry_scheduled: AtomicBool,
    refill_retry_failures: AtomicU32,
    cfg: Config,
}

impl App {
    pub fn new(cfg: Config) -> Arc<App> {
        Arc::new(App {
            sessions: Arc::new(std::sync::Mutex::new(HashMap::new())),
            pool: std::sync::Mutex::new(VecDeque::new()),
            want: AtomicUsize::new(cfg.pool),
            refill_retry_scheduled: AtomicBool::new(false),
            refill_retry_failures: AtomicU32::new(0),
            cfg,
        })
    }
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/warm", post(warm))
        .route("/load", post(load))
        .route("/exec", post(exec))
        .route("/reseed", post(reseed))
        .route("/unload", post(unload))
        .layer(axum::extract::DefaultBodyLimit::max(128 << 20))
        .with_state(app)
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn rss_mib() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmRSS:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse::<u64>().ok())
        })
        .map(|kib| kib / 1024)
        .unwrap_or(0)
}

async fn healthz(State(app): State<Arc<App>>) -> Json<Value> {
    expire(&app);
    let stats = &engine().stats;
    Json(json!({
        "ok": true,
        "want": app.want.load(Ordering::Relaxed),
        "idle": app.pool.lock().unwrap().len(),
        "sessions": app.sessions.lock().unwrap().len(),
        "runtime": "deno_core",
        "version": env!("CARGO_PKG_VERSION"),
        "v8": deno_core::v8::V8::get_version(),
        "warm": is_warm(&app),
        "v8Sandbox": crate::v8_sandbox_enabled(),
        "transports": ["tcp", "unix"],
        "capabilities": { "javascript": true, "python": true },
        "memoryEnforced": true,
        "pythonReady": PY_READY.load(Ordering::Relaxed),
        "maxRuns": app.cfg.max_runs,
        "rssMiB": rss_mib(),
        "counters": {
            "nodeRuns": stats.node_runs.load(Ordering::Relaxed),
            "pythonRuns": stats.python_runs.load(Ordering::Relaxed),
            "rebuilds": stats.rebuilds.load(Ordering::Relaxed),
            "terminations": {
                "cpu": stats.terminations_cpu.load(Ordering::Relaxed),
                "memory": stats.terminations_memory.load(Ordering::Relaxed),
                "wall": stats.terminations_wall.load(Ordering::Relaxed),
            },
        },
    }))
}

/// Pre-load the shell pool to the configured size (called at start-up).
pub fn warm_pool(app: &App) {
    let _ = refill_pool(app);
}

fn refill_pool(app: &App) -> bool {
    let want = app.want.load(Ordering::Relaxed);
    let mut pool = app.pool.lock().unwrap();
    while pool.len() < want {
        match try_spawn_shell(Arc::from(""), DEFAULT_MEMORY_MIB, true) {
            Ok(h) => pool.push_back(h),
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    "failed to spawn shell pool worker; will retry refill later"
                );
                return false;
            }
        }
    }
    app.refill_retry_failures.store(0, Ordering::Relaxed);
    true
}

fn refill_pool_or_retry(app: &Arc<App>) {
    if refill_pool(app) {
        return;
    }
    let failures = app.refill_retry_failures.fetch_add(1, Ordering::Relaxed);
    let delay = SHELL_REFILL_RETRY_BASE
        .saturating_mul(1u32 << failures.min(5))
        .min(SHELL_REFILL_RETRY_MAX);
    if app
        .refill_retry_scheduled
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let weak: Weak<App> = Arc::downgrade(app);
    engine().io.spawn(async move {
        tokio::time::sleep(delay).await;
        let Some(app) = weak.upgrade() else {
            return;
        };
        app.refill_retry_scheduled.store(false, Ordering::Release);
        let a = app.clone();
        let _ = tokio::task::spawn_blocking(move || refill_pool_or_retry(&a)).await;
    });
}

async fn warm(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Json<Value> {
    let size = body["size"].as_u64().unwrap_or(0).min(64) as usize;
    app.want.store(size, Ordering::Relaxed);
    let a = app.clone();
    tokio::task::spawn_blocking(move || refill_pool_or_retry(&a))
        .await
        .ok();
    Json(json!({ "ok": true, "idle": app.pool.lock().unwrap().len(), "want": size }))
}

/// Drop the isolates of sessions idle past the configured time. Only idle (no in-flight command) sessions are
/// evicted — never one that is executing, whose Arc would otherwise keep the thread alive uncounted (finding H6).
fn expire(app: &App) {
    let now = Instant::now();
    let idle = engine().cfg.idle;
    let mut sessions = app.sessions.lock().unwrap();
    sessions.retain(|_, s| {
        s.inflight.load(Ordering::SeqCst) > 0 || now.duration_since(s.last_used) < idle
    });
}

/// Evict the least-recently-used idle session to make room (for the `--max-sandboxes` cap). Returns false if every
/// session is busy.
fn evict_one_idle(sessions: &mut HashMap<String, Session>) -> bool {
    let victim = sessions
        .iter()
        .filter(|(_, s)| s.inflight.load(Ordering::SeqCst) == 0)
        .min_by_key(|(_, s)| s.last_used)
        .map(|(k, _)| k.clone());
    match victim {
        Some(id) => {
            sessions.remove(&id);
            true
        }
        None => false,
    }
}

/// The request's memoryMiB, or a 400 response (boxed: a Response is large, and the error path is rare).
fn clamp_memory_opt(value: Option<&Value>) -> Result<usize, Box<Response>> {
    match value {
        None | Some(Value::Null) => Ok(DEFAULT_MEMORY_MIB),
        Some(v) => match v.as_u64() {
            Some(m) if m >= MIN_MEMORY_MIB as u64 && m <= MAX_MEMORY_MIB as u64 => Ok(m as usize),
            _ => Err(Box::new(err(
                StatusCode::BAD_REQUEST,
                format!("memoryMiB must be an integer {MIN_MEMORY_MIB}–{MAX_MEMORY_MIB}"),
            ))),
        },
    }
}

fn clamp_memory(body: &Value) -> Result<usize, Box<Response>> {
    clamp_memory_opt(body.get("memoryMiB"))
}

fn sandbox_id_opt(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 200)
        .map(String::from)
}

fn sandbox_id(body: &Value) -> Option<String> {
    sandbox_id_opt(body.get("sandboxId"))
}

type Sessions = Arc<std::sync::Mutex<HashMap<String, Session>>>;

/// Mark `id`'s session in flight (so it isn't evicted or expired) for as long as the returned guard lives, and get
/// its handle. Called with the sessions lock held, so no eviction can come between finding a session and marking it.
fn claim(
    sessions: &mut HashMap<String, Session>,
    all: &Sessions,
    id: &str,
) -> Option<(Arc<ShellHandle>, Busy)> {
    let s = sessions.get_mut(id)?;
    s.last_used = Instant::now();
    s.inflight.fetch_add(1, Ordering::SeqCst);
    let busy = Busy {
        inflight: s.inflight.clone(),
        sessions: all.clone(),
        id: id.to_string(),
    };
    Some((s.handle.clone(), busy))
}

/// The session's isolate: its own, a pooled one (default memory only), or a fresh one, already marked in flight for
/// the request (the guard). Refills the warm pool in the background whenever a default-memory assignment leaves it
/// below `want` (whether from a pool hit or a miss, and whether called by `/load` or `/exec`). Returns a 503 error
/// response when a new sandbox would exceed `--max-sandboxes` and every live sandbox is busy (kantel-host can retry).
fn assign(
    app: &Arc<App>,
    id: &str,
    mem_mib: usize,
) -> std::result::Result<(Arc<ShellHandle>, &'static str, Busy), Box<Response>> {
    expire(app);
    let mut sessions = app.sessions.lock().unwrap();
    if let Some((handle, busy)) = claim(&mut sessions, &app.sessions, id) {
        return Ok((handle, "session", busy));
    }
    if sessions.len() >= app.cfg.max_sandboxes && !evict_one_idle(&mut sessions) {
        return Err(Box::new(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "sandbox capacity reached on this host; retry", "retryable": true })),
            )
                .into_response(),
        ));
    }
    let mut needs_refill = false;
    let spawn_fresh = || {
        try_spawn_shell(Arc::from(id), mem_mib, false).map_err(|e| {
            tracing::warn!(error = %e, sandbox_id = id, "failed to spawn shell thread");
            Box::new(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "error": format!("could not start sandbox thread: {e}"),
                        "retryable": true,
                    })),
                )
                    .into_response(),
            )
        })
    };
    let (handle, hit) = if mem_mib == DEFAULT_MEMORY_MIB {
        let popped = {
            let mut pool = app.pool.lock().unwrap();
            let h = pool.pop_front();
            needs_refill = pool.len() < app.want.load(Ordering::Relaxed);
            h
        };
        match popped {
            Some(mut h) => {
                h.sandbox_id = Arc::from(id);
                (h, "pool")
            }
            None => (spawn_fresh()?, "miss"),
        }
    } else {
        (spawn_fresh()?, "miss")
    };
    sessions.insert(
        id.to_string(),
        Session {
            handle: Arc::new(handle),
            last_used: Instant::now(),
            inflight: Arc::new(AtomicUsize::new(0)),
        },
    );
    let assigned = match claim(&mut sessions, &app.sessions, id) {
        Some((handle, busy)) => Ok((handle, hit, busy)),
        None => Err(Box::new(err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "session vanished",
        ))),
    };
    drop(sessions);
    if needs_refill && assigned.is_ok() {
        let a = app.clone();
        tokio::task::spawn_blocking(move || refill_pool_or_retry(&a));
    }
    assigned
}

async fn load(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Response {
    let started = Instant::now();
    let Some(id) = sandbox_id(&body) else {
        return err(StatusCode::BAD_REQUEST, "sandboxId required");
    };
    let mem_mib = match clamp_memory(&body) {
        Ok(m) => m,
        Err(r) => return *r,
    };
    let (handle, hit, _busy) = match assign(&app, &id, mem_mib) {
        Ok(v) => v,
        Err(r) => return *r,
    };
    if let Err(e) = handle.load(mem_mib).await {
        return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(json!({ "ok": true, "hit": hit, "ms": started.elapsed().as_secs_f64() * 1e3, "memoryMiB": mem_mib })).into_response()
}

/// The most a command's output (stdout and stderr) may take in an /exec's answer, in the JSON kantel-host sends on. Its
/// link takes messages of 64 MiB at most (proto.MaxMessageBytes), with a little in each beside the output; an answer
/// past that is refused there whole, with nothing of what the command did.
const MAX_ANSWER_OUTPUT: usize = 63 * 1024 * 1024;

/// Raw /exec request fields for Kantel's default manifest provider: keeps `manifest`, `cwd` and `env` as raw JSON
/// slices so large manifests are never parsed into a `serde_json::Value` tree on the way in.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecBody {
    #[serde(default)]
    sandbox_id: Option<Value>,
    #[serde(default)]
    command: Option<Value>,
    #[serde(default)]
    cwd: Option<Box<RawValue>>,
    #[serde(default)]
    env: Option<Box<RawValue>>,
    #[serde(default)]
    manifest: Option<Box<RawValue>>,
    #[serde(default)]
    timeout_ms: Option<Value>,
    #[serde(default, rename = "memoryMiB")]
    memory_mib: Option<Value>,
    #[serde(default)]
    omit_unchanged_manifest: Option<Value>,
}

/// Guest shell request serialised straight from raw slices without allocating a manifest `Value`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GuestExecRequest<'a> {
    command: &'a str,
    cwd: Option<&'a RawValue>,
    env: Option<&'a RawValue>,
    manifest: &'a RawValue,
    base: &'a str,
    max_answer_bytes: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    omit_unchanged_manifest: bool,
}

/// Minimal header check for a guest's raw JSON reply: validates the JSON object and reads `error` / `retryable`
/// without allocating any `Value` for the manifest or output.
#[derive(serde::Deserialize)]
struct GuestReplyMeta<'a> {
    #[serde(default, borrow)]
    error: Option<&'a RawValue>,
    #[serde(default)]
    retryable: Option<bool>,
}

fn reply_response(reply: ShellReply, hit: &'static str, started: Instant) -> Response {
    match reply {
        ShellReply::Raw(mut raw) => {
            if !raw.trim_start().starts_with('{') {
                return err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "bad guest reply: expected JSON object",
                );
            }
            let meta = match serde_json::from_str::<GuestReplyMeta>(&raw) {
                Ok(m) => m,
                Err(e) => {
                    return err(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("bad guest reply: {e}"),
                    );
                }
            };
            if meta.error.is_some() {
                let status = if meta.retryable == Some(true) {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::INTERNAL_SERVER_ERROR
                };
                return (status, [(header::CONTENT_TYPE, "application/json")], raw).into_response();
            }
            let trimmed_len = raw.trim_end().len();
            raw.truncate(trimmed_len);
            if !raw.ends_with('}') {
                return err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "bad guest reply: expected JSON object",
                );
            }
            raw.pop();
            let sep = if raw.trim_start() == "{" { "" } else { "," };
            let ms = started.elapsed().as_secs_f64() * 1e3;
            let _ = std::fmt::Write::write_fmt(
                &mut raw,
                format_args!("{sep}\"hit\":\"{hit}\",\"ms\":{ms}}}"),
            );
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json")],
                raw,
            )
                .into_response()
        }
        ShellReply::Value(mut value) => {
            if value.get("error").is_some() {
                // A command refused because the sandbox's last commit is still running: kantel-host may retry.
                let status = if value["retryable"] == true {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::INTERNAL_SERVER_ERROR
                };
                return (status, Json(value)).into_response();
            }
            value["hit"] = json!(hit);
            value["ms"] = json!(started.elapsed().as_secs_f64() * 1e3);
            Json(value).into_response()
        }
    }
}

async fn exec(State(app): State<Arc<App>>, raw_body: Bytes) -> Response {
    let started = Instant::now();
    if engine().embedding.filesystem.is_none() {
        return exec_manifest_raw(app, raw_body, started).await;
    }
    let body: Value = match serde_json::from_slice(&raw_body) {
        Ok(v) => v,
        Err(e) => return err(StatusCode::BAD_REQUEST, format!("invalid JSON: {e}")),
    };
    let Some(id) = sandbox_id(&body) else {
        return err(StatusCode::BAD_REQUEST, "sandboxId required");
    };
    let mem_mib = match clamp_memory(&body) {
        Ok(m) => m,
        Err(r) => return *r,
    };
    let (handle, hit, _busy) = match assign(&app, &id, mem_mib) {
        Ok(v) => v,
        Err(r) => return *r,
    };
    let wall = body["timeoutMs"]
        .as_u64()
        .filter(|t| *t > 0)
        .map(|t| Duration::from_millis(t).min(MAX_WALL))
        .unwrap_or(DEFAULT_WALL);
    let Prepared {
        workspace,
        mut request,
    } = match prepare_owned(&id, body).await {
        Ok(p) => p,
        Err((status, e)) => return err(status, e),
    };
    request["maxAnswerBytes"] = json!(MAX_ANSWER_OUTPUT);
    let base = request["base"].as_str().unwrap_or_default().to_string();
    let omit_unchanged = request["omitUnchangedManifest"].as_bool().unwrap_or(false);
    let command = Command::new(engine().cfg.cpu, wall);
    match handle
        .exec_raw(
            request.to_string(),
            base,
            omit_unchanged,
            workspace,
            command,
        )
        .await
    {
        Ok(reply) => reply_response(reply, hit, started),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Fast path for Kantel's default per-command manifest provider: keeps the incoming manifest as a raw JSON slice
/// straight into the guest request and parses it in `ManifestWorkspace` only if a workspace op runs.
async fn exec_manifest_raw(app: Arc<App>, raw_body: Bytes, started: Instant) -> Response {
    if !raw_body
        .iter()
        .copied()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|b| b == b'{')
    {
        return match serde_json::from_slice::<serde::de::IgnoredAny>(&raw_body) {
            Ok(_) => err(StatusCode::BAD_REQUEST, "sandboxId required"),
            Err(e) => err(StatusCode::BAD_REQUEST, format!("invalid JSON: {e}")),
        };
    }
    let body: ExecBody = match serde_json::from_slice(&raw_body) {
        Ok(b) => b,
        Err(e) => return err(StatusCode::BAD_REQUEST, format!("invalid JSON: {e}")),
    };
    let Some(id) = sandbox_id_opt(body.sandbox_id.as_ref()) else {
        return err(StatusCode::BAD_REQUEST, "sandboxId required");
    };
    let mem_mib = match clamp_memory_opt(body.memory_mib.as_ref()) {
        Ok(m) => m,
        Err(r) => return *r,
    };
    let (handle, hit, _busy) = match assign(&app, &id, mem_mib) {
        Ok(v) => v,
        Err(r) => return *r,
    };
    let wall = body
        .timeout_ms
        .as_ref()
        .and_then(Value::as_u64)
        .filter(|t| *t > 0)
        .map(|t| Duration::from_millis(t).min(MAX_WALL))
        .unwrap_or(DEFAULT_WALL);
    let manifest_is_object = body
        .manifest
        .as_deref()
        .is_some_and(|r| r.get().trim_start().starts_with('{'));
    let raw_manifest = Arc::new(
        body.manifest
            .filter(|_| manifest_is_object)
            .unwrap_or_else(|| RawValue::from_string("{}".into()).expect("empty object")),
    );
    let workspace: Arc<dyn Workspace> = Arc::new(ManifestWorkspace::from_raw_json(
        engine().store.clone(),
        raw_manifest.clone(),
    ));
    let (base, _) = match workspace.start_manifest().await {
        Ok(v) => v,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")),
    };
    // Only omit an unchanged manifest when the caller explicitly opted in AND supplied an object manifest.
    let omit_unchanged = manifest_is_object
        && body
            .omit_unchanged_manifest
            .as_ref()
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let guest_req = GuestExecRequest {
        command: body.command.as_ref().and_then(Value::as_str).unwrap_or(""),
        cwd: body.cwd.as_deref(),
        env: body.env.as_deref(),
        manifest: raw_manifest.as_ref(),
        base: &base,
        max_answer_bytes: MAX_ANSWER_OUTPUT,
        omit_unchanged_manifest: omit_unchanged,
    };
    let req_json = match serde_json::to_string(&guest_req) {
        Ok(s) => s,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")),
    };
    let command = Command::new(engine().cfg.cpu, wall);
    match handle
        .exec_raw(req_json, base, omit_unchanged, workspace, command)
        .await
    {
        Ok(reply) => reply_response(reply, hit, started),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// One /exec's command for the shell: its workspace (the filesystem provider's) and what the guest's `exec` gets.
pub struct Prepared {
    pub workspace: Arc<dyn crate::workspace::Workspace>,
    pub request: Value,
}

/// Open the command's workspace for an owned /exec `body` and make the guest's request without cloning the manifest
/// when the provider takes it from `body`.
async fn prepare_owned(id: &str, mut body: Value) -> Result<Prepared, (StatusCode, String)> {
    let workspace = engine()
        .filesystem
        .open(id, &body)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    let (base, start_manifest) = workspace
        .start_manifest()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    let from_request = start_manifest.is_none();
    let manifest = match start_manifest {
        Some(m) => m,
        None => body
            .get_mut("manifest")
            .map(Value::take)
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(serde_json::Map::new())),
    };
    let mut request = serde_json::Map::with_capacity(7);
    request.insert(
        "command".into(),
        Value::String(
            body.get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        ),
    );
    request.insert(
        "cwd".into(),
        body.get_mut("cwd").map(Value::take).unwrap_or(Value::Null),
    );
    request.insert(
        "env".into(),
        body.get_mut("env").map(Value::take).unwrap_or(Value::Null),
    );
    request.insert("manifest".into(), manifest);
    request.insert("base".into(), Value::String(base));
    if from_request && body["omitUnchangedManifest"] == true {
        request.insert("omitUnchangedManifest".into(), Value::Bool(true));
    }
    Ok(Prepared {
        workspace,
        request: Value::Object(request),
    })
}

/// Open the command's workspace for an /exec `body` and make the guest's request: the files the shell starts from
/// and the base it commits from are one version of the workspace (with Kantel's provider, the request's manifest).
pub async fn prepare(id: &str, body: &Value) -> Result<Prepared, (StatusCode, String)> {
    let workspace = engine()
        .filesystem
        .open(id, body)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    let (base, start_manifest) = workspace
        .start_manifest()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")))?;
    let from_request = start_manifest.is_none();
    let manifest = match start_manifest {
        Some(m) => m,
        None => body
            .get("manifest")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new())),
    };
    let mut request = serde_json::Map::with_capacity(7);
    request.insert(
        "command".into(),
        Value::String(body["command"].as_str().unwrap_or("").to_string()),
    );
    request.insert("cwd".into(), body["cwd"].clone());
    request.insert("env".into(), body["env"].clone());
    request.insert("manifest".into(), manifest);
    request.insert("base".into(), Value::String(base));
    if from_request && body["omitUnchangedManifest"] == true {
        request.insert("omitUnchangedManifest".into(), Value::Bool(true));
    }
    Ok(Prepared {
        workspace,
        request: Value::Object(request),
    })
}

/// True once the pools are full and start-up work is done, so W3 can take the template snapshot (it waits for this).
fn is_warm(app: &App) -> bool {
    let pool = app.pool.lock().unwrap();
    pool.len() >= app.want.load(Ordering::Relaxed)
        && pool.iter().all(|h| h.is_ready())
        && PY_READY.load(Ordering::Relaxed) >= engine().cfg.python_pool
}

/// kantel-host calls this right after restoring a VM from the template snapshot. Every VM restored from one template
/// starts with the same V8 and Pyodide RNG state, because the pooled isolates were created before the snapshot. We
/// drop every idle pooled and session isolate so they are rebuilt fresh in this VM: the process entropy source (set
/// in main) seeds each new isolate's Math.random from the OS, so the VMs diverge. (Python's `random` is reseeded per
/// run in the guest; `entropy` is accepted for the contract and mixed into the OS-seeded pool.)
async fn reseed(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Json<Value> {
    if let Some(hex) = body["entropy"].as_str()
        && let Ok(bytes) = hex::decode(hex)
    {
        crate::seed_entropy(&bytes);
    }
    app.sessions.lock().unwrap().clear();
    app.pool.lock().unwrap().clear();
    // node's and python's ready isolates too: otherwise each restored VM's first runs share their Math.random.
    crate::isolate::renew_ready_pools();
    let a = app.clone();
    tokio::task::spawn_blocking(move || refill_pool_or_retry(&a))
        .await
        .ok();
    Json(json!({ "ok": true, "idle": app.pool.lock().unwrap().len() }))
}

/// Not in the host protocol: forget a sandbox (its isolate thread ends when its handle drops). Used by tests and the
/// memory benchmark.
async fn unload(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Json<Value> {
    let removed = sandbox_id(&body)
        .and_then(|id| app.sessions.lock().unwrap().remove(&id))
        .is_some();
    Json(json!({ "ok": removed }))
}

/// Serve kantel-host's isolate protocol on `cfg.listen` until Ctrl-C: start the engine with `embedding`, fill the
/// pools, then answer requests. After [`init_v8`](crate::init_v8), and after the process has hardened itself.
pub fn serve(cfg: Config, embedding: crate::Embedding) -> anyhow::Result<()> {
    let debug = std::env::var("KANTEL_ISOLATE_DEBUG").is_ok();
    // Hand freed malloc memory back to the OS every few seconds: isolates come and go on many threads, and glibc
    // otherwise keeps what they freed (jemalloc with background_threads does this itself, but the trim is harmless).
    if cfg!(not(feature = "jemalloc")) {
        std::thread::spawn(|| {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(2));
                unsafe { libc::malloc_trim(0) };
            }
        });
    }
    let io = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(8)
        .enable_all()
        .build()?;
    let handle = io.handle().clone();
    crate::isolate::Engine::init(cfg.clone(), embedding, handle, debug)?;
    // Fill the node/python ready pools.
    crate::isolate::node_refill();
    crate::isolate::python_refill();
    io.block_on(async move {
        let app = App::new(cfg.clone());
        {
            // Pre-load the shell pool.
            let a = app.clone();
            tokio::task::spawn_blocking(move || refill_pool_or_retry(&a))
                .await
                .ok();
        }
        let router = router(app);
        tracing::info!(listen = %cfg.listen, store = %cfg.store.describe(), egress = %cfg.egress.describe(), "kantel-isolate listening");
        if let Some(path) = cfg.listen.strip_prefix("unix:") {
            // Replace a stale socket; kantel-host owns the 0700 directory it lives in.
            let _ = std::fs::remove_file(path);
            let listener = tokio::net::UnixListener::bind(path)?;
            axum::serve(listener, router).with_graceful_shutdown(shutdown()).await?;
        } else {
            let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
            axum::serve(listener, router).with_graceful_shutdown(shutdown()).await?;
        }
        Ok(())
    })
}

async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str) -> Session {
        Session {
            handle: Arc::new(ShellHandle {
                tx: tokio::sync::mpsc::unbounded_channel().0,
                mem_mib: DEFAULT_MEMORY_MIB,
                sandbox_id: Arc::from(id),
                ready: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            }),
            last_used: Instant::now(),
            inflight: Arc::new(AtomicUsize::new(0)),
        }
    }

    #[test]
    fn a_claimed_session_is_never_evicted_until_its_request_ends() {
        let all: Sessions = Arc::default();
        let busy = {
            let mut sessions = all.lock().unwrap();
            sessions.insert("a".into(), session("a"));
            // Claimed under the same lock that found it: in flight before any other request can look.
            let (_, busy) = claim(&mut sessions, &all, "a").expect("claimed");
            assert!(!evict_one_idle(&mut sessions), "a busy session was evicted");
            assert!(sessions.contains_key("a"));
            busy
        };
        drop(busy);
        let mut sessions = all.lock().unwrap();
        assert!(
            evict_one_idle(&mut sessions),
            "an idle session wasn't evicted"
        );
        assert!(sessions.is_empty());
        assert!(claim(&mut sessions, &all, "a").is_none());
    }

    #[tokio::test]
    async fn reply_response_splices_hit_and_ms_without_reparsing_manifest() {
        use http_body_util::BodyExt;

        async fn read_json(res: Response) -> (StatusCode, Value) {
            let status = res.status();
            let bytes = res.into_body().collect().await.unwrap().to_bytes();
            (status, serde_json::from_slice(&bytes).unwrap())
        }

        let started = Instant::now();
        // Normal raw reply (with omitted manifest) gets hit and ms spliced cleanly.
        let (status, val) = read_json(reply_response(
            ShellReply::Raw(r#"{"exitCode":0,"stdout":"ok","stderr":"","changed":[]}"#.into()),
            "session",
            started,
        ))
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(val["exitCode"], 0);
        assert_eq!(val["hit"], "session");
        assert!(val["ms"].as_f64().is_some());
        assert!(val.get("manifest").is_none());

        // Empty JSON object reply gets hit and ms without a leading comma.
        let (status, val) = read_json(reply_response(
            ShellReply::Raw("{}".into()),
            "pool",
            started,
        ))
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(val["hit"], "pool");

        // Error and retryable error replies keep their status codes.
        let (status, val) = read_json(reply_response(
            ShellReply::Raw(r#"{"error":"boom"}"#.into()),
            "session",
            started,
        ))
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(val["error"], "boom");

        let (status, val) = read_json(reply_response(
            ShellReply::Raw(r#"{"error":"busy","retryable":true}"#.into()),
            "session",
            started,
        ))
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(val["retryable"], true);

        // Malformed or non-object guest replies answer 500 (including JSON arrays that match struct fields positionally).
        for bad in ["not-json", "[1,2]", r#"["boom",true]"#, "123"] {
            let (status, val) = read_json(reply_response(
                ShellReply::Raw(bad.into()),
                "session",
                started,
            ))
            .await;
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{bad}");
            assert!(
                val["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("bad guest reply"),
                "{bad}: {val}"
            );
        }

        // Array request bodies to exec_manifest_raw must be refused as missing sandboxId, not parsed positionally.
        let app = App::new(Config::new(std::env::temp_dir()));
        let (status, val) = read_json(
            exec_manifest_raw(
                app.clone(),
                Bytes::from_static(br#"["sbx","echo hi"]"#),
                started,
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(val["error"], "sandboxId required");

        let (status, val) =
            read_json(exec_manifest_raw(app, Bytes::from_static(b"["), started).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            val["error"]
                .as_str()
                .unwrap_or("")
                .starts_with("invalid JSON:"),
            "{val}"
        );
    }
}
