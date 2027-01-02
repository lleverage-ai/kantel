//! Isolates and their lifecycle: one V8 isolate per shell sandbox (on its own thread, kept while the sandbox is
//! used), and a fresh isolate per `node`/`python` run (one run, then discarded), each from the one startup snapshot
//! the process builds. Limits (memory, CPU, wall) come from `limits`; the ops are in `ops`.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Result, anyhow, bail};
use deno_core::{JsRuntime, ModuleLoader, PollEventLoopOptions, RuntimeOptions, v8};

use crate::bridges::Store;
use crate::config::Config;
use crate::embed::Embedding;
use crate::limits::{Budget, GcWatch, MIB, Term, gc_watch, near_heap_limit};
use crate::workspace::{FilesystemProvider, ManifestProvider};

mod context;
mod loaders;
mod pool;
mod runs;
mod shell;
mod snapshot;

pub use context::{ChildControl, CommitSlot, Ctx, FileRef, Overlay, RunResult, RunState};
pub use pool::{PY_READY, node_refill, python_refill, renew_ready_pools};
pub use runs::{Job, run_child};
pub use shell::{ShellCmd, ShellHandle, ShellReply, spawn_shell, try_spawn_shell};
pub use snapshot::make_python_snapshot;

use loaders::{AssetModuleLoader, NodeModuleLoader};
use snapshot::{KINDS_HOLDER, build_snapshot, extensions, has_kind_runtimes};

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
    pub(super) fn init_arg(self) -> &'static str {
        self.name()
    }
}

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

pub(super) fn try_engine() -> Option<&'static Engine> {
    ENGINE.get()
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
/// the event loop, so this pumps it to settle any promise the call returns. Arguments are passed as V8 strings
/// directly so large JSON payloads (manifests) aren't escaped, concatenated into JS source and parsed by V8.
pub(super) async fn call(rt: &mut JsRuntime, method: &str, args: &[&str]) -> Result<String> {
    let value = {
        deno_core::scope!(scope, &mut *rt);
        v8::tc_scope!(let tc, scope);
        let global = tc.get_current_context().global(tc);
        let entry_key = v8::String::new(tc, "__kantelEntry")
            .ok_or_else(|| anyhow!("failed to allocate __kantelEntry key"))?;
        let entry = global
            .get(tc, entry_key.into())
            .and_then(|v| v8::Local::<v8::Object>::try_from(v).ok())
            .ok_or_else(|| anyhow!("missing __kantelEntry"))?;
        let fn_key =
            v8::String::new(tc, method).ok_or_else(|| anyhow!("failed to allocate method key"))?;
        let func = entry
            .get(tc, fn_key.into())
            .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
            .ok_or_else(|| anyhow!("missing __kantelEntry.{method}"))?;
        let mut v8_args: Vec<v8::Local<v8::Value>> = Vec::with_capacity(args.len());
        for a in args {
            let s = v8::String::new(tc, a).ok_or_else(|| anyhow!("argument too large for V8"))?;
            v8_args.push(s.into());
        }
        match func.call(tc, entry.into(), &v8_args) {
            Some(v) => v8::Global::new(tc, v),
            None => {
                let msg = tc
                    .exception()
                    .and_then(|e| e.to_string(tc))
                    .map(|s| s.to_rust_string_lossy(tc))
                    .unwrap_or_else(|| "execution terminated".into());
                bail!("{msg}");
            }
        }
    };
    let resolved = rt.resolve(value);
    let value = rt
        .with_event_loop_promise(resolved, PollEventLoopOptions::default())
        .await
        .map_err(|e| anyhow!("{e}"))?;
    deno_core::scope!(scope, &mut *rt);
    let local = v8::Local::new(scope, value);
    Ok(local.to_rust_string_lossy(scope))
}

pub(super) fn lit(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

pub(super) fn bind(rt: &mut JsRuntime, ctx: Ctx) {
    rt.op_state().borrow_mut().put(ctx);
}

pub(super) fn unbind(rt: &mut JsRuntime) {
    rt.op_state().borrow_mut().try_take::<Ctx>();
}
