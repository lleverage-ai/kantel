//! Kantel's provider: a manifest per command. kantel-host sends the sandbox's files with each /exec (path →
//! `{kind:"file", sha, size, mode}` | `{kind:"symlink", target}` | `{kind:"dir"}`), file bodies live in its blob store
//! by SHA-256, and the next manifest goes back in the reply. The view is the manifest; a commit makes the next one.
//! Only this command can change it, so a commit is `committed`, or `fenced` if it names a base other than this
//! manifest.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use serde_json::Value;
use sha2::Digest;

use super::{
    BoxFuture, Capabilities, CatchUp, Commit, CommitReply, FilesystemProvider, Node, ReadError,
    Staged, View, Workspace, apply, check_paths, diff,
};
use crate::bridges::{Charge, Store, valid_sha};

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
        let raw = request.get("manifest").unwrap_or(&Value::Null);
        let (entries, unparsed) = parse_manifest_entries(raw);
        let mut workspace = ManifestWorkspace::new(self.store.clone(), entries);
        workspace.has_raw_object = raw.is_object();
        workspace.unparsed = unparsed;
        Ok(Arc::new(workspace))
    }
}

fn parse_manifest_entries(manifest: &Value) -> (BTreeMap<String, Node>, Vec<(String, Value)>) {
    let mut entries = BTreeMap::new();
    let mut unparsed = Vec::new();
    let Some(obj) = manifest.as_object() else {
        return (entries, unparsed);
    };
    for (path, entry) in obj {
        let node = match entry.get("kind").and_then(Value::as_str) {
            Some("file") => match entry.get("sha").and_then(Value::as_str) {
                Some(sha) if valid_sha(sha) => Node::file(
                    sha,
                    entry.get("size").and_then(Value::as_u64).unwrap_or(0),
                    entry
                        .get("mode")
                        .and_then(Value::as_u64)
                        .map(|m| m as u32 & 0o7777)
                        .unwrap_or(0o644),
                ),
                _ => {
                    unparsed.push((path.clone(), entry.clone()));
                    continue;
                }
            },
            Some("dir") => Node::Dir,
            Some("symlink") => match entry.get("target").and_then(Value::as_str) {
                Some(target) => Node::Symlink {
                    target: target.to_string(),
                },
                None => {
                    unparsed.push((path.clone(), entry.clone()));
                    continue;
                }
            },
            _ => {
                unparsed.push((path.clone(), entry.clone()));
                continue;
            }
        };
        entries.insert(path.clone(), node);
    }
    (entries, unparsed)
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

/// The generation of a manifest: a digest of its entries, so the same files are the same version.
fn generation(entries: &BTreeMap<String, Node>) -> String {
    let mut hasher = sha2::Sha256::new();
    for (path, node) in entries {
        hasher.update((path.len() as u64).to_le_bytes());
        hasher.update(path.as_bytes());
        match node {
            Node::File {
                file,
                size,
                mode,
                mtime_ms,
                hash,
            } => {
                hasher.update([0u8]);
                hasher.update((file.len() as u64).to_le_bytes());
                hasher.update(file.as_bytes());
                hasher.update(size.to_le_bytes());
                hasher.update(mode.to_le_bytes());
                match mtime_ms {
                    Some(t) => {
                        hasher.update([1u8]);
                        hasher.update(t.to_le_bytes());
                    }
                    None => hasher.update([0u8]),
                }
                match hash {
                    Some(v) => {
                        hasher.update([1u8]);
                        hasher.update((v.len() as u64).to_le_bytes());
                        hasher.update(v.as_bytes());
                    }
                    None => hasher.update([0u8]),
                }
            }
            Node::Dir => {
                hasher.update([1u8]);
            }
            Node::Symlink { target } => {
                hasher.update([2u8]);
                hasher.update((target.len() as u64).to_le_bytes());
                hasher.update(target.as_bytes());
            }
        }
    }
    format!("m-{}", hex::encode(hasher.finalize()))
}

struct State {
    /// The versions this workspace gave, oldest first, each with its entries.
    versions: Vec<(String, BTreeMap<String, Node>)>,
    /// Blobs the command may read (its manifest's, every later version's and ones it staged), and each one's size.
    readable: HashMap<String, u64>,
    /// Set for good once a commit named a base this workspace never gave.
    fenced: Option<String>,
}

impl State {
    fn current(&self) -> &(String, BTreeMap<String, Node>) {
        // Never empty: new() puts the request's manifest first.
        self.versions
            .last()
            .expect("a manifest workspace has a version")
    }
    fn version(&self, generation: &str) -> Option<&BTreeMap<String, Node>> {
        self.versions
            .iter()
            .find(|(g, _)| g == generation)
            .map(|(_, e)| e)
    }
}

/// One command's manifest (see the module docs).
pub struct ManifestWorkspace {
    store: Arc<dyn BlobStore>,
    state: Mutex<State>,
    /// True when opened from a request whose `manifest` was a JSON object (so `/exec` can pass it straight through).
    has_raw_object: bool,
    /// Entries `parse_manifest` skipped (invalid SHA, unknown kind, …), kept only so a direct `manifest()` call on
    /// the initial version still preserves them without cloning the whole request manifest.
    unparsed: Vec<(String, Value)>,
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
            unparsed: Vec::new(),
            state: Mutex::new(State {
                versions: vec![(generation(&entries), entries)],
                readable,
                fenced: None,
            }),
        }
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
        let is_first = self.state.lock().unwrap().versions[0].0 == view.generation;
        let value = manifest_of(&view.entries);
        if is_first {
            self.with_unparsed(value)
        } else {
            value
        }
    }

    /// Avoids cloning every entry into a [`View`] and re-cloning the JSON manifest on `/exec`: when opened from a
    /// JSON object manifest and still at its initial version, `/exec` uses the request's own `manifest` object.
    fn start_manifest(&self) -> BoxFuture<'_, Result<(String, Option<Value>)>> {
        let state = self.state.lock().unwrap();
        let (generation, entries) = state.current();
        let generation = generation.clone();
        let manifest = if self.has_raw_object && state.versions.len() == 1 {
            None
        } else {
            let value = manifest_of(entries);
            Some(if state.versions.len() == 1 {
                self.with_unparsed(value)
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
                let state = self.state.lock().unwrap();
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
            let current = state.current().0.clone();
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
            let next_generation = generation(&next);
            let catch_up = diff(&current, &state.current().1, &next_generation, &next);
            if next_generation != current {
                state.versions.push((next_generation, next));
            }
            Ok(CommitReply::Committed { catch_up })
        })
    }

    fn sync<'a>(&'a self, base: &'a str) -> BoxFuture<'a, Result<CatchUp>> {
        Box::pin(async move {
            let state = self.state.lock().unwrap();
            let Some(from) = state.version(base) else {
                anyhow::bail!("{base} isn't a version this sandbox's manifest had");
            };
            let (current, entries) = state.current();
            Ok(diff(base, from, current, entries))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

    #[test]
    fn generation_distinguishes_every_entry_field_without_json_serialisation() {
        let sha = "a".repeat(64);
        let base = BTreeMap::from([("a".into(), Node::file(&sha, 10, 0o644))]);
        assert_eq!(generation(&base), generation(&base.clone()));
        assert!(generation(&base).starts_with("m-"));

        let diff_path = BTreeMap::from([("b".into(), Node::file(&sha, 10, 0o644))]);
        let diff_size = BTreeMap::from([("a".into(), Node::file(&sha, 11, 0o644))]);
        let diff_mode = BTreeMap::from([("a".into(), Node::file(&sha, 10, 0o755))]);
        let with_mtime = BTreeMap::from([(
            "a".into(),
            Node::File {
                file: sha.clone(),
                size: 10,
                mode: 0o644,
                mtime_ms: Some(1234),
                hash: None,
            },
        )]);
        let with_hash = BTreeMap::from([(
            "a".into(),
            Node::File {
                file: sha.clone(),
                size: 10,
                mode: 0o644,
                mtime_ms: None,
                hash: Some("h".into()),
            },
        )]);
        let dir = BTreeMap::from([("a".into(), Node::Dir)]);
        let link = BTreeMap::from([(
            "a".into(),
            Node::Symlink {
                target: sha.clone(),
            },
        )]);
        // Path/file boundary collision check: ("ab", "c") vs ("a", "bc").
        let ab_c = BTreeMap::from([("ab".into(), Node::Symlink { target: "c".into() })]);
        let a_bc = BTreeMap::from([(
            "a".into(),
            Node::Symlink {
                target: "bc".into(),
            },
        )]);

        for other in [
            diff_path, diff_size, diff_mode, with_mtime, with_hash, dir, link,
        ] {
            assert_ne!(generation(&base), generation(&other));
        }
        assert_ne!(generation(&ab_c), generation(&a_bc));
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
}
