use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow};
use deno_core::{JsRuntime, ModuleSpecifier, PollEventLoopOptions};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use super::loaders::{clear_node_env, set_node_env};
use super::pool::{BootTicket, node_dispatch, python_dispatch};
use super::{
    ChildControl, Ctx, FileRef, Kind, Live, RunResult, RunState, bind, call, engine, new_live,
};
use crate::config::DEFAULT_MEMORY_MIB;
use crate::limits::{Command, MIB, Scope, Term, watch};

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

pub(super) fn pack_error(code: i64, stderr: &str) -> Vec<u8> {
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

/// Shared body for a node/python worker thread: make an isolate, prepare it (python boots Pyodide), then run one job
/// (from the pool or the one passed), and reply. The isolate is dropped at the end: one run per isolate.
pub(super) fn run_thread(kind: Kind, mut job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            if let Some(job) = job {
                let _ = job.reply.send(pack_error(
                    1,
                    &format!("{}: failed to start runtime: {e}\n", kind.init_arg()),
                ));
            } else {
                drop(ticket);
                tracing::warn!(
                    "{} pool worker failed to start runtime: {e}",
                    kind.init_arg()
                );
            }
            return;
        }
    };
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
pub(super) async fn load_pyodide_modules(rt: &mut JsRuntime) -> Result<()> {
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
