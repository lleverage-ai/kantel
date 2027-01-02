//! Kantel's provider: a manifest per command. kantel-host sends the sandbox's files with each /exec (path →
//! `{kind:"file", sha, size, mode}` | `{kind:"symlink", target}` | `{kind:"dir"}`), file bodies live in its blob store
//! by SHA-256, and the next manifest goes back in the reply. The view is the manifest; a commit makes the next one.
//! Only this command can change it, so a commit is `committed`, or `fenced` if it names a base other than this
//! manifest.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use serde::de::{self, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

use super::{
    BoxFuture, Capabilities, CatchUp, Commit, CommitReply, FilesystemProvider, Node, ReadError,
    Staged, View, Workspace, apply, check_paths, diff,
};
use crate::bridges::{Charge, Store, valid_sha};

/// The opaque generation of a [`ManifestWorkspace`]'s initial version (before any commit changes it).
const INITIAL_GENERATION: &str = "m-0";

/// A content-addressed blob store: bodies by SHA-256. kantel-host's store bridge ([`Store`]) is one.
pub trait BlobStore: Send + Sync {
    /// A blob's bytes, at most `cap`, charged to `charge` as they arrive.
    fn get<'a>(
        &'a self,
        sha: &'a str,
        cap: usize,
        charge: Option<&'a mut Charge>,
    ) -> BoxFuture<'a, Result<Vec<u8>>>;
    /// Store `bytes`, answering their SHA-256.
    fn put(&self, bytes: Vec<u8>) -> BoxFuture<'_, Result<String>>;
}

impl BlobStore for Store {
    fn get<'a>(
        &'a self,
        sha: &'a str,
        cap: usize,
        charge: Option<&'a mut Charge>,
    ) -> BoxFuture<'a, Result<Vec<u8>>> {
        Box::pin(Store::get(self, sha, cap, charge))
    }
    fn put(&self, bytes: Vec<u8>) -> BoxFuture<'_, Result<String>> {
        Box::pin(Store::put(self, bytes))
    }
}

/// Kantel's [`FilesystemProvider`]: each command's workspace is the manifest in its request (`request.manifest`).
pub struct ManifestProvider {
    store: Arc<dyn BlobStore>,
}

impl ManifestProvider {
    pub fn new(store: Arc<dyn BlobStore>) -> ManifestProvider {
        ManifestProvider { store }
    }
}

impl FilesystemProvider for ManifestProvider {
    fn open(&self, _sandbox_id: &str, request: &Value) -> Result<Arc<dyn Workspace>> {
        let raw = request.get("manifest").cloned().unwrap_or(Value::Null);
        Ok(Arc::new(ManifestWorkspace::from_value(
            self.store.clone(),
            raw,
        )))
    }
}

fn parse_manifest_entry(entry: &Value) -> Option<Node> {
    match entry.get("kind").and_then(Value::as_str) {
        Some("file") => match entry.get("sha").and_then(Value::as_str) {
            Some(sha) if valid_sha(sha) => Some(Node::file(
                sha,
                entry.get("size").and_then(Value::as_u64).unwrap_or(0),
                entry
                    .get("mode")
                    .and_then(Value::as_u64)
                    .map(|m| m as u32 & 0o7777)
                    .unwrap_or(0o644),
            )),
            _ => None,
        },
        Some("dir") => Some(Node::Dir),
        Some("symlink") => {
            entry
                .get("target")
                .and_then(Value::as_str)
                .map(|target| Node::Symlink {
                    target: target.to_string(),
                })
        }
        _ => None,
    }
}

fn parse_manifest_entries(manifest: &Value) -> (BTreeMap<String, Node>, Vec<(String, Value)>) {
    let mut entries = BTreeMap::new();
    let mut unparsed = Vec::new();
    let Some(obj) = manifest.as_object() else {
        return (entries, unparsed);
    };
    for (path, entry) in obj {
        match parse_manifest_entry(entry) {
            Some(node) => {
                entries.insert(path.clone(), node);
            }
            None => unparsed.push((path.clone(), entry.clone())),
        }
    }
    (entries, unparsed)
}

/// Fast-path entry parser for raw manifest JSON: avoids allocating a `serde_json::Value` tree for valid entries,
/// falling back to `Value` only for unparsed or non-standard entries so leniency matches [`parse_manifest_entries`].
#[derive(serde::Deserialize)]
struct RawEntryFields<'a> {
    #[serde(default, borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(default, borrow)]
    sha: Option<Cow<'a, str>>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    mode: Option<u64>,
    #[serde(default, borrow)]
    target: Option<Cow<'a, str>>,
}

struct ParsedManifest(BTreeMap<String, Node>, Vec<(String, Value)>);

impl<'de> serde::Deserialize<'de> for ParsedManifest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ManifestVisitor;
        impl<'de> Visitor<'de> for ManifestVisitor {
            type Value = ParsedManifest;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a manifest JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries = BTreeMap::new();
                let mut unparsed = Vec::new();
                while let Some((path, raw)) = map.next_entry::<String, &'de RawValue>()? {
                    // Only deserialize objects via RawEntryFields: serde's derived struct Deserialize also accepts JSON
                    // sequences (e.g. `["dir"]` or `["file", sha, size, mode]`), which `parse_manifest_entry` rejects.
                    let parsed = if raw.get().trim_start().starts_with('{') {
                        serde_json::from_str::<RawEntryFields<'de>>(raw.get())
                            .ok()
                            .and_then(|f| match f.kind.as_deref() {
                                Some("file") => match f.sha {
                                    Some(sha) if valid_sha(&sha) => Some(Node::file(
                                        sha.into_owned(),
                                        f.size.unwrap_or(0),
                                        f.mode.map(|m| m as u32 & 0o7777).unwrap_or(0o644),
                                    )),
                                    _ => None,
                                },
                                Some("dir") => Some(Node::Dir),
                                Some("symlink") => f.target.map(|t| Node::Symlink {
                                    target: t.into_owned(),
                                }),
                                _ => None,
                            })
                    } else {
                        None
                    };
                    if let Some(node) = parsed {
                        entries.insert(path, node);
                    } else if let Ok(val) = serde_json::from_str::<Value>(raw.get()) {
                        match parse_manifest_entry(&val) {
                            Some(node) => {
                                entries.insert(path, node);
                            }
                            None => unparsed.push((path, val)),
                        }
                    }
                }
                Ok(ParsedManifest(entries, unparsed))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(ParsedManifest(BTreeMap::new(), Vec::new()))
            }
        }
        deserializer.deserialize_any(ManifestVisitor)
    }
}

fn parse_manifest_raw(json: &str) -> (BTreeMap<String, Node>, Vec<(String, Value)>) {
    if !json.trim_start().starts_with('{') {
        return (BTreeMap::new(), Vec::new());
    }
    serde_json::from_str::<ParsedManifest>(json)
        .map(|ParsedManifest(e, u)| (e, u))
        .unwrap_or_else(|_| {
            serde_json::from_str::<Value>(json)
                .map(|v| parse_manifest_entries(&v))
                .unwrap_or_default()
        })
}

/// A manifest's entries. Lenient, as the guest is: an entry it can't read (a file without a valid SHA-256, an unknown
/// kind) isn't in the view, so its body can't be read through the workspace.
pub fn parse_manifest(manifest: &Value) -> BTreeMap<String, Node> {
    parse_manifest_entries(manifest).0
}

/// A node as a manifest entry.
pub fn entry_of(node: &Node) -> Value {
    match node {
        Node::File {
            file, size, mode, ..
        } => serde_json::json!({ "kind": "file", "sha": file, "size": size, "mode": mode }),
        Node::Dir => serde_json::json!({ "kind": "dir" }),
        Node::Symlink { target } => serde_json::json!({ "kind": "symlink", "target": target }),
    }
}

/// A view's entries as a manifest.
pub fn manifest_of(entries: &BTreeMap<String, Node>) -> Value {
    Value::Object(
        entries
            .iter()
            .map(|(path, node)| (path.clone(), entry_of(node)))
            .collect(),
    )
}

/// `manifest` with a commit's `removes` and its catch-up applied (removed paths dropped, changed ones replaced), and
/// the paths that changed, as the guest shell reports them.
pub fn apply_catch_up(
    manifest: &Value,
    catch_up: &CatchUp,
    removes: &[String],
) -> (Value, Vec<String>) {
    let mut files = manifest.as_object().cloned().unwrap_or_default();
    let mut changed: Vec<String> = catch_up
        .changed
        .keys()
        .chain(catch_up.removed.iter())
        .cloned()
        .collect();
    for path in removes {
        if files.contains_key(path) && !changed.contains(path) {
            changed.push(path.clone());
        }
    }
    for path in removes.iter().chain(catch_up.removed.iter()) {
        files.remove(path);
    }
    for (path, node) in &catch_up.changed {
        files.insert(path.clone(), entry_of(node));
    }
    (Value::Object(files), changed)
}

enum Source {
    /// Raw JSON manifest string from `/exec`, parsed only on the first workspace op.
    RawJson(Arc<Box<RawValue>>),
    /// Manifest `Value` from [`FilesystemProvider::open`], parsed only on the first workspace op.
    RawValue(Value),
    /// Already parsed into `versions[0]`, `readable` and `unparsed`.
    Parsed,
}

struct State {
    source: Source,
    /// The versions this workspace gave, oldest first, each with its entries.
    /// Empty until `source` is parsed; its first version's generation is [`INITIAL_GENERATION`].
    versions: Vec<(String, BTreeMap<String, Node>)>,
    /// Blobs the command may read (its manifest's, every later version's and ones it staged), and each one's size.
    readable: HashMap<String, u64>,
    /// Entries skipped during parsing (invalid SHA, unknown kind, …), kept only so a direct `manifest()` call on the
    /// initial version preserves them without cloning the whole request manifest.
    unparsed: Vec<(String, Value)>,
    /// Set for good once a commit named a base this workspace never gave.
    fenced: Option<String>,
}

impl State {
    fn current_generation(&self) -> &str {
        self.versions
            .last()
            .map(|(g, _)| g.as_str())
            .unwrap_or(INITIAL_GENERATION)
    }

    fn ensure_parsed(&mut self) {
        let (entries, unparsed) = match std::mem::replace(&mut self.source, Source::Parsed) {
            Source::Parsed => return,
            Source::RawJson(raw) => parse_manifest_raw(raw.get()),
            Source::RawValue(v) => parse_manifest_entries(&v),
        };
        self.readable.reserve(entries.len());
        for (file, size) in file_ids(&entries) {
            self.readable.entry(file.clone()).or_insert(size);
        }
        self.unparsed = unparsed;
        self.versions.push((INITIAL_GENERATION.into(), entries));
    }

    fn current(&mut self) -> &(String, BTreeMap<String, Node>) {
        self.ensure_parsed();
        // Never empty: ensure_parsed() or new() puts the initial version first.
        self.versions
            .last()
            .expect("a manifest workspace has a version")
    }

    fn version(&mut self, generation: &str) -> Option<&BTreeMap<String, Node>> {
        self.ensure_parsed();
        self.versions
            .iter()
            .find(|(g, _)| g == generation)
            .map(|(_, e)| e)
    }

    fn with_unparsed(&self, mut value: Value) -> Value {
        if !self.unparsed.is_empty()
            && let Some(obj) = value.as_object_mut()
        {
            for (path, entry) in &self.unparsed {
                obj.entry(path.clone()).or_insert_with(|| entry.clone());
            }
        }
        value
    }
}

/// One command's manifest (see the module docs).
pub struct ManifestWorkspace {
    store: Arc<dyn BlobStore>,
    state: Mutex<State>,
    /// True when opened from a request whose `manifest` was a JSON object (so `/exec` can pass it straight through).
    has_raw_object: bool,
}

fn file_ids(entries: &BTreeMap<String, Node>) -> impl Iterator<Item = (&String, u64)> {
    entries.values().filter_map(|node| match node {
        Node::File { file, size, .. } => Some((file, *size)),
        _ => None,
    })
}

impl ManifestWorkspace {
    pub fn new(store: Arc<dyn BlobStore>, entries: BTreeMap<String, Node>) -> ManifestWorkspace {
        let mut readable = HashMap::with_capacity(entries.len());
        for (file, size) in file_ids(&entries) {
            readable.entry(file.clone()).or_insert(size);
        }
        ManifestWorkspace {
            store,
            has_raw_object: false,
            state: Mutex::new(State {
                source: Source::Parsed,
                versions: vec![(INITIAL_GENERATION.into(), entries)],
                readable,
                unparsed: Vec::new(),
                fenced: None,
            }),
        }
    }

    /// Open a manifest workspace from a raw JSON [`Value`] without parsing entries until the first workspace op.
    pub(crate) fn from_value(store: Arc<dyn BlobStore>, raw: Value) -> ManifestWorkspace {
        let has_raw_object = raw.is_object();
        ManifestWorkspace {
            store,
            has_raw_object,
            state: Mutex::new(State {
                source: Source::RawValue(raw),
                versions: Vec::new(),
                readable: HashMap::new(),
                unparsed: Vec::new(),
                fenced: None,
            }),
        }
    }

    /// Open a manifest workspace from a raw JSON manifest slice on `/exec`, avoiding both `serde_json::Value` parsing
    /// and entry map construction until a command actually reads, commits or syncs.
    pub(crate) fn from_raw_json(
        store: Arc<dyn BlobStore>,
        raw: Arc<Box<RawValue>>,
    ) -> ManifestWorkspace {
        let has_raw_object = raw.get().trim_start().starts_with('{');
        ManifestWorkspace {
            store,
            has_raw_object,
            state: Mutex::new(State {
                source: Source::RawJson(raw),
                versions: Vec::new(),
                readable: HashMap::new(),
                unparsed: Vec::new(),
                fenced: None,
            }),
        }
    }
}

impl Workspace for ManifestWorkspace {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            directories: true,
            symlinks: true,
            content_addressed: true,
        }
    }

    /// The initial version's entries (with any unparsed entries kept); a later version's entries.
    fn manifest(&self, view: &View) -> Value {
        let mut state = self.state.lock().unwrap();
        state.ensure_parsed();
        let is_first = state.versions[0].0 == view.generation;
        let value = manifest_of(&view.entries);
        if is_first {
            state.with_unparsed(value)
        } else {
            value
        }
    }

    /// Avoids parsing or cloning entries on `/exec`: when opened from a JSON object manifest and still at its initial
    /// version, `/exec` uses the request's own `manifest` object and the fixed initial generation (`m-0`).
    fn start_manifest(&self) -> BoxFuture<'_, Result<(String, Option<Value>)>> {
        let mut state = self.state.lock().unwrap();
        let generation = state.current_generation().to_string();
        let is_initial = state.versions.len() <= 1;
        let manifest = if self.has_raw_object && is_initial {
            None
        } else {
            let entries = state.current().1.clone();
            let value = manifest_of(&entries);
            Some(if state.versions.len() == 1 {
                state.with_unparsed(value)
            } else {
                value
            })
        };
        Box::pin(async move { Ok((generation, manifest)) })
    }

    fn view(&self) -> BoxFuture<'_, Result<View>> {
        let (generation, entries) = self.state.lock().unwrap().current().clone();
        Box::pin(async move {
            Ok(View {
                generation,
                entries,
            })
        })
    }

    fn read<'a>(
        &'a self,
        file: &'a str,
        cap: usize,
        charge: Option<&'a mut Charge>,
    ) -> BoxFuture<'a, Result<Vec<u8>, ReadError>> {
        Box::pin(async move {
            let size = {
                let mut state = self.state.lock().unwrap();
                state.ensure_parsed();
                match state.readable.get(file) {
                    Some(&size) => size,
                    None => return Err(ReadError::NotFound),
                }
            };
            if size > cap as u64 {
                return Err(ReadError::TooLarge {
                    size,
                    cap: cap as u64,
                });
            }
            self.store
                .get(file, cap, charge)
                .await
                .map_err(|e| ReadError::Failed(e.to_string()))
        })
    }

    fn stage<'a>(&'a self, _path: &'a str, bytes: Vec<u8>) -> BoxFuture<'a, Result<Staged>> {
        Box::pin(async move {
            let size = bytes.len() as u64;
            let sha = self.store.put(bytes).await?;
            let mut state = self.state.lock().unwrap();
            state.readable.insert(sha.clone(), size);
            Ok(Staged {
                blob: sha.clone(),
                size,
                hash: Some(sha),
            })
        })
    }

    fn commit(&self, commit: Commit) -> BoxFuture<'_, Result<CommitReply>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if let Some(error) = &state.fenced {
                return Ok(CommitReply::Fenced {
                    error: error.clone(),
                });
            }
            let current = state.current_generation().to_string();
            if commit.base != current {
                let error = format!(
                    "the command's changes are from {}, not this sandbox's manifest",
                    commit.base
                );
                state.fenced = Some(error.clone());
                return Ok(CommitReply::Fenced { error });
            }
            let failed = |error: String| CommitReply::Failed {
                error,
                catch_up: CatchUp {
                    from: current.clone(),
                    generation: current.clone(),
                    changed: BTreeMap::new(),
                    removed: Vec::new(),
                },
                quota_exceeded: None,
            };
            if let Err(e) = check_paths(&commit) {
                return Ok(failed(e));
            }
            state.ensure_parsed();
            // A put names a blob this command staged, or one of its manifest's (content-addressed, so the same bytes).
            let mut sizes = HashMap::with_capacity(commit.puts.len());
            for put in &commit.puts {
                match state.readable.get(&put.blob) {
                    Some(&size) => {
                        sizes.insert(put.blob.clone(), size);
                    }
                    None => return Ok(failed(format!("{}: no such staged blob", put.path))),
                }
            }
            let next = apply(&state.current().1, &commit, |put| {
                Node::file(
                    put.blob.clone(),
                    sizes.get(&put.blob).copied().unwrap_or(0),
                    put.mode.unwrap_or(0o644) & 0o7777,
                )
            });
            let next_generation = format!("m-{}", state.versions.len());
            let mut catch_up = diff(&current, &state.current().1, &next_generation, &next);
            if catch_up.changed.is_empty() && catch_up.removed.is_empty() {
                catch_up.generation = current;
            } else {
                state.versions.push((next_generation, next));
            }
            Ok(CommitReply::Committed { catch_up })
        })
    }

    fn sync<'a>(&'a self, base: &'a str) -> BoxFuture<'a, Result<CatchUp>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if state.versions.is_empty() && base == INITIAL_GENERATION {
                return Ok(CatchUp {
                    from: INITIAL_GENERATION.into(),
                    generation: INITIAL_GENERATION.into(),
                    changed: BTreeMap::new(),
                    removed: Vec::new(),
                });
            }
            state.ensure_parsed();
            let Some(from) = state.version(base).cloned() else {
                anyhow::bail!("{base} isn't a version this sandbox's manifest had");
            };
            let (current, entries) = state.current();
            Ok(diff(base, &from, current, entries))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::Digest;

    struct NoopStore;
    impl BlobStore for NoopStore {
        fn get<'a>(
            &'a self,
            _sha: &'a str,
            _cap: usize,
            _charge: Option<&'a mut Charge>,
        ) -> BoxFuture<'a, Result<Vec<u8>>> {
            Box::pin(async { anyhow::bail!("store should not be called") })
        }
        fn put(&self, bytes: Vec<u8>) -> BoxFuture<'_, Result<String>> {
            Box::pin(async move { Ok(hex::encode(sha2::Sha256::digest(&bytes))) })
        }
    }

    #[tokio::test]
    async fn lazy_manifest_skips_parsing_until_first_op_and_preserves_semantics() {
        let store: Arc<dyn BlobStore> = Arc::new(NoopStore);
        let sha = "b".repeat(64);
        let raw_json = json!({
            "big.bin": { "kind": "file", "sha": sha, "size": 500, "mode": 420 },
            "sub": { "kind": "dir" },
            "link": { "kind": "symlink", "target": "a\"b\\c" },
            "weird": { "kind": "unknown", "extra": 1 },
        })
        .to_string();
        let raw = Arc::new(RawValue::from_string(raw_json).unwrap());
        let ws = ManifestWorkspace::from_raw_json(store, raw);

        // Neither open nor start_manifest nor sync at initial generation parses the manifest.
        let (generation, start) = ws.start_manifest().await.unwrap();
        assert_eq!(generation, INITIAL_GENERATION);
        assert!(start.is_none());
        assert!(matches!(
            ws.state.lock().unwrap().source,
            Source::RawJson(_)
        ));
        let noop_sync = ws.sync(&generation).await.unwrap();
        assert_eq!(noop_sync.from, INITIAL_GENERATION);
        assert_eq!(noop_sync.generation, INITIAL_GENERATION);
        assert!(noop_sync.changed.is_empty() && noop_sync.removed.is_empty());
        assert!(matches!(
            ws.state.lock().unwrap().source,
            Source::RawJson(_)
        ));

        // Staging a file before the first read still keeps its size once the manifest parses.
        let staged = ws.stage("new.txt", vec![1u8; 42]).await.unwrap();
        assert!(matches!(
            ws.state.lock().unwrap().source,
            Source::RawJson(_)
        ));

        // First read triggers lazy parsing, enforces size caps for both manifest and staged blobs.
        assert_eq!(
            ws.read(&sha, 100, None).await,
            Err(ReadError::TooLarge {
                size: 500,
                cap: 100
            })
        );
        assert!(matches!(ws.state.lock().unwrap().source, Source::Parsed));
        assert_eq!(
            ws.read(&staged.blob, 10, None).await,
            Err(ReadError::TooLarge { size: 42, cap: 10 })
        );
        assert_eq!(
            ws.read(&"c".repeat(64), 100, None).await,
            Err(ReadError::NotFound)
        );

        // Escaped symlink targets and unparsed entries survive raw parsing intact.
        let view = ws.view().await.unwrap();
        assert_eq!(
            view.entries.get("link"),
            Some(&Node::Symlink {
                target: "a\"b\\c".into()
            })
        );
        let rebuilt = ws.manifest(&view);
        assert_eq!(rebuilt["weird"], json!({ "kind": "unknown", "extra": 1 }));
        assert_eq!(rebuilt["big.bin"]["sha"], sha);
    }

    #[tokio::test]
    async fn readable_map_enforces_sizes_and_start_manifest_avoids_cloning() {
        let store: Arc<dyn BlobStore> = Arc::new(NoopStore);
        let provider = ManifestProvider::new(store);
        let sha = "b".repeat(64);
        let req = json!({
            "manifest": {
                "big.bin": { "kind": "file", "sha": sha, "size": 500, "mode": 420 },
                "weird": { "kind": "unknown", "extra": 1 },
            }
        });
        let ws = provider.open("s", &req).unwrap();
        // Object request manifest -> start_manifest tells /exec to reuse the request's manifest directly.
        let (generation, start) = ws.start_manifest().await.unwrap();
        assert!(generation.starts_with("m-"));
        assert!(start.is_none());

        // Direct manifest(&view) still preserves unparsed entries.
        let view = ws.view().await.unwrap();
        let rebuilt = ws.manifest(&view);
        assert_eq!(rebuilt["weird"], json!({ "kind": "unknown", "extra": 1 }));
        assert_eq!(rebuilt["big.bin"]["sha"], sha);

        // Size cap is enforced from `state.readable` before calling the store.
        assert_eq!(
            ws.read(&sha, 100, None).await,
            Err(ReadError::TooLarge {
                size: 500,
                cap: 100
            })
        );
        assert_eq!(
            ws.read(&"c".repeat(64), 100, None).await,
            Err(ReadError::NotFound)
        );

        // Staging records the real byte size in `readable`.
        let staged = ws.stage("new.txt", vec![1u8; 42]).await.unwrap();
        assert_eq!(
            ws.read(&staged.blob, 10, None).await,
            Err(ReadError::TooLarge { size: 42, cap: 10 })
        );

        // Non-object request manifest -> start_manifest returns an empty object.
        let empty_ws = provider.open("s", &json!({})).unwrap();
        let (_, empty_start) = empty_ws.start_manifest().await.unwrap();
        assert_eq!(empty_start, Some(json!({})));
    }

    #[tokio::test]
    async fn raw_manifest_parser_refuses_array_entries_matching_value_parser() {
        let store: Arc<dyn BlobStore> = Arc::new(NoopStore);
        let sha = "a".repeat(64);
        let ok_sha = "b".repeat(64);
        let manifest_val = json!({
            "arr_dir": ["dir"],
            "arr_file": ["file", sha, 10, 420],
            "arr_link": ["symlink", "target"],
            "ok.txt": { "kind": "file", "sha": ok_sha, "size": 5, "mode": 420 },
        });
        let raw_json = manifest_val.to_string();

        let (raw_entries, raw_unparsed) = parse_manifest_raw(&raw_json);
        let (val_entries, val_unparsed) = parse_manifest_entries(&manifest_val);
        assert_eq!(raw_entries, val_entries);
        assert_eq!(raw_entries.len(), 1);
        assert!(raw_entries.contains_key("ok.txt"));
        assert!(!raw_entries.contains_key("arr_dir"));
        assert!(!raw_entries.contains_key("arr_file"));
        assert!(!raw_entries.contains_key("arr_link"));
        assert_eq!(raw_unparsed.len(), val_unparsed.len());

        // Array file entries must not grant blob read access through ManifestWorkspace either.
        let raw = Arc::new(RawValue::from_string(raw_json).unwrap());
        let ws = ManifestWorkspace::from_raw_json(store, raw);
        assert_eq!(ws.read(&sha, 100, None).await, Err(ReadError::NotFound));
        assert_eq!(
            ws.read(&ok_sha, 1, None).await,
            Err(ReadError::TooLarge { size: 5, cap: 1 })
        );
    }
}
