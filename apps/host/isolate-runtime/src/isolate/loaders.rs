use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use deno_core::{
    ModuleLoadResponse, ModuleLoader, ModuleResolveResponse, ModuleSource, ModuleSourceCode,
    ModuleSpecifier, ModuleType, ResolutionKind,
};
use deno_error::JsErrorBox;

use super::context::resolve_file;
use super::{FileRef, Overlay, engine, lit};
use crate::workspace::Workspace;

// ---------------------------------------------------------------------------------------------------------------
// Module loaders

/// python: resolves and loads only Pyodide's own ES modules, from `--assets` (op_read_asset enforces the directory).
pub(super) struct AssetModuleLoader;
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
pub(super) struct NodeModuleLoader;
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
    pub(super) fn new() -> NodeModuleLoader {
        NodeModuleLoader
    }
}

/// Make the run's files reachable to the loader on this thread (called before the module graph loads).
pub(super) fn set_node_env(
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

pub(super) fn clear_node_env() {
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
