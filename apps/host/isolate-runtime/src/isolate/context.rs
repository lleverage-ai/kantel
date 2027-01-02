use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

use super::{Kind, engine};
use crate::limits::{Budget, Command, Term};
use crate::workspace::{CommitReply, Workspace};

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

    pub(super) fn new(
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
pub(super) fn pending_commit(sandbox_id: &str) -> std::result::Result<(), String> {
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
/// stopped before it started committing changed nothing: its own manifest (or `None` when the caller opted into
/// omitting unchanged manifests, skipping the starting-manifest rebuild). One stopped while committing (or after)
/// may have changed the workspace: the manifest with the workspace's changes since the command's base applied, as
/// the guest does with a catch-up.
pub(super) fn stopped_files(
    sandbox_id: &str,
    starting: impl FnOnce() -> Value,
    omit_unchanged: bool,
    base: &str,
    workspace: &Arc<dyn Workspace>,
    slot: &Arc<CommitSlot>,
) -> (Option<Value>, Value, Option<Value>) {
    let Some(outcome) = slot.wait(engine().cfg.commit_grace) else {
        let manifest = if omit_unchanged {
            None
        } else {
            Some(starting())
        };
        return (manifest, json!([]), None);
    };
    let manifest = starting();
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
            (Some(files), json!(changed), commit)
        }
        // The workspace can't say what it holds: the command's changes may or may not be in it.
        Some(Err(e)) => (
            Some(manifest),
            json!([]),
            Some(json!({ "status": "unknown", "error": format!("{e:#}") })),
        ),
        None => (
            Some(manifest),
            json!([]),
            Some(
                json!({ "status": "unknown", "error": "the workspace didn't answer after the command was stopped" }),
            ),
        ),
    }
}

/// A stopped command's reply.
pub(super) fn stopped_reply(
    t: Term,
    mem: usize,
    command: &Command,
    files: (Option<Value>, Value, Option<Value>),
) -> Value {
    let (manifest, changed, commit) = files;
    let mut reply = json!({
        "exitCode": t.exit_code(), "stdout": "",
        "stderr": t.message("kantel", mem, command.cpu_limit, command.wall),
        "changed": changed, "terminated": t.name(),
        "timings": {},
    });
    if let Some(manifest) = manifest {
        reply["manifest"] = manifest;
    }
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
    pub(super) fn register(&self, w: Arc<crate::limits::Watched>) {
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
pub(super) fn resolve_file(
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
}
