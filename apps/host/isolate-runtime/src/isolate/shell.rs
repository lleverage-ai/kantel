use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::context::{pending_commit, stopped_files, stopped_reply};
use super::{Ctx, Kind, bind, call, engine, new_live, unbind};
use crate::limits::{Command, MIB, Scope, Term, near_heap_limit, watch};
use crate::workspace::Workspace;

/// How long a terminated shell command may take to unwind before it is abandoned (see spawn_shell).
const STUCK_GRACE: Duration = Duration::from_secs(1);

// ---------------------------------------------------------------------------------------------------------------
// Shell isolates: one thread each, kept while the sandbox is used

/// What the shell thread answers an `Exec` with: the guest's raw JSON string on the normal path (so `/exec` can
/// forward it without parsing and re-serialising a large manifest), or a structured [`Value`] for rare runtime-built
/// replies (terminations, pending commits, errors).
pub enum ShellReply {
    Raw(String),
    Value(Value),
}

pub enum ShellCmd {
    Load {
        mem_mib: usize,
        reply: oneshot::Sender<()>,
    },
    Exec {
        sandbox_id: Arc<str>,
        body: String,
        base: String,
        omit_unchanged: bool,
        workspace: Arc<dyn Workspace>,
        command: Arc<Command>,
        reply: oneshot::Sender<ShellReply>,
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
    /// True once V8 creation and any start-up warmup have finished on the isolate thread.
    pub(crate) ready: Arc<AtomicBool>,
}

impl ShellHandle {
    /// True once this isolate has finished V8 initialisation and warmup.
    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }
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
        let base = request["base"].as_str().unwrap_or_default().to_string();
        let omit_unchanged = request["omitUnchangedManifest"].as_bool().unwrap_or(false);
        match self
            .exec_raw(
                request.to_string(),
                base,
                omit_unchanged,
                workspace,
                command,
            )
            .await?
        {
            ShellReply::Raw(s) => Ok(serde_json::from_str(&s)
                .unwrap_or_else(|e| json!({ "error": format!("bad guest reply: {e}") }))),
            ShellReply::Value(v) => Ok(v),
        }
    }

    /// Run one command from an already-serialised guest request JSON string, returning the guest's raw JSON reply
    /// without parsing its manifest into a [`Value`] tree.
    pub(crate) async fn exec_raw(
        &self,
        body: String,
        base: String,
        omit_unchanged: bool,
        workspace: Arc<dyn Workspace>,
        command: Arc<Command>,
    ) -> Result<ShellReply> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(ShellCmd::Exec {
                sandbox_id: self.sandbox_id.clone(),
                body,
                base,
                omit_unchanged,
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
    try_spawn_shell(sandbox_id, mem_mib, warmup).expect("spawn shell thread")
}

/// Start a sandbox's shell isolate on its own thread, returning the OS error if the thread cannot be created.
pub fn try_spawn_shell(
    sandbox_id: Arc<str>,
    mem_mib: usize,
    warmup: bool,
) -> std::io::Result<ShellHandle> {
    let (tx, mut rx) = mpsc::unbounded_channel::<ShellCmd>();
    let id = sandbox_id.clone();
    let ready = Arc::new(AtomicBool::new(false));
    let ready_flag = ready.clone();
    std::thread::Builder::new()
        .name("kt-shell".into())
        .stack_size(8 * MIB)
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    tracing::warn!(error = %e, "shell thread failed to build tokio runtime");
                    return;
                }
            };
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
            ready_flag.store(true, Ordering::Release);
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
                            omit_unchanged,
                            workspace,
                            command,
                            reply,
                        } => {
                            live.budget.reset_exceeded();
                            // A commit an earlier command left running goes first.
                            if let Err(error) = pending_commit(&sandbox_id) {
                                let _ = reply.send(ShellReply::Value(
                                    json!({ "error": error, "retryable": true }),
                                ));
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
                                    || starting_manifest(&body),
                                    omit_unchanged,
                                    &base,
                                    &workspace,
                                    &commit_slot,
                                );
                                let _ = reply.send(ShellReply::Value(stopped_reply(
                                    t, mem, &command, files,
                                )));
                                continue;
                            };
                            let answer = match (result, term) {
                                (Ok(s), None) => ShellReply::Raw(s),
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
                                        || starting_manifest(&body),
                                        omit_unchanged,
                                        &base,
                                        &workspace,
                                        &commit_slot,
                                    );
                                    ShellReply::Value(stopped_reply(t, mem, &command, files))
                                }
                                (Ok(s), Some(_)) => ShellReply::Value(
                                    serde_json::from_str(&s)
                                        .unwrap_or_else(|_| json!({ "error": "guest stopped" })),
                                ),
                                (Err(e), _) => {
                                    ShellReply::Value(json!({ "error": format!("{e:#}") }))
                                }
                            };
                            let _ = reply.send(answer);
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
        })?;
    Ok(ShellHandle {
        tx,
        mem_mib,
        sandbox_id,
        ready,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
