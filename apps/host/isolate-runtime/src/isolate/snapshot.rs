use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use deno_core::{JsRuntimeForSnapshot, RuntimeOptions};
use serde_json::json;

use super::runs::load_pyodide_modules;
use super::{Ctx, Kind, call, engine, lit, new_live};
use crate::embed::Embedding;
use crate::limits::Command;
use crate::ops::{SnapshotSink, kt};

// ---------------------------------------------------------------------------------------------------------------
// Snapshot

/// The runtime's ops, then the embedder's: the same list for the snapshot and every isolate made from it.
pub(super) fn extensions(embedding: &Embedding) -> Vec<deno_core::Extension> {
    let mut all = vec![kt::init()];
    all.extend((embedding.extensions)());
    all
}

/// The global that holds the embedder kinds' runtimes in the snapshot, until each isolate takes it off before `init`.
pub(super) const KINDS_HOLDER: &str = "__kantelKinds";

pub(super) fn has_kind_runtimes(embedding: &Embedding) -> bool {
    embedding.kinds.iter().any(|k| !k.runtime.is_empty())
}

/// The startup snapshot: the guest bundle evaluated, then each embedder kind's runtime, as the body of a function whose
/// result is kept for that kind's isolates (see [`try_new_live`]).
///
/// One snapshot for every kind, not one per kind: the isolates of a process share V8's read-only heap, which comes
/// from the snapshot the first live isolate started from, so an isolate can't start from another snapshot while one
/// of those is alive (V8 fails a check and ends the process). Nor one context per kind in a shared snapshot: deno_core
/// starts an isolate only from a snapshot's first context.
pub(super) fn build_snapshot(embedding: &Embedding) -> Result<&'static [u8]> {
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
