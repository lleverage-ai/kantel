//! Isolates and their lifecycle: one V8 isolate per shell sandbox (on its own thread, kept while the sandbox is
//! used), and a fresh isolate per `node`/`python` run (one run, then discarded), each from the one startup snapshot
//! the process builds. Limits (memory, CPU, wall) come from `limits`; the ops are in `ops`.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use deno_core::{
    JsRuntime, JsRuntimeForSnapshot, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse,
    ModuleSource, ModuleSourceCode, ModuleSpecifier, ModuleType, PollEventLoopOptions,
    ResolutionKind, RuntimeOptions, v8,
};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::bridges::Store;
use crate::config::{Config, DEFAULT_MEMORY_MIB};
use crate::embed::Embedding;
use crate::limits::{Budget, Command, GcWatch, MIB, Scope, Term, gc_watch, near_heap_limit, watch};
use crate::ops::{SnapshotSink, kt};
use crate::workspace::{CommitReply, FilesystemProvider, ManifestProvider, Workspace};

/// How long a terminated shell command may take to unwind before it is abandoned (see spawn_shell).
const STUCK_GRACE: Duration = Duration::from_secs(1);

/// An isolate's kind: the runtime's own three, or one of the embedder's ([`EmbedderKind`], by name).
///
/// [`EmbedderKind`]: crate::EmbedderKind
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub enum Kind {
    Shell,
    Node,
    Python,
    /// An isolate kind of the embedder's own, by its [`EmbedderKind`](crate::EmbedderKind) name.
    Embedder(&'static str),
}

/// The names `__kantel.init` takes for the runtime's own kinds, which an embedder's kind can't have.
const RESERVED_KINDS: [&str; 3] = ["shell", "node", "python"];

impl Kind {
    /// What `__kantel.init` is called with for this kind.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Shell => "shell",
            Kind::Node => "node",
            Kind::Python => "python",
            Kind::Embedder(name) => name,
        }
    }
    fn init_arg(self) -> &'static str {
        self.name()
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Per-command context in an isolate's OpState

/// One isolate's running command. Cloneable: the ops hold it, and a child run shares its parent's `command` so the
/// parent command's CPU budget covers the child.
#[derive(Clone)]
pub struct Ctx {
    pub kind: Kind,
    pub sandbox_id: Arc<str>,
    pub command: Arc<Command>,
    pub budget: Arc<Budget>,
    /// The sandbox's files for this command (the embedder's filesystem provider): what the shell reads, stages
    /// and commits, and what its node/python runs read. None outside a shell command.
    pub workspace: Option<Arc<dyn Workspace>>,
    /// The command's commit, which runs to its end even if the command is stopped while it waits for it.
    pub commit: Arc<CommitSlot>,
    /// In-flight egress fetches from this isolate.
    pub fetches: Arc<AtomicUsize>,
    /// node/python runs the shell started, by run id, so the shell can cancel one (just-bash `timeout`).
    pub children: Arc<Mutex<HashMap<u32, Arc<ChildControl>>>>,
    /// Host commands the shell is running, by run id, so the shell can cancel one (just-bash `timeout`).
    pub host_runs: Arc<Mutex<HashMap<u32, tokio::task::AbortHandle>>>,
}

impl Ctx {
    /// The context of the command running in the isolate whose op state this is, for an embedder's op: the isolate's
    /// kind, sandbox, command (CPU and wall clock) and memory budget. None outside a command.
    pub fn of(state: &deno_core::OpState) -> Option<Ctx> {
        state.try_borrow::<Ctx>().cloned()
    }

    fn new(
        kind: Kind,
        sandbox_id: Arc<str>,
        command: Arc<Command>,
        budget: Arc<Budget>,
        workspace: Option<Arc<dyn Workspace>>,
    ) -> Ctx {
        Ctx {
            kind,
            sandbox_id,
            command,
            budget,
            workspace,
            commit: Arc::default(),
            fetches: Arc::new(AtomicUsize::new(0)),
            children: Arc::new(Mutex::new(HashMap::new())),
            host_runs: Arc::default(),
        }
    }
    pub fn cancel_child(&self, run_id: u32) {
        if let Some(control) = self.children.lock().unwrap().get(&run_id) {
            control.cancel();
        }
    }
}

/// A command's commit to its workspace. The op runs it as a task on the engine's I/O runtime, so dropping the op (the
/// command was stopped, or abandoned with its isolate) doesn't cut a write off part-way; a stopped command's reply
/// waits for it to end, to say what the workspace holds.
#[derive(Default)]
pub struct CommitSlot {
    /// None before a commit; Some(None) while one runs; Some(Some(outcome)) after.
    state: Mutex<Option<Option<Result<CommitReply, String>>>>,
    /// The running commit's removals, then (once it is committed) added to `committed`.
    removes: Mutex<Vec<String>>,
    /// Every removal the command's committed commits made, which a stopped command's reply drops as the guest would.
    committed: Mutex<Vec<String>>,
    done: std::sync::Condvar,
}

impl CommitSlot {
    /// A commit, removing `removes`, starts. False while another of the command's commits is still running: one at a
    /// time, so a stopped command's reply knows which it waited for.
    pub fn start(&self, removes: Vec<String>) -> bool {
        let mut state = self.state.lock().unwrap();
        if matches!(*state, Some(None)) {
            return false;
        }
        *state = Some(None);
        *self.removes.lock().unwrap() = removes;
        true
    }
    /// It ended, with this outcome.
    pub fn finish(&self, outcome: Result<CommitReply, String>) {
        if let Ok(CommitReply::Committed { .. }) = outcome {
            let removes = std::mem::take(&mut *self.removes.lock().unwrap());
            self.committed.lock().unwrap().extend(removes);
        }
        *self.state.lock().unwrap() = Some(Some(outcome));
        self.done.notify_all();
    }
    /// A commit is running now.
    pub fn running(&self) -> bool {
        matches!(*self.state.lock().unwrap(), Some(None))
    }
    /// The removals of every commit of the command that was committed.
    pub fn committed_removes(&self) -> Vec<String> {
        self.committed.lock().unwrap().clone()
    }
    /// The outcome of the commit the command started, waiting up to `timeout` for it to end: None if it never
    /// started one, `Err` if it failed or is still running.
    pub fn wait(&self, timeout: Duration) -> Option<Result<CommitReply, String>> {
        let state = self.state.lock().unwrap();
        let (state, _) = self
            .done
            .wait_timeout_while(state, timeout, |s| matches!(s, Some(None)))
            .unwrap();
        match &*state {
            None => None,
            Some(None) => Some(Err(format!(
                "the commit was still running {timeout:?} after the command was stopped"
            ))),
            Some(Some(outcome)) => Some(outcome.clone()),
        }
    }
}

/// Run `fut` on the engine's I/O runtime and wait for it from this (non-async) thread, up to `timeout`.
fn on_io<T: Send + 'static>(
    fut: impl std::future::Future<Output = T> + Send + 'static,
    timeout: Duration,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    engine().io.spawn(async move {
        let _ = tx.send(fut.await);
    });
    rx.recv_timeout(timeout).ok()
}

/// How long a stopped command's reply waits for the workspace to say what it holds (after waiting for its commit,
/// `Config::commit_grace`).
const SYNC_GRACE: Duration = Duration::from_secs(5);

/// Commits still running after their stopped command's reply, by sandbox: the sandbox's next command waits for its
/// one (and is refused, retryable, if it is still running), so a late write can't land over later work. Kept here,
/// not with the isolate, so replacing the isolate or the sandbox's session doesn't lose it.
static PENDING: std::sync::LazyLock<Mutex<HashMap<String, Arc<CommitSlot>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Wait (up to the grace) for a commit of `sandbox_id`'s that outlived its command. An error while it still runs.
fn pending_commit(sandbox_id: &str) -> std::result::Result<(), String> {
    let Some(slot) = PENDING.lock().unwrap().get(sandbox_id).cloned() else {
        return Ok(());
    };
    let _ = slot.wait(engine().cfg.commit_grace);
    if slot.running() {
        return Err(
            "the sandbox's last command is still saving its changes; try again shortly".into(),
        );
    }
    let mut pending = PENDING.lock().unwrap();
    if pending
        .get(sandbox_id)
        .is_some_and(|p| Arc::ptr_eq(p, &slot))
    {
        pending.remove(sandbox_id);
    }
    Ok(())
}

/// The files a stopped command's reply reports, and its commit's outcome when it wasn't `committed`. A command
/// stopped before it started committing changed nothing: its own manifest. One stopped while committing (or after)
/// may have changed the workspace: the manifest with the workspace's changes since the command's base applied, as
/// the guest does with a catch-up.
fn stopped_files(
    sandbox_id: &str,
    manifest: Value,
    base: &str,
    workspace: &Arc<dyn Workspace>,
    slot: &Arc<CommitSlot>,
) -> (Value, Value, Option<Value>) {
    let Some(outcome) = slot.wait(engine().cfg.commit_grace) else {
        return (manifest, json!([]), None);
    };
    if slot.running() {
        PENDING
            .lock()
            .unwrap()
            .insert(sandbox_id.to_string(), slot.clone());
    }
    // Committed commits' removals are the workspace's too, even of entries its provider never listed.
    let removes = slot.committed_removes();
    let commit = match &outcome {
        Ok(CommitReply::Committed { .. }) => None,
        Ok(CommitReply::Unknown { error, .. }) => {
            Some(json!({ "status": "unknown", "error": error }))
        }
        Ok(CommitReply::Failed {
            error,
            quota_exceeded,
            ..
        }) => {
            let mut failed = json!({ "status": "failed", "error": error });
            if let Some(detail) = quota_exceeded {
                failed["quotaExceeded"] = Value::Object(detail.clone());
            }
            Some(failed)
        }
        Ok(CommitReply::Fenced { error }) => Some(json!({ "status": "fenced", "error": error })),
        Err(error) => Some(json!({ "status": "unknown", "error": error })),
    };
    let (ws, base_owned) = (workspace.clone(), base.to_string());
    match on_io(async move { ws.sync(&base_owned).await }, SYNC_GRACE) {
        Some(Ok(catch_up)) => {
            let (files, changed) =
                crate::workspace::manifest::apply_catch_up(&manifest, &catch_up, &removes);
            (files, json!(changed), commit)
        }
        // The workspace can't say what it holds: the command's changes may or may not be in it.
        Some(Err(e)) => (
            manifest,
            json!([]),
            Some(json!({ "status": "unknown", "error": format!("{e:#}") })),
        ),
        None => (
            manifest,
            json!([]),
            Some(
                json!({ "status": "unknown", "error": "the workspace didn't answer after the command was stopped" }),
            ),
        ),
    }
}

/// A stopped command's reply.
fn stopped_reply(
    t: Term,
    mem: usize,
    command: &Command,
    files: (Value, Value, Option<Value>),
) -> Value {
    let (manifest, changed, commit) = files;
    let mut reply = json!({
        "exitCode": t.exit_code(), "stdout": "",
        "stderr": t.message("kantel", mem, command.cpu_limit, command.wall),
        "manifest": manifest, "changed": changed, "terminated": t.name(),
        "timings": {},
    });
    if let Some(commit) = commit {
        reply["commit"] = commit;
    }
    reply
}

/// A node/python run the shell can cancel: it stops the child isolate once the child has registered itself.
#[derive(Default)]
pub struct ChildControl {
    watched: Mutex<Option<Arc<crate::limits::Watched>>>,
    cancelled: std::sync::atomic::AtomicBool,
}
impl ChildControl {
    fn register(&self, w: Arc<crate::limits::Watched>) {
        if self.cancelled.load(Ordering::SeqCst) {
            w.stop(Term::Cancel);
        }
        *self.watched.lock().unwrap() = Some(w);
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(w) = self.watched.lock().unwrap().as_ref() {
            w.stop(Term::Cancel);
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// A node/python run's view of the files

#[derive(Clone)]
pub enum FileRef {
    /// Bytes inline in `payload` (files the command changed this run).
    Inline(usize, usize),
    /// A blob by digest (untouched files; read from STORE when the run opens it).
    Blob(String),
}

/// node's module overlay: files the run wrote, by absolute path (Some = bytes, charged to the isolate while kept;
/// None = removed).
pub type Overlay = Arc<Mutex<HashMap<String, Option<crate::hostbuf::HeldBytes>>>>;

pub struct RunState {
    pub index: HashMap<String, FileRef>,
    pub payload: Arc<Vec<u8>>,
    pub stdin: Vec<u8>,
    /// node module loader: files the run wrote, by absolute path (Some = bytes, None = removed).
    pub overlay: Overlay,
    /// node module loader: each built-in's export names, so a `node:fs` import gets named exports.
    pub builtins: Arc<Mutex<HashMap<String, Vec<String>>>>,
    /// The shell command's workspace, which the run's untouched files are read from.
    pub workspace: Option<Arc<dyn Workspace>>,
}

impl RunState {
    pub fn file(&self, path: &str) -> Result<Vec<u8>> {
        resolve_file(&self.index, &self.payload, self.workspace.as_ref(), path)
    }
}

/// Read one of a run's files synchronously (node's fs and python's FS are synchronous; the run has its own thread).
fn resolve_file(
    index: &HashMap<String, FileRef>,
    payload: &[u8],
    workspace: Option<&Arc<dyn Workspace>>,
    path: &str,
) -> Result<Vec<u8>> {
    match index.get(path) {
        None => bail!("ENOENT: {path}"),
        Some(FileRef::Inline(off, len)) => payload
            .get(*off..off + len)
            .map(|s| s.to_vec())
            .ok_or_else(|| anyhow!("bad inline file")),
        Some(FileRef::Blob(file)) => {
            let file = file.clone();
            let workspace = workspace
                .cloned()
                .ok_or_else(|| anyhow!("{path}: the run has no workspace to read it from"))?;
            let (tx, rx) = std::sync::mpsc::channel();
            engine().io.spawn(async move {
                let _ = tx.send(workspace.read(&file, 256 * crate::limits::MIB, None).await);
            });
            rx.recv()?.map_err(|e| anyhow!("{path}: {e}"))
        }
    }
}

#[derive(Default)]
pub struct RunResult(pub Option<Vec<u8>>);

// ---------------------------------------------------------------------------------------------------------------
// The process-wide engine: config, STORE, the snapshot, the pools, the run limiter and the shared wasm module.

pub struct Engine {
    pub cfg: Config,
    pub embedding: Embedding,
    /// Where sandboxes' files come from: the embedding's provider, or Kantel's manifest per command over `store`.
    pub filesystem: Arc<dyn FilesystemProvider>,
    pub store: Arc<Store>,
    pub io: tokio::runtime::Handle,
    pub egress: crate::bridges::Target,
    pub debug: bool,
    snapshot: &'static [u8],
    assets: Mutex<HashMap<std::path::PathBuf, Arc<Vec<u8>>>>,
    python_snapshot_src: OnceLock<Arc<Vec<u8>>>,
    pub stats: Stats,
    /// Concurrent node/python runs across all sandboxes.
    pub runs: Arc<tokio::sync::Semaphore>,
}

#[derive(Default)]
pub struct Stats {
    pub node_runs: AtomicU64,
    pub python_runs: AtomicU64,
    pub terminations_cpu: AtomicU64,
    pub terminations_memory: AtomicU64,
    pub terminations_wall: AtomicU64,
    pub rebuilds: AtomicU64,
}

impl Stats {
    pub fn count_term(&self, t: Term) {
        match t {
            Term::Cpu => &self.terminations_cpu,
            Term::Memory => &self.terminations_memory,
            Term::Wall => &self.terminations_wall,
            _ => return,
        }
        .fetch_add(1, Ordering::Relaxed);
    }
}

static ENGINE: OnceLock<Engine> = OnceLock::new();
static WASM: Mutex<Option<(v8::CompiledWasmModule, String)>> = Mutex::new(None);

pub fn engine() -> &'static Engine {
    ENGINE.get().expect("engine not started")
}

impl Engine {
    /// Start the process's engine: the runtime's settings, the embedder's parts, the I/O runtime its bridges and
    /// ops use, and whether guest logs are shown. Once per process, after [`init_v8`](crate::init_v8): it builds
    /// the startup snapshot every isolate is made from.
    pub fn init(
        cfg: Config,
        embedding: Embedding,
        io: tokio::runtime::Handle,
        debug: bool,
    ) -> Result<&'static Engine> {
        let store = Arc::new(Store::with_runtime(cfg.store.clone(), io.clone()));
        for (i, kind) in embedding.kinds.iter().enumerate() {
            if kind.name.is_empty() || RESERVED_KINDS.contains(&kind.name) {
                bail!("an embedder's isolate kind can't be named {:?}", kind.name);
            }
            if embedding.kinds[..i].iter().any(|k| k.name == kind.name) {
                bail!("the isolate kind {:?} is given twice", kind.name);
            }
        }
        let snapshot = build_snapshot(&embedding)?;
        let filesystem = embedding
            .filesystem
            .clone()
            .unwrap_or_else(|| Arc::new(ManifestProvider::new(store.clone())));
        let egress = cfg.egress.clone();
        let runs = Arc::new(tokio::sync::Semaphore::new(cfg.max_runs));
        let built = Engine {
            cfg,
            embedding,
            filesystem,
            store,
            io,
            egress,
            debug,
            snapshot,
            assets: Mutex::new(HashMap::new()),
            python_snapshot_src: OnceLock::new(),
            stats: Stats::default(),
            runs,
        };
        ENGINE
            .set(built)
            .map_err(|_| anyhow!("engine already set"))?;
        Ok(engine())
    }

    /// The startup snapshot every isolate starts from: the guest bundle evaluated, and the embedder's kinds' runtimes.
    pub fn snapshot(&self) -> &'static [u8] {
        self.snapshot
    }

    /// The embedder's kind of this name, if the embedding has one.
    fn embedder_kind(&self, name: &str) -> Option<&crate::EmbedderKind> {
        self.embedding.kinds.iter().find(|k| k.name == name)
    }

    /// A Pyodide asset, by absolute path or relative to `--assets/pyodide`, read once and cached. Only inside that
    /// directory.
    pub fn read_asset(&self, path: &str) -> Result<Vec<u8>> {
        let path = path.strip_prefix("file://").unwrap_or(path);
        let base = &self.cfg.pyodide;
        let joined = if path.starts_with('/') {
            std::path::PathBuf::from(path)
        } else {
            base.join(path)
        };
        let canon =
            std::fs::canonicalize(&joined).map_err(|e| anyhow!("{}: {e}", joined.display()))?;
        if !canon.starts_with(base) {
            bail!("{}: outside the assets directory", joined.display());
        }
        let mut cache = self.assets.lock().unwrap();
        if let Some(b) = cache.get(&canon) {
            return Ok(b.as_ref().clone());
        }
        let bytes = Arc::new(std::fs::read(&canon)?);
        cache.insert(canon, bytes.clone());
        Ok(bytes.as_ref().clone())
    }

    /// A fresh copy of the Pyodide memory snapshot (read from disk once into an immutable source).
    pub fn python_snapshot(&self) -> Result<Vec<u8>> {
        let src = match self.python_snapshot_src.get() {
            Some(s) => s.clone(),
            None => {
                let bytes = Arc::new(
                    std::fs::read(&self.cfg.python_snapshot)
                        .map_err(|e| anyhow!("python snapshot: {e}"))?,
                );
                let _ = self.python_snapshot_src.set(bytes.clone());
                self.python_snapshot_src.get().cloned().unwrap_or(bytes)
            }
        };
        Ok(src.as_ref().clone())
    }

    pub fn cached_wasm_info() -> Option<String> {
        WASM.lock().unwrap().as_ref().map(|(_, i)| i.clone())
    }
    pub fn store_wasm(module: v8::CompiledWasmModule, info: String) {
        *WASM.lock().unwrap() = Some((module, info));
    }
}

/// The compiled Pyodide module another isolate compiled, as a WasmModuleObject in `scope` (undefined if none). The
/// lock is held only to build the object; `CompiledWasmModule` is a refcounted handle, not owned memory.
pub fn cached_wasm_object<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Value> {
    match WASM.lock().unwrap().as_ref() {
        Some((compiled, _)) => v8::WasmModuleObject::from_compiled_module(scope, compiled)
            .map(|m| m.into())
            .unwrap_or_else(|| v8::undefined(scope).into()),
        None => v8::undefined(scope).into(),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// A live isolate

pub struct Live {
    pub rt: JsRuntime,
    pub handle: v8::IsolateHandle,
    pub budget: Arc<Budget>,
    #[allow(dead_code)]
    pub kind: Kind,
    gc: GcWatch,
}

impl Drop for Live {
    fn drop(&mut self) {
        // Off before the isolate goes: GC while it is torn down must not reach the budget's epilogue.
        self.gc.remove(self.rt.v8_isolate());
    }
}

fn module_loader(kind: Kind) -> Option<Rc<dyn ModuleLoader>> {
    match kind {
        Kind::Node => Some(Rc::new(NodeModuleLoader::new())),
        Kind::Python => Some(Rc::new(AssetModuleLoader)),
        Kind::Shell | Kind::Embedder(_) => None,
    }
}

/// A new isolate of `kind` held to `mem_mib` of memory, with its entry point from `__kantel.init`. Panics where
/// [`try_new_live`] answers an error.
pub fn new_live(kind: Kind, mem_mib: usize) -> Live {
    try_new_live(kind, mem_mib).expect("guest init")
}

/// A new isolate of `kind` held to `mem_mib` of memory (on this thread, inside a tokio runtime), from the startup
/// snapshot, with `globalThis.__kantelEntry` set to what `__kantel.init(kind)` returns (`__kantel.init(name, runtime)`
/// for an embedder kind with a runtime: what its runtime returned). Code generation from strings is off in a shell
/// isolate and in an embedder's. An error for an embedder kind the embedding doesn't have, or if `init` throws.
pub fn try_new_live(kind: Kind, mem_mib: usize) -> Result<Live> {
    let eng = engine();
    let own = match kind {
        Kind::Embedder(name) => Some(
            eng.embedder_kind(name)
                .ok_or_else(|| anyhow!("the embedding has no isolate kind {name:?}"))?,
        ),
        _ => None,
    };
    let snapshot = eng.snapshot();
    let limit = mem_mib * MIB;
    let budget = Budget::new(limit);
    let params = crate::memory::create_params(&budget);
    let mut rt = JsRuntime::new(RuntimeOptions {
        extensions: extensions(&engine().embedding),
        startup_snapshot: Some(snapshot),
        create_params: Some(params),
        module_loader: module_loader(kind),
        ..Default::default()
    });
    // Before any guest code: the ops charge the bytes they return to this budget (hostbuf.rs).
    rt.op_state()
        .borrow_mut()
        .put(crate::hostbuf::IsolateBudget(budget.clone()));
    let handle = rt.v8_isolate().thread_safe_handle();
    budget.set_handle(handle.clone());
    rt.add_near_heap_limit_callback(near_heap_limit(&budget, handle.clone()));
    let gc = gc_watch(rt.v8_isolate(), &budget);
    if matches!(kind, Kind::Shell | Kind::Embedder(_)) {
        // The shell never needs JS eval, and its isolate is long-lived, so eval and new Function throw there; an
        // embedder's kind starts the same way (the embedder may turn it on for its own isolates). A node/python isolate
        // is single-use (one run, then discarded) and its CommonJS loader builds a function from the run's own source,
        // so codegen stays on for those.
        deno_core::scope!(scope, &mut rt);
        scope
            .get_current_context()
            .set_allow_generation_from_strings(false);
    }
    // Made before init runs, so an isolate whose init fails is dropped with its GC watch removed.
    let mut live = Live {
        rt,
        handle,
        budget,
        kind,
        gc,
    };
    // Keep only this kind's entry; init removes Deno/__bootstrap/__infra/__kantel so guest code can't reach the ops.
    // With embedder kinds' runtimes in the snapshot, every isolate takes their holder off the global first, and only
    // a kind's own isolates hand its runtime to init.
    let init = if has_kind_runtimes(&eng.embedding) {
        let runtime = match own {
            Some(k) if !k.runtime.is_empty() => format!(", kinds[{}]", lit(k.name)),
            _ => String::new(),
        };
        // Fails closed: an isolate whose holder couldn't be taken off isn't made.
        format!(
            "{{ const kinds = globalThis.{KINDS_HOLDER}; \
             if (!(delete globalThis.{KINDS_HOLDER}) || Object.hasOwn(globalThis, {holder})) \
             throw new Error(\"the embedder kinds' runtimes couldn't be taken off the global\"); \
             globalThis.__kantelEntry = globalThis.__kantel.init({}{runtime}); }}",
            lit(kind.init_arg()),
            holder = lit(KINDS_HOLDER),
        )
    } else {
        format!(
            "globalThis.__kantelEntry = globalThis.__kantel.init({});",
            lit(kind.init_arg())
        )
    };
    live.rt
        .execute_script("kt:init", init)
        .map_err(|e| anyhow!("{} isolate: guest init: {e}", kind.name()))?;
    Ok(live)
}

/// Call `globalThis.__kantelEntry.<method>(args...)` and await the result as a string. The ops the guest used run on
/// the event loop, so this pumps it to settle any promise the call returns.
async fn call(rt: &mut JsRuntime, method: &str, args: &[&str]) -> Result<String> {
    let arg_list = args.iter().map(|a| lit(a)).collect::<Vec<_>>().join(",");
    let script = format!("globalThis.__kantelEntry.{method}({arg_list})");
    let value = rt
        .execute_script("kt:call", script)
        .map_err(|e| anyhow!("{e}"))?;
    let resolved = rt.resolve(value);
    let value = rt
        .with_event_loop_promise(resolved, PollEventLoopOptions::default())
        .await
        .map_err(|e| anyhow!("{e}"))?;
    deno_core::scope!(scope, &mut *rt);
    let local = v8::Local::new(scope, value);
    Ok(local.to_rust_string_lossy(scope))
}

fn lit(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

fn bind(rt: &mut JsRuntime, ctx: Ctx) {
    rt.op_state().borrow_mut().put(ctx);
}

fn unbind(rt: &mut JsRuntime) {
    rt.op_state().borrow_mut().try_take::<Ctx>();
}

// ---------------------------------------------------------------------------------------------------------------
// Shell isolates: one thread each, kept while the sandbox is used

pub enum ShellCmd {
    Load {
        mem_mib: usize,
        reply: oneshot::Sender<()>,
    },
    Exec {
        sandbox_id: Arc<str>,
        body: String,
        base: String,
        workspace: Arc<dyn Workspace>,
        command: Arc<Command>,
        reply: oneshot::Sender<Value>,
    },
}

/// Rebuild a command's starting manifest from the JSON request sent to the guest. Used only in the rare
/// terminated-command branches so the normal path carries no second copy of the manifest.
fn starting_manifest(body: &str) -> Value {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|mut v| v.get_mut("manifest").map(Value::take))
        .unwrap_or_else(|| json!({}))
}

/// A sandbox's shell isolate, on its own thread for as long as the handle is kept (the thread ends when the last
/// handle is dropped).
pub struct ShellHandle {
    pub tx: mpsc::UnboundedSender<ShellCmd>,
    pub mem_mib: usize,
    pub sandbox_id: Arc<str>,
}

impl ShellHandle {
    /// Run one command in the sandbox's shell: `request` is what the guest's `exec` entry gets (as JSON), and the
    /// answer is its reply, or the runtime's own when it stopped the command (`terminated`, with `request["manifest"]`
    /// as the files, unchanged). `workspace` is the command's files ([`FilesystemProvider::open`]), which the shell's
    /// ops read, stage and commit. `command` holds the CPU budget and wall-clock deadline.
    pub async fn exec(
        &self,
        request: &Value,
        workspace: Arc<dyn Workspace>,
        command: Arc<Command>,
    ) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        let base = request["base"].as_str().unwrap_or_default().to_string();
        self.tx
            .send(ShellCmd::Exec {
                sandbox_id: self.sandbox_id.clone(),
                body: request.to_string(),
                base,
                workspace,
                command,
                reply,
            })
            .map_err(|_| anyhow!("isolate thread stopped"))?;
        rx.await.map_err(|_| anyhow!("isolate thread stopped"))
    }

    /// Make sure the sandbox's isolate has `mem_mib` of memory (rebuilding it if it has another limit).
    pub async fn load(&self, mem_mib: usize) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(ShellCmd::Load { mem_mib, reply })
            .map_err(|_| anyhow!("isolate thread stopped"))?;
        rx.await.map_err(|_| anyhow!("isolate thread stopped"))
    }
}

pub fn spawn_shell(sandbox_id: Arc<str>, mem_mib: usize, warmup: bool) -> ShellHandle {
    let (tx, mut rx) = mpsc::unbounded_channel::<ShellCmd>();
    let id = sandbox_id.clone();
    std::thread::Builder::new()
        .name("kt-shell".into())
        .stack_size(8 * MIB)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("shell tokio");
            let _entered = rt.enter();
            let mut live = new_live(Kind::Shell, mem_mib);
            if warmup {
                // Run one empty command so just-bash's code is compiled before the sandbox's first real command.
                let command = Command::new(Duration::from_secs(10), Duration::from_secs(10));
                bind(
                    &mut live.rt,
                    Ctx::new(
                        Kind::Shell,
                        id.clone(),
                        command.clone(),
                        live.budget.clone(),
                        Default::default(),
                    ),
                );
                let guard = watch(
                    live.handle.clone(),
                    command,
                    live.budget.clone(),
                    Scope::Command,
                );
                let _ = rt.block_on(call(
                    &mut live.rt,
                    "exec",
                    &[r#"{"command":"true","manifest":{}}"#],
                ));
                drop(guard);
                unbind(&mut live.rt);
            }
            // One block_on per step rather than one around the loop, so a stuck command's isolate can be dropped
            // between them, outside any poll (dropping it inside one aborts V8).
            while let Some(cmd) = rt.block_on(rx.recv()) {
                {
                    match cmd {
                        ShellCmd::Load { mem_mib, reply } => {
                            if mem_mib != live.budget.limit() / MIB {
                                // The old isolate goes first: rusty_v8 isolates are dropped in reverse order of
                                // creation.
                                drop(live);
                                live = new_live(Kind::Shell, mem_mib);
                            }
                            let _ = reply.send(());
                        }
                        ShellCmd::Exec {
                            sandbox_id,
                            body,
                            base,
                            workspace,
                            command,
                            reply,
                        } => {
                            live.budget.reset_exceeded();
                            // A commit an earlier command left running goes first.
                            if let Err(error) = pending_commit(&sandbox_id) {
                                let _ = reply.send(json!({ "error": error, "retryable": true }));
                                continue;
                            }
                            let sandbox = sandbox_id.to_string();
                            let ctx = Ctx::new(
                                Kind::Shell,
                                sandbox_id,
                                command.clone(),
                                live.budget.clone(),
                                Some(workspace.clone()),
                            );
                            let commit_slot = ctx.commit.clone();
                            bind(&mut live.rt, ctx);
                            let guard = watch(
                                live.handle.clone(),
                                command.clone(),
                                live.budget.clone(),
                                Scope::Command,
                            );
                            let mem = live.budget.limit() / MIB;
                            // The shell isolate is long-lived and reused, so let the terminated call run to its error
                            // (terminate_execution makes execute_script / the event loop return Err) rather than
                            // abandoning it mid-op — abandoning while it awaits a child node/python op leaves the
                            // isolate in a state that aborts V8. Except when the call is stuck: a termination that
                            // lands in a timer callback or an event-loop tick is swallowed by deno_core, which then
                            // never schedules the remaining timers, so the call never settles. Then (only after a
                            // grace period, by which time children have been stopped too) the call is abandoned and
                            // the isolate replaced.
                            let watched = guard.watched().clone();
                            let args = [body.as_str()];
                            let result = rt.block_on(async {
                                tokio::select! {
                                    biased;
                                    r = call(&mut live.rt, "exec", &args) => Some(r),
                                    _ = async {
                                        watched.tripped().await;
                                        tokio::time::sleep(STUCK_GRACE).await;
                                    } => None,
                                }
                            });
                            let term = guard.watched().term();
                            drop(guard);
                            // Between commands the isolate has no context: an op that still runs answers "no isolate
                            // context" (and Ctx::of None) rather than acting for the command that ended.
                            unbind(&mut live.rt);
                            let Some(result) = result else {
                                let t = term.unwrap_or(Term::Wall);
                                tracing::warn!(
                                    term = t.name(),
                                    "shell command stuck after termination; replacing its isolate"
                                );
                                engine().stats.count_term(t);
                                engine().stats.rebuilds.fetch_add(1, Ordering::Relaxed);
                                live.rt.v8_isolate().cancel_terminate_execution();
                                // Dropped before the new one is made (rusty_v8 isolates go in reverse order).
                                drop(live);
                                live = new_live(Kind::Shell, mem);
                                let files = stopped_files(
                                    &sandbox,
                                    starting_manifest(&body),
                                    &base,
                                    &workspace,
                                    &commit_slot,
                                );
                                let _ = reply.send(stopped_reply(t, mem, &command, files));
                                continue;
                            };
                            let value = match (result, term) {
                                (Ok(s), None) => serde_json::from_str(&s).unwrap_or_else(
                                    |e| json!({ "error": format!("bad guest reply: {e}") }),
                                ),
                                (_, Some(t)) if t != Term::Exit => {
                                    engine().stats.count_term(t);
                                    engine().stats.rebuilds.fetch_add(1, Ordering::Relaxed);
                                    // Reuse the isolate (dropping it here, inside the event-loop turn, would abort
                                    // V8): clear the terminate flag, shrink the heap, and RE-ARM the heap guard by
                                    // installing a fresh near-heap-limit callback — the previous one is one-shot
                                    // (it won't terminate twice, to survive teardown GC), so a reused isolate would
                                    // otherwise have no heap guard for its next command (review finding H1). Each
                                    // exec builds its own bash and filesystem from the manifest, so nothing carries
                                    // over. The old callback goes with the heap limit it raised restored (once the
                                    // garbage is collected), so the next command has the backstop at memoryMiB again.
                                    live.rt.v8_isolate().cancel_terminate_execution();
                                    live.rt.v8_isolate().low_memory_notification();
                                    live.rt.remove_near_heap_limit_callback(
                                        live.budget.initial_heap_limit(),
                                    );
                                    live.rt.add_near_heap_limit_callback(near_heap_limit(
                                        &live.budget.clone(),
                                        live.handle.clone(),
                                    ));
                                    let files = stopped_files(
                                        &sandbox,
                                        starting_manifest(&body),
                                        &base,
                                        &workspace,
                                        &commit_slot,
                                    );
                                    stopped_reply(t, mem, &command, files)
                                }
                                (Ok(s), Some(_)) => serde_json::from_str(&s)
                                    .unwrap_or_else(|_| json!({ "error": "guest stopped" })),
                                (Err(e), _) => json!({ "error": format!("{e:#}") }),
                            };
                            let _ = reply.send(value);
                            // The heap figure the budget holds against buffers and wasm is the last GC's, and the
                            // buffers of the files a command read count until V8 frees them: after a command that
                            // left a lot of either, collect now (the reply has gone) so the next command isn't
                            // refused memory it has, and an idle sandbox doesn't keep it.
                            if live.budget.total() > live.budget.limit() / 4 {
                                live.rt.v8_isolate().low_memory_notification();
                            }
                        }
                    }
                }
            }
        })
        .expect("spawn shell thread");
    ShellHandle {
        tx,
        mem_mib,
        sandbox_id,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// node/python runs: one fresh isolate each, with a ready pool

pub struct Job {
    #[allow(dead_code)]
    pub ctx_kind: Kind,
    pub sandbox_id: Arc<str>,
    pub command: Arc<Command>,
    pub budget_mem: usize,
    pub run: RunState,
    pub meta: String,
    pub control: Arc<ChildControl>,
    pub reply: oneshot::Sender<Vec<u8>>,
    pub permit: tokio::sync::OwnedSemaphorePermit,
}

fn pack_error(code: i64, stderr: &str) -> Vec<u8> {
    crate::bridges::pack(
        &json!({ "exitCode": code, "stdout": "", "stderr": stderr, "writes": [], "removes": [], "mkdirs": [], "symlinks": [] }),
        &[],
    )
}

/// A terminated node/python run: carries `terminated` so the shell propagates it (exit 137/152) to /exec, as a
/// shell command's own termination does (review finding H9).
fn pack_terminated(t: Term, stderr: &str) -> Vec<u8> {
    crate::bridges::pack(
        &json!({ "exitCode": t.exit_code(), "stdout": "", "stderr": stderr, "terminated": t.name(), "writes": [], "removes": [], "mkdirs": [], "symlinks": [] }),
        &[],
    )
}

/// Run `node`/`python` for the shell. The child isolate is watched under the shell command's budget, so its CPU
/// counts against the command total, and it shares the command's wall deadline.
pub async fn run_child(kind: Kind, parent: &Ctx, meta: String, payload: Vec<u8>) -> Vec<u8> {
    let eng = engine();
    let permit = match eng.runs.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => {
            let name = if kind == Kind::Node { "node" } else { "python" };
            return pack_error(
                1,
                &format!("{name}: the runtime is busy (too many concurrent runs). Try again.\n"),
            );
        }
    };
    let parsed: Value = match serde_json::from_str(&meta) {
        Ok(v) => v,
        Err(e) => return pack_error(1, &format!("runtime: bad request ({e})\n")),
    };
    let run_id = parsed["runId"].as_u64().unwrap_or(0) as u32;
    let index = parse_index(&parsed);
    let stdin = slice_of(&parsed["stdin"], &payload);
    let run = RunState {
        index,
        payload: Arc::new(payload),
        stdin,
        overlay: Arc::new(Mutex::new(HashMap::new())),
        builtins: Arc::new(Mutex::new(HashMap::new())),
        workspace: parent.workspace.clone(),
    };
    let control = Arc::new(ChildControl::default());
    parent
        .children
        .lock()
        .unwrap()
        .insert(run_id, control.clone());
    let (reply, rx) = oneshot::channel();
    let job = Job {
        ctx_kind: kind,
        sandbox_id: parent.sandbox_id.clone(),
        command: parent.command.clone(),
        budget_mem: parent.budget.limit() / MIB,
        run,
        meta,
        control,
        reply,
        permit,
    };
    match kind {
        Kind::Node => {
            eng.stats.node_runs.fetch_add(1, Ordering::Relaxed);
            node_dispatch(job);
        }
        _ => {
            eng.stats.python_runs.fetch_add(1, Ordering::Relaxed);
            python_dispatch(job);
        }
    }
    let out = rx
        .await
        .unwrap_or_else(|_| pack_error(1, "runtime: the run's thread stopped\n"));
    parent.children.lock().unwrap().remove(&run_id);
    out
}

fn slice_of(v: &Value, payload: &[u8]) -> Vec<u8> {
    if let Some(a) = v.as_array() {
        let off = a.first().and_then(Value::as_u64).unwrap_or(0) as usize;
        let len = a.get(1).and_then(Value::as_u64).unwrap_or(0) as usize;
        return payload
            .get(off..off + len)
            .map(|s| s.to_vec())
            .unwrap_or_default();
    }
    Vec::new()
}

fn parse_index(parsed: &Value) -> HashMap<String, FileRef> {
    let mut index = HashMap::new();
    if let Some(obj) = parsed["index"].as_object() {
        for (path, entry) in obj {
            if entry.get("kind").and_then(Value::as_str) != Some("file") {
                continue;
            }
            if let Some(sha) = entry.get("sha").and_then(Value::as_str) {
                index.insert(path.clone(), FileRef::Blob(sha.to_string()));
            } else if let Some(at) = entry.get("data").and_then(Value::as_array) {
                let off = at.first().and_then(Value::as_u64).unwrap_or(0) as usize;
                let len = at.get(1).and_then(Value::as_u64).unwrap_or(0) as usize;
                index.insert(path.clone(), FileRef::Inline(off, len));
            }
        }
    }
    index
}

// node/python warm pools ------------------------------------------------------------------------------------------

type Ready = std::sync::mpsc::Sender<Job>;

struct PoolState {
    ready: VecDeque<Ready>,
    /// Workers currently booting for `generation` (not yet in `ready`).
    booting: usize,
    /// Bumped by `renew` so workers started before `/reseed` discard themselves instead of entering the new pool.
    generation: u64,
}

/// A warm pool of pre-booted single-use isolate workers. `booting` and `ready` live under the same mutex, so refills
/// never double-count or miss a worker transitioning from booting to ready, and `ready_count` (when set, `PY_READY`)
/// stays in lockstep with `ready.len()`.
struct WarmPool {
    state: Mutex<PoolState>,
    ready_count: Option<&'static AtomicUsize>,
}

impl WarmPool {
    const fn new(ready_count: Option<&'static AtomicUsize>) -> WarmPool {
        WarmPool {
            state: Mutex::new(PoolState {
                ready: VecDeque::new(),
                booting: 0,
                generation: 0,
            }),
            ready_count,
        }
    }

    fn sync_ready(&self, s: &PoolState) {
        if let Some(count) = self.ready_count {
            count.store(s.ready.len(), Ordering::Relaxed);
        }
    }

    /// Reserve up to `want - (ready + booting)` boot slots atomically under the pool mutex.
    fn reserve(&self, want: usize) -> Vec<BootTicket<'_>> {
        let mut s = self.state.lock().unwrap();
        let have = s.ready.len() + s.booting;
        let need = want.saturating_sub(have);
        s.booting += need;
        let generation = s.generation;
        (0..need)
            .map(|_| BootTicket {
                pool: self,
                generation,
                armed: true,
            })
            .collect()
    }

    /// Take one ready worker (if any) and reserve replacement boot slots to stay at `want`, in one lock.
    fn pop_and_reserve(&self, want: usize) -> (Option<Ready>, Vec<BootTicket<'_>>) {
        let mut s = self.state.lock().unwrap();
        let ready = s.ready.pop_front();
        self.sync_ready(&s);
        let have = s.ready.len() + s.booting;
        let need = want.saturating_sub(have);
        s.booting += need;
        let generation = s.generation;
        let tickets = (0..need)
            .map(|_| BootTicket {
                pool: self,
                generation,
                armed: true,
            })
            .collect();
        (ready, tickets)
    }

    /// Drop every ready worker, invalidate any worker still booting for the old generation, and reserve `want` fresh
    /// workers for the new generation.
    fn renew(&self, want: usize) -> Vec<BootTicket<'_>> {
        let (dropped, tickets) = {
            let mut s = self.state.lock().unwrap();
            s.generation += 1;
            let dropped = std::mem::take(&mut s.ready);
            s.booting = want;
            self.sync_ready(&s);
            let generation = s.generation;
            let tickets = (0..want)
                .map(|_| BootTicket {
                    pool: self,
                    generation,
                    armed: true,
                })
                .collect();
            (dropped, tickets)
        };
        drop(dropped);
        tickets
    }
}

/// Counts one booting warm-pool worker until it publishes into `ready` or exits/panics.
struct BootTicket<'a> {
    pool: &'a WarmPool,
    generation: u64,
    armed: bool,
}

impl BootTicket<'_> {
    /// Atomically move this worker from `booting` into `ready` under the pool mutex. Returns false if the pool was
    /// renewed while this worker was booting (its isolate predates `/reseed` and must be discarded).
    fn publish(mut self, tx: Ready) -> bool {
        let mut s = self.pool.state.lock().unwrap();
        self.armed = false;
        if s.generation != self.generation {
            return false;
        }
        s.booting = s.booting.saturating_sub(1);
        s.ready.push_back(tx);
        self.pool.sync_ready(&s);
        true
    }
}

impl Drop for BootTicket<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut s = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.generation == self.generation {
            s.booting = s.booting.saturating_sub(1);
        }
    }
}

// node pool -------------------------------------------------------------------------------------------------------

static NODE_POOL: WarmPool = WarmPool::new(None);

fn spawn_node_warm(tickets: Vec<BootTicket<'static>>) {
    for ticket in tickets {
        std::thread::Builder::new()
            .name("kt-node".into())
            .stack_size(8 * MIB)
            .spawn(move || node_thread(None, Some(ticket)))
            .expect("node thread");
    }
}

pub fn node_refill() {
    spawn_node_warm(NODE_POOL.reserve(engine().cfg.node_pool));
}

/// Drops every ready node and python isolate and starts fresh ones (/reseed, after a VM restore): those in the pools
/// were made before the template snapshot, so every VM restored from it would give the same Math.random sequence in its
/// first runs. Dropping a pool entry's sender ends its waiting thread; any worker still booting from before the renew
/// sees its generation changed and exits instead of entering the pool.
pub fn renew_ready_pools() {
    let cfg = &engine().cfg;
    spawn_node_warm(NODE_POOL.renew(cfg.node_pool));
    spawn_python_warm(PY_POOL.renew(cfg.python_pool));
}

fn node_dispatch(job: Job) {
    if job.budget_mem == DEFAULT_MEMORY_MIB {
        let (ready, tickets) = NODE_POOL.pop_and_reserve(engine().cfg.node_pool);
        spawn_node_warm(tickets);
        if let Some(tx) = ready {
            if let Err(e) = tx.send(job) {
                return node_dispatch(e.0);
            }
            return;
        }
    }
    std::thread::Builder::new()
        .name("kt-node".into())
        .stack_size(8 * MIB)
        .spawn(move || node_thread(Some(job), None))
        .expect("node thread");
}

fn node_thread(job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    run_thread(Kind::Node, job, ticket);
}

// python pool -----------------------------------------------------------------------------------------------------

static PY_POOL: WarmPool = WarmPool::new(Some(&PY_READY));
pub static PY_READY: AtomicUsize = AtomicUsize::new(0);

fn spawn_python_warm(tickets: Vec<BootTicket<'static>>) {
    for ticket in tickets {
        std::thread::Builder::new()
            .name("kt-python".into())
            .stack_size(8 * MIB)
            .spawn(move || python_thread(None, Some(ticket)))
            .expect("python thread");
    }
}

pub fn python_refill() {
    spawn_python_warm(PY_POOL.reserve(engine().cfg.python_pool));
}

fn python_dispatch(job: Job) {
    if job.budget_mem == DEFAULT_MEMORY_MIB {
        let (ready, tickets) = PY_POOL.pop_and_reserve(engine().cfg.python_pool);
        spawn_python_warm(tickets);
        if let Some(tx) = ready {
            if let Err(e) = tx.send(job) {
                return python_dispatch(e.0);
            }
            return;
        }
    }
    std::thread::Builder::new()
        .name("kt-python".into())
        .stack_size(8 * MIB)
        .spawn(move || python_thread(Some(job), None))
        .expect("python thread");
}

fn python_thread(job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    run_thread(Kind::Python, job, ticket);
}

/// Shared body for a node/python worker thread: make an isolate, prepare it (python boots Pyodide), then run one job
/// (from the pool or the one passed), and reply. The isolate is dropped at the end: one run per isolate.
fn run_thread(kind: Kind, mut job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("run tokio");
    let _entered = rt.enter();
    let mem = job
        .as_ref()
        .map(|j| j.budget_mem)
        .unwrap_or(DEFAULT_MEMORY_MIB);
    let mut live = new_live(kind, mem);
    let prepared = if kind == Kind::Python {
        python_boot(&mut live, &rt)
    } else {
        Ok(())
    };
    if let Some(ticket) = ticket {
        if let Err(e) = prepared {
            drop(ticket);
            tracing::warn!("{} pool worker failed to start: {e:#}", kind.init_arg());
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        if !ticket.publish(tx) {
            return;
        }
        job = match rx.recv() {
            Ok(j) => Some(j),
            Err(_) => return,
        };
    }
    let job = job.unwrap();
    if let Err(e) = prepared {
        let _ = job.reply.send(pack_error(
            1,
            &format!("{}: failed to start: {e:#}\n", kind.init_arg()),
        ));
        return;
    }
    run_one(&mut live, kind, job, &rt);
}

fn python_boot(live: &mut Live, rt: &tokio::runtime::Runtime) -> Result<()> {
    let args = json!({ "pyodide": engine().cfg.pyodide.display().to_string() }).to_string();
    let command = Command::new(Duration::from_secs(60), Duration::from_secs(90));
    bind(
        &mut live.rt,
        Ctx::new(
            Kind::Python,
            Arc::from("boot"),
            command.clone(),
            live.budget.clone(),
            Default::default(),
        ),
    );
    let guard = watch(
        live.handle.clone(),
        command,
        live.budget.clone(),
        Scope::Command,
    );
    let r = rt.block_on(async {
        load_pyodide_modules(&mut live.rt).await?;
        call(&mut live.rt, "boot", &[&args]).await.map(|_| ())
    });
    drop(guard);
    r.map_err(|e| anyhow!("python boot: {e}"))
}

/// Load Pyodide's two ES modules (static imports, host-driven) and leave their exports on globalThis for boot().
async fn load_pyodide_modules(rt: &mut JsRuntime) -> Result<()> {
    let base = engine().cfg.pyodide.display().to_string();
    let source = format!(
        "import {{ loadPyodide }} from \"file://{base}/pyodide.mjs\";\nimport createPyodideModule from \"file://{base}/pyodide.asm.mjs\";\nglobalThis.__pyodideLoad = loadPyodide;\nglobalThis.__pyodideModule = createPyodideModule;\n"
    );
    let spec = ModuleSpecifier::parse("file:///kantel/pyodide-boot.mjs")?;
    let id = rt
        .load_main_es_module_from_code(&spec, source)
        .await
        .map_err(|e| anyhow!("{e}"))?;
    let eval = rt.mod_evaluate(id);
    rt.run_event_loop(PollEventLoopOptions::default())
        .await
        .map_err(|e| anyhow!("{e}"))?;
    eval.await.map_err(|e| anyhow!("{e}"))
}

fn run_one(live: &mut Live, kind: Kind, job: Job, rt: &tokio::runtime::Runtime) {
    live.budget.reset_exceeded();
    let Job {
        sandbox_id,
        command,
        run,
        meta,
        control,
        reply,
        permit,
        ..
    } = job;
    let what = kind.init_arg();
    let mem = live.budget.limit() / MIB;
    if kind == Kind::Node {
        // Make the run's files reachable to the module loader on this thread (overlay and builtins are shared, so
        // the loader sees what the run writes and which built-ins exist).
        set_node_env(
            run.overlay.clone(),
            run.builtins.clone(),
            run.index.clone(),
            run.payload.clone(),
            run.workspace.clone(),
        );
    }
    {
        let ctx = Ctx::new(
            kind,
            sandbox_id,
            command.clone(),
            live.budget.clone(),
            Default::default(),
        );
        let st = live.rt.op_state();
        let mut st = st.borrow_mut();
        st.put(ctx);
        st.put(run);
        st.put(RunResult(None));
    }
    let guard = watch(
        live.handle.clone(),
        command.clone(),
        live.budget.clone(),
        Scope::Child,
    );
    control.register(guard.watched().clone());
    let result = rt.block_on(async {
        let fut = async {
            match kind {
                Kind::Node => run_node(&mut live.rt, &meta).await,
                _ => run_python(&mut live.rt, &meta).await,
            }
        };
        tokio::select! {
            biased;
            _ = guard.watched().tripped() => None,
            r = fut => Some(r),
        }
    });
    let term = guard.watched().term();
    drop(guard);
    drop(permit);
    // Clear any terminate flag before this isolate is dropped (V8 aborts if a realm is torn down mid-termination).
    live.rt.v8_isolate().cancel_terminate_execution();
    if kind == Kind::Node {
        clear_node_env();
    }
    let out = match (result, term) {
        (_, Some(t)) if t != Term::Exit => {
            engine().stats.count_term(t);
            pack_terminated(t, &t.message(what, mem, command.cpu_limit, command.wall))
        }
        (Some(Ok(())), _) => take_result(&mut live.rt)
            .unwrap_or_else(|| pack_error(1, &format!("{what}: no result\n"))),
        (Some(Err(e)), _) => {
            take_result(&mut live.rt).unwrap_or_else(|| pack_error(1, &format!("{what}: {e}\n")))
        }
        (None, _) => pack_error(1, &format!("{what}: stopped\n")),
    };
    let _ = reply.send(out);
    // The isolate is dropped by the caller when this function returns; its in-flight call (if any) was abandoned
    // unpolled above, so the drop is safe.
}

async fn run_node(rt: &mut JsRuntime, meta: &str) -> Result<()> {
    // start() returns {} or {esm, print?} — load the ES module it names, then finish().
    let start = call(rt, "start", &[meta]).await?;
    let parsed: Value = serde_json::from_str(&start).unwrap_or(json!({}));
    let mut err: Option<String> = None;
    if let Some(spec) = parsed["esm"].as_str()
        && let Err(e) = load_main_module(rt, spec).await
    {
        err = Some(e);
    }
    if err.is_none()
        && let Err(e) = rt.run_event_loop(PollEventLoopOptions::default()).await
    {
        err = Some(e.to_string());
    }
    let err_json = serde_json::to_string(&err).unwrap_or("null".into());
    rt.execute_script(
        "kt:finish",
        format!("globalThis.__kantelEntry.finish({err_json})"),
    )
    .map_err(|e| anyhow!("{e}"))?;
    Ok(())
}

async fn load_main_module(rt: &mut JsRuntime, spec: &str) -> std::result::Result<(), String> {
    let specifier = ModuleSpecifier::parse(spec).map_err(|e| e.to_string())?;
    let id = rt
        .load_main_es_module(&specifier)
        .await
        .map_err(|e| e.to_string())?;
    let receiver = rt.mod_evaluate(id);
    rt.run_event_loop(PollEventLoopOptions::default())
        .await
        .map_err(|e| e.to_string())?;
    receiver.await.map_err(|e| e.to_string())
}

async fn run_python(rt: &mut JsRuntime, meta: &str) -> Result<()> {
    call(rt, "run", &[meta]).await.map(|_| ())
}

fn take_result(rt: &mut JsRuntime) -> Option<Vec<u8>> {
    rt.op_state()
        .borrow_mut()
        .try_take::<RunResult>()
        .and_then(|r| r.0)
}

// ---------------------------------------------------------------------------------------------------------------
// Module loaders

/// python: resolves and loads only Pyodide's own ES modules, from `--assets` (op_read_asset enforces the directory).
struct AssetModuleLoader;
impl ModuleLoader for AssetModuleLoader {
    fn resolve(
        &self,
        specifier: &str,
        referrer: &str,
        _kind: ResolutionKind,
    ) -> ModuleResolveResponse {
        deno_core::resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
    }
    fn load(
        &self,
        specifier: &ModuleSpecifier,
        _referrer: Option<&deno_core::ModuleLoadReferrer>,
        _options: deno_core::ModuleLoadOptions,
    ) -> ModuleLoadResponse {
        let specifier = specifier.clone();
        let path = match specifier.to_file_path() {
            Ok(p) => p,
            Err(_) => {
                return ModuleLoadResponse::Sync(Err(JsErrorBox::generic(
                    "python modules load only from file://",
                )));
            }
        };
        let base = &engine().cfg.pyodide;
        let code = match std::fs::canonicalize(&path) {
            Ok(canon) if canon.starts_with(base) => std::fs::read_to_string(&canon),
            _ => {
                return ModuleLoadResponse::Sync(Err(JsErrorBox::generic(
                    "python module outside the assets directory",
                )));
            }
        };
        match code {
            Ok(code) => ModuleLoadResponse::Sync(Ok(ModuleSource::new(
                ModuleType::JavaScript,
                ModuleSourceCode::String(code.into()),
                &specifier,
                None,
            ))),
            Err(e) => ModuleLoadResponse::Sync(Err(JsErrorBox::generic(e.to_string()))),
        }
    }
}

const BUILTIN_SCHEME: &str = "ktbuiltin:";

/// node: resolves the run's own files (file://) and node built-ins. Built-ins and CommonJS files imported from ESM
/// become synthetic ES modules; the files come from the run (overlay first, then the manifest) through the op state
/// — so this loader reaches them through a thread-local the run sets.
struct NodeModuleLoader;
thread_local! {
    static NODE_ENV: RefCell<Option<NodeEnv>> = const { RefCell::new(None) };
}
struct NodeEnv {
    overlay: Overlay,
    builtins: Arc<Mutex<HashMap<String, Vec<String>>>>,
    /// The run's manifest files, by manifest-relative path, read lazily (ESM imports only the files it names).
    index: HashMap<String, FileRef>,
    payload: Arc<Vec<u8>>,
    workspace: Option<Arc<dyn Workspace>>,
}

impl NodeModuleLoader {
    fn new() -> NodeModuleLoader {
        NodeModuleLoader
    }
}

/// Make the run's files reachable to the loader on this thread (called before the module graph loads).
fn set_node_env(
    overlay: Overlay,
    builtins: Arc<Mutex<HashMap<String, Vec<String>>>>,
    index: HashMap<String, FileRef>,
    payload: Arc<Vec<u8>>,
    workspace: Option<Arc<dyn Workspace>>,
) {
    NODE_ENV.with(|e| {
        *e.borrow_mut() = Some(NodeEnv {
            overlay,
            builtins,
            index,
            payload,
            workspace,
        })
    });
}

fn clear_node_env() {
    NODE_ENV.with(|e| *e.borrow_mut() = None);
}

impl ModuleLoader for NodeModuleLoader {
    fn resolve(
        &self,
        specifier: &str,
        referrer: &str,
        _kind: ResolutionKind,
    ) -> ModuleResolveResponse {
        let bare = specifier.strip_prefix("node:").unwrap_or(specifier);
        let is_builtin = NODE_ENV.with(|e| {
            e.borrow()
                .as_ref()
                .is_some_and(|env| env.builtins.lock().unwrap().contains_key(bare))
        });
        if specifier.starts_with("node:") || is_builtin {
            return ModuleSpecifier::parse(&format!("{BUILTIN_SCHEME}{bare}"))
                .map_err(|e| JsErrorBox::generic(e.to_string()));
        }
        deno_core::resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
    }
    fn load(
        &self,
        specifier: &ModuleSpecifier,
        _referrer: Option<&deno_core::ModuleLoadReferrer>,
        _options: deno_core::ModuleLoadOptions,
    ) -> ModuleLoadResponse {
        ModuleLoadResponse::Sync(node_load(specifier))
    }
}

fn node_load(specifier: &ModuleSpecifier) -> std::result::Result<ModuleSource, JsErrorBox> {
    let spec = specifier.as_str();
    if let Some(name) = spec.strip_prefix(BUILTIN_SCHEME) {
        let exports = NODE_ENV.with(|e| {
            e.borrow()
                .as_ref()
                .and_then(|env| env.builtins.lock().unwrap().get(name).cloned())
                .unwrap_or_default()
        });
        let named: String = exports
            .iter()
            .map(|n| format!("export const {n} = __m.{n};\n"))
            .collect();
        let code = format!(
            "const __m = globalThis[Symbol.for('kantel.node.builtin')]({});\nexport default __m;\n{named}",
            lit(name)
        );
        return Ok(ModuleSource::new(
            ModuleType::JavaScript,
            ModuleSourceCode::String(code.into()),
            specifier,
            None,
        ));
    }
    let path = specifier
        .to_file_path()
        .map_err(|_| JsErrorBox::generic(format!("cannot load {spec}")))?;
    let path_str = path.to_string_lossy().to_string();
    if path_str.ends_with(".wasm") {
        return Err(JsErrorBox::generic(
            "importing .wasm modules isn't available in an isolate's node",
        ));
    }
    let bytes = NODE_ENV.with(|e| -> Option<Vec<u8>> {
        let env = e.borrow();
        let env = env.as_ref()?;
        if let Some(entry) = env.overlay.lock().unwrap().get(&path_str) {
            return entry.as_ref().map(|held| held.bytes().to_vec());
        }
        // Manifest files live under /workspace; the loader's absolute path maps to a manifest-relative key.
        let rel = path_str.strip_prefix("/workspace/")?;
        resolve_file(&env.index, &env.payload, env.workspace.as_ref(), rel).ok()
    });
    let Some(bytes) = bytes else {
        return Err(JsErrorBox::generic(format!(
            "Cannot find module '{path_str}'"
        )));
    };
    let text = String::from_utf8_lossy(&bytes).to_string();
    if path_str.ends_with(".json") {
        // The JSON text as it is: deno_core parses a JSON module itself and makes the parsed value its default export
        // (and refuses malformed or empty JSON, as Node does).
        return Ok(ModuleSource::new(
            ModuleType::Json,
            ModuleSourceCode::String(text.into()),
            specifier,
            None,
        ));
    }
    let is_ts =
        path_str.ends_with(".ts") || path_str.ends_with(".mts") || path_str.ends_with(".cts");
    let source = if is_ts {
        crate::transpile::strip_types(&path_str, text)
            .map_err(|e| JsErrorBox::generic(e.to_string()))?
    } else {
        text
    };
    // A CommonJS file imported from ESM: hand its module.exports back as the default export (named imports from a
    // CommonJS module aren't resolved — a known gap, see README).
    let cjs = path_str.ends_with(".cjs")
        || path_str.ends_with(".cts")
        || (!path_str.ends_with(".mjs") && !path_str.ends_with(".mts") && !looks_like_esm(&source));
    if cjs {
        let code = format!(
            "const __m = globalThis[Symbol.for('kantel.node.require')]({});\nexport default (__m && __m.default !== undefined && __m.__esModule) ? __m.default : __m;",
            lit(&path_str)
        );
        return Ok(ModuleSource::new(
            ModuleType::JavaScript,
            ModuleSourceCode::String(code.into()),
            specifier,
            None,
        ));
    }
    Ok(ModuleSource::new(
        ModuleType::JavaScript,
        ModuleSourceCode::String(source.into()),
        specifier,
        None,
    ))
}

fn looks_like_esm(source: &str) -> bool {
    // A cheap check for top-level ESM syntax; good enough to tell a .js module from a CommonJS one.
    for line in source.lines() {
        let line = line.trim_start();
        if line.starts_with("import ")
            || line.starts_with("import(")
            || line.starts_with("import{")
            || line.starts_with("export ")
            || line.starts_with("export{")
            || line.starts_with("export*")
            || line.starts_with("export default")
        {
            return true;
        }
    }
    source.contains("import.meta")
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot

/// The runtime's ops, then the embedder's: the same list for the snapshot and every isolate made from it.
fn extensions(embedding: &Embedding) -> Vec<deno_core::Extension> {
    let mut all = vec![kt::init()];
    all.extend((embedding.extensions)());
    all
}

/// The global that holds the embedder kinds' runtimes in the snapshot, until each isolate takes it off before `init`.
const KINDS_HOLDER: &str = "__kantelKinds";

fn has_kind_runtimes(embedding: &Embedding) -> bool {
    embedding.kinds.iter().any(|k| !k.runtime.is_empty())
}

/// The startup snapshot: the guest bundle evaluated, then each embedder kind's runtime, as the body of a function whose
/// result is kept for that kind's isolates (see [`try_new_live`]).
///
/// One snapshot for every kind, not one per kind: the isolates of a process share V8's read-only heap, which comes
/// from the snapshot the first live isolate started from, so an isolate can't start from another snapshot while one
/// of those is alive (V8 fails a check and ends the process). Nor one context per kind in a shared snapshot: deno_core
/// starts an isolate only from a snapshot's first context.
fn build_snapshot(embedding: &Embedding) -> Result<&'static [u8]> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let _entered = rt.enter();
    let mut snap_rt = JsRuntimeForSnapshot::new(RuntimeOptions {
        extensions: extensions(embedding),
        ..Default::default()
    });
    snap_rt
        .execute_script("kt:guest", embedding.guest)
        .map_err(|e| anyhow!("guest bundle failed to load: {e}"))?;
    if has_kind_runtimes(embedding) {
        snap_rt
            .execute_script(
                "kt:kinds",
                format!(
                    "Object.defineProperty(globalThis, {}, {{ value: Object.create(null), configurable: true }});",
                    lit(KINDS_HOLDER)
                ),
            )
            .map_err(|e| anyhow!("{e}"))?;
    }
    for kind in embedding.kinds.iter().filter(|k| !k.runtime.is_empty()) {
        // A function body, so its declarations are its own. What it returns goes only to its kind's init; anything it
        // left on the global would be every kind's, so that is refused.
        let script = format!(
            "{{ const before = new Set(Reflect.ownKeys(globalThis));\n\
             globalThis.{KINDS_HOLDER}[{name}] = (function () {{\n{runtime}\n}})();\n\
             const left = Reflect.ownKeys(globalThis).filter((key) => !before.has(key));\n\
             if (left.length) throw new Error(`it left globals behind: ${{left.map(String).join(\", \")}}`); }}",
            name = lit(kind.name),
            runtime = kind.runtime,
        );
        snap_rt
            .execute_script("kt:kind", script)
            .map_err(|e| anyhow!("the {:?} kind's runtime failed to load: {e}", kind.name))?;
    }
    if has_kind_runtimes(embedding) {
        // Every isolate takes the holder off before init, so it must still be the configurable property made above.
        snap_rt
            .execute_script(
                "kt:kinds-check",
                format!(
                    "if (Object.getOwnPropertyDescriptor(globalThis, {0})?.configurable !== true) \
                     throw new Error(\"a kind's runtime changed \" + {0});",
                    lit(KINDS_HOLDER)
                ),
            )
            .map_err(|e| anyhow!("the embedder kinds' runtimes failed to load: {e}"))?;
    }
    Ok(Box::leak(snap_rt.snapshot()))
}

// Keep the module private helpers used by other modules.
pub use self::snapshot_sink_helpers::*;
mod snapshot_sink_helpers {
    use super::*;

    /// Build and run the Pyodide snapshot: one isolate that boots Pyodide with _makeSnapshot and writes the bytes.
    pub fn make_python_snapshot(out: &std::path::Path) -> Result<()> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let _entered = rt.enter();
        let mut live = new_live(Kind::Python, 1024);
        let sink = Rc::new(RefCell::new(None));
        {
            let st = live.rt.op_state();
            let mut st = st.borrow_mut();
            st.put(Ctx::new(
                Kind::Python,
                Arc::from("snapshot"),
                Command::new(Duration::from_secs(120), Duration::from_secs(180)),
                live.budget.clone(),
                Default::default(),
            ));
            st.put(SnapshotSink(sink.clone()));
        }
        let args =
            json!({ "pyodide": engine().cfg.pyodide.display().to_string(), "makeSnapshot": true })
                .to_string();
        rt.block_on(async {
            load_pyodide_modules(&mut live.rt).await?;
            call(&mut live.rt, "boot", &[&args]).await
        })
        .map_err(|e| anyhow!("boot for snapshot: {e}"))?;
        let bytes = sink
            .borrow_mut()
            .take()
            .ok_or_else(|| anyhow!("snapshot was not produced"))?;
        std::fs::write(out, &bytes)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::CatchUp;

    fn committed() -> Result<CommitReply, String> {
        Ok(CommitReply::Committed {
            catch_up: CatchUp::default(),
        })
    }

    #[test]
    fn a_commit_slot_keeps_every_committed_removal_and_runs_one_commit_at_a_time() {
        let slot = CommitSlot::default();
        assert!(slot.wait(Duration::ZERO).is_none(), "no commit started");
        assert!(slot.start(vec!["a".into()]));
        assert!(
            !slot.start(vec!["x".into()]),
            "a second commit while one runs"
        );
        slot.finish(committed());
        assert!(slot.start(vec!["b".into()]));
        slot.finish(Err("refused".into()));
        assert!(slot.start(vec!["c".into()]));
        assert!(
            matches!(slot.wait(Duration::ZERO), Some(Err(e)) if e.contains("still running")),
            "a running commit"
        );
        slot.finish(committed());
        assert_eq!(slot.committed_removes(), vec!["a", "c"]);
    }

    #[test]
    fn starting_manifest_rebuilds_only_from_the_request_body() {
        let body = json!({
            "command": "echo hi",
            "manifest": { "a.txt": { "kind": "file", "sha": "x", "size": 1, "mode": 420 } },
        })
        .to_string();
        assert_eq!(
            starting_manifest(&body),
            json!({ "a.txt": { "kind": "file", "sha": "x", "size": 1, "mode": 420 } })
        );
        assert_eq!(starting_manifest(r#"{"command":"hi"}"#), json!({}));
    }

    #[test]
    fn warm_pool_never_over_spawns_and_keeps_ready_count_in_lockstep() {
        static READY: AtomicUsize = AtomicUsize::new(0);
        static POOL: WarmPool = WarmPool::new(Some(&READY));
        const WANT: usize = 3;

        // Many threads racing to refill at once reserve exactly WANT slots in total.
        let total_reserved = AtomicUsize::new(0);
        let tickets = Mutex::new(Vec::new());
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    barrier.wait();
                    let got = POOL.reserve(WANT);
                    total_reserved.fetch_add(got.len(), Ordering::SeqCst);
                    tickets.lock().unwrap().extend(got);
                });
            }
        });
        assert_eq!(total_reserved.load(Ordering::SeqCst), WANT);
        assert_eq!(READY.load(Ordering::Relaxed), 0);

        // Publishing workers while concurrent refills run never creates a dip where ready + booting < WANT.
        let mut rxs = Vec::new();
        for ticket in tickets.into_inner().unwrap() {
            let (tx, rx) = std::sync::mpsc::channel();
            assert!(ticket.publish(tx));
            rxs.push(rx);
            assert!(POOL.reserve(WANT).is_empty());
        }
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Failed boot (dropped ticket) releases its booting slot so the next refill replaces it.
        let (popped, repl) = POOL.pop_and_reserve(WANT);
        assert!(popped.is_some());
        assert_eq!(repl.len(), 1);
        assert_eq!(READY.load(Ordering::Relaxed), WANT - 1);
        drop(repl);
        let retry = POOL.reserve(WANT);
        assert_eq!(retry.len(), 1);
        let (tx, rx) = std::sync::mpsc::channel();
        assert!(retry.into_iter().next().unwrap().publish(tx));
        rxs.push(rx);
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Renew bumps generation, drops ready workers, zeroes READY, and discards stale booting workers.
        let (popped2, stale) = POOL.pop_and_reserve(WANT);
        assert!(popped2.is_some());
        assert_eq!(stale.len(), 1);
        let fresh = POOL.renew(WANT);
        assert_eq!(fresh.len(), WANT);
        assert_eq!(READY.load(Ordering::Relaxed), 0);

        // The worker that started before renew cannot enter the renewed pool or decrement its booting count.
        let (stale_tx, _stale_rx) = std::sync::mpsc::channel();
        assert!(!stale.into_iter().next().unwrap().publish(stale_tx));
        assert_eq!(READY.load(Ordering::Relaxed), 0);
        assert!(POOL.reserve(WANT).is_empty());

        // Fresh workers publish cleanly and bring READY back to WANT.
        let mut fresh_rxs = Vec::new();
        for ticket in fresh {
            let (tx, rx) = std::sync::mpsc::channel();
            assert!(ticket.publish(tx));
            fresh_rxs.push(rx);
        }
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Clean up static pool for repeatability.
        let _ = POOL.renew(0);
        assert_eq!(READY.load(Ordering::Relaxed), 0);
        drop(rxs);
        drop(fresh_rxs);
    }
}
