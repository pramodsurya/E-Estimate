//! A portable project with GridCraft measurements stores its JSON manifest and
//! content-addressed XLSX files in one SQLite database. Only the selected XLSX
//! crosses into the webview. Projects without measurements can remain plain JSON.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD, Engine};
use once_cell::sync::OnceCell;
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::ipc::{InvokeBody, Request, Response};
use tempfile::{NamedTempFile, TempDir};

const APPLICATION_ID: i32 = 0x45455354;
type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;

#[derive(Default)]
pub struct WorkbookStore {
    // Immutable pending/undo snapshots. TempDir removes them when the desktop session ends.
    staging: OnceCell<TempDir>,
    origins: Mutex<HashMap<String, Vec<Arc<PathBuf>>>>,
    writes: Mutex<()>,
}

fn validate_key(key: &str) -> Result<()> {
    if key.len() != 64
        || !key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Invalid measurement workbook reference.".into());
    }
    Ok(())
}

fn is_database(path: &Path) -> Result<bool> {
    let mut header = [0; 16];
    let mut file = File::open(path)?;
    Ok(file.read(&mut header)? == header.len() && &header == b"SQLite format 3\0")
}

fn database(path: &Path, flags: OpenFlags) -> Result<Connection> {
    let db = Connection::open_with_flags(path, flags)?;
    let app: i32 = db.query_row("PRAGMA application_id", [], |row| row.get(0))?;
    let version: i32 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if app != APPLICATION_ID || version != 1 {
        return Err("This file is not a supported E-Estimate project.".into());
    }
    Ok(db)
}

fn stored_keys(db: &Connection) -> Result<HashSet<String>> {
    let mut query = db.prepare("SELECT id FROM workbooks")?;
    let rows = query.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

impl WorkbookStore {
    fn staged(&self, key: &str) -> Result<PathBuf> {
        validate_key(key)?;
        let dir = self.staging.get_or_try_init(|| {
            tempfile::Builder::new()
                .prefix("e-estimate-workbooks-")
                .tempdir()
        })?;
        Ok(dir.path().join(key))
    }

    fn stage(&self, bytes: &[u8]) -> Result<String> {
        if !bytes.starts_with(b"PK\x03\x04") {
            return Err("GridCraft expects an XLSX workbook.".into());
        }
        let key = format!("{:x}", Sha256::digest(bytes));
        let path = self.staged(&key)?;
        if !path.is_file() {
            let mut tmp =
                NamedTempFile::new_in(path.parent().ok_or("Invalid staged workbook path")?)?;
            tmp.write_all(bytes)?;
            // Every writer of this key has identical bytes.
            tmp.persist(path)?;
        }
        Ok(key)
    }

    fn remember(&self, path: &Path, keys: &HashSet<String>) -> Result<()> {
        let path = Arc::new(path.canonicalize()?);
        let mut origins = self
            .origins
            .lock()
            .map_err(|_| "Workbook index is unavailable.")?;
        for key in keys {
            let files = origins.entry(key.clone()).or_default();
            if !files.contains(&path) {
                files.push(path.clone());
            }
        }
        Ok(())
    }

    pub fn bytes(&self, key: &str) -> Result<Vec<u8>> {
        let staged = self.staged(key)?;
        if staged.is_file() {
            return Ok(fs::read(staged)?);
        }
        let files = self
            .origins
            .lock()
            .map_err(|_| "Workbook index is unavailable.")?
            .get(key)
            .cloned()
            .ok_or("The measurement workbook is missing from the project.")?;
        // Save As and cluster members may share a snapshot. Moving one file must
        // leave the identical snapshot in another open project usable.
        for path in files.iter().rev() {
            let Ok(db) = database(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
                continue;
            };
            let Ok(bytes) = db.query_row("SELECT xlsx FROM workbooks WHERE id=?1", [key], |r| {
                r.get::<_, Vec<u8>>(0)
            }) else {
                continue;
            };
            if format!("{:x}", Sha256::digest(&bytes)) == key {
                return Ok(bytes);
            }
        }
        Err("The saved measurement workbook is missing or damaged.".into())
    }

    // Process only project tree nodes. Quantities, layout, and all other metadata stay in JSON.
    fn index_node(
        &self,
        node: &mut Value,
        keys: &mut HashSet<String>,
        external_refs: bool,
    ) -> Result<()> {
        if let Some(doc) = node.get_mut("gridcraft").and_then(Value::as_object_mut) {
            let key = if let Some(inline) = doc.remove("xlsxBase64") {
                let bytes =
                    STANDARD.decode(inline.as_str().ok_or("Invalid measurement workbook.")?)?;
                let key = self.stage(&bytes)?;
                doc.insert("workbookRef".into(), Value::String(key.clone()));
                key
            } else {
                if !external_refs {
                    return Err(
                        "This JSON project is missing its embedded measurement workbook.".into(),
                    );
                }
                doc.get("workbookRef")
                    .and_then(Value::as_str)
                    .ok_or("Missing measurement workbook.")?
                    .to_owned()
            };
            validate_key(&key)?;
            keys.insert(key);
        }
        if let Some(children) = node.get_mut("children").and_then(Value::as_array_mut) {
            for child in children {
                self.index_node(child, keys, external_refs)?;
            }
        }
        Ok(())
    }

    fn manifest_keys(&self, data: &mut Value, external_refs: bool) -> Result<HashSet<String>> {
        let mut keys = HashSet::new();
        if let Some(root) = data.get_mut("root") {
            self.index_node(root, &mut keys, external_refs)?;
        }
        Ok(keys)
    }

    pub fn read_project(&self, path: &Path) -> Result<Value> {
        if !is_database(path)? {
            let mut data = serde_json::from_reader(BufReader::new(File::open(path)?))?;
            self.manifest_keys(&mut data, false)?;
            return Ok(data);
        }
        let mut db = database(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tx = db.transaction()?;
        let text: String = tx.query_row("SELECT json FROM project WHERE id=1", [], |r| r.get(0))?;
        let mut data = serde_json::from_str(&text)?;
        let keys = self.manifest_keys(&mut data, true)?;
        if !keys.is_subset(&stored_keys(&tx)?) {
            return Err("The project is missing a measurement workbook.".into());
        }
        tx.commit()?;
        self.remember(path, &keys)?;
        Ok(data)
    }

    fn update(&self, db: &mut Connection, data: &Value, keys: &HashSet<String>) -> Result<()> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = stored_keys(&tx)?;
        for key in keys.difference(&existing) {
            tx.execute(
                "INSERT INTO workbooks(id,xlsx) VALUES (?1,?2)",
                params![key, self.bytes(key)?],
            )?;
        }
        // An undo entry or an export still in progress may reference the previous revision.
        for key in existing.difference(keys) {
            if !self.staged(key)?.is_file() {
                let bytes: Vec<u8> =
                    tx.query_row("SELECT xlsx FROM workbooks WHERE id=?1", [key], |r| {
                        r.get(0)
                    })?;
                if self.stage(&bytes)? != *key {
                    return Err("The previous measurement workbook is damaged.".into());
                }
            }
            tx.execute("DELETE FROM workbooks WHERE id=?1", [key])?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO project(id,json) VALUES(1,?1)",
            [serde_json::to_string(data)?],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn write_project(&self, path: &Path, mut data: Value) -> Result<()> {
        let _guard = self
            .writes
            .lock()
            .map_err(|_| "Project save is unavailable.")?;
        let keys = self.manifest_keys(&mut data, true)?;
        if path.is_file() && is_database(path)? {
            let mut db = database(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            self.update(&mut db, &data, &keys)?;
        } else {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let mut tmp = NamedTempFile::new_in(parent)?;
            if keys.is_empty() {
                let mut writer = std::io::BufWriter::new(tmp.as_file_mut());
                serde_json::to_writer(&mut writer, &data)?;
                writer.flush()?;
            } else {
                let mut db = Connection::open(tmp.path())?;
                db.pragma_update(None, "application_id", APPLICATION_ID)?;
                db.execute_batch(
                    "PRAGMA user_version=1;
                    CREATE TABLE project(id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
                    CREATE TABLE workbooks(id TEXT NOT NULL PRIMARY KEY, xlsx BLOB NOT NULL);",
                )?;
                self.update(&mut db, &data, &keys)?;
            }
            tmp.as_file().sync_all()?;
            tmp.persist(path)?;
        }
        self.remember(path, &keys)?;
        Ok(())
    }
}

#[tauri::command]
pub async fn gridcraft_store_workbook(
    store: tauri::State<'_, WorkbookStore>,
    request: Request<'_>,
) -> std::result::Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary measurement data.".into());
    };
    store.stage(bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gridcraft_read_workbook(
    store: tauri::State<'_, WorkbookStore>,
    key: String,
) -> std::result::Result<Response, String> {
    store
        .bytes(&key)
        .map(Response::new)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn migrates_embedded_workbooks_and_loads_only_the_selected_bytes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let original = dir.path().join("legacy.eestimate");
        let copy = dir.path().join("portable.eestimate");
        let bytes = b"PK\x03\x04 workbook one";
        let inline = json!({"xlsxBase64": STANDARD.encode(bytes), "finalValue": 42});
        let node = json!({"gridcraft": inline, "children":[]});
        fs::write(
            &original,
            serde_json::to_vec(&json!({"root":{"children":[node,node]}}))?,
        )?;
        let importer = WorkbookStore::default();
        let project = importer.read_project(&original)?;
        let first = &project["root"]["children"][0]["gridcraft"];
        assert!(first.get("xlsxBase64").is_none());
        let key = first["workbookRef"].as_str().unwrap();
        assert_eq!(first, &project["root"]["children"][1]["gridcraft"]);
        importer.write_project(&original, project.clone())?;
        drop(importer);
        let reader = WorkbookStore::default();
        assert_eq!(reader.read_project(&original)?, project);
        assert!(reader.staging.get().is_none());
        assert_eq!(reader.bytes(key)?, bytes);
        let db = database(&original, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        assert_eq!(stored_keys(&db)?.len(), 1);
        drop(db);
        reader.write_project(&copy, project.clone())?;
        let reopened = WorkbookStore::default();
        assert_eq!(reopened.read_project(&copy)?, project);
        assert_eq!(reopened.bytes(key)?, bytes);
        fs::remove_file(&copy)?;
        assert_eq!(reader.bytes(key)?, bytes);
        Ok(())
    }

    #[test]
    fn changes_only_the_selected_blob_and_undo_can_restore_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("changes.eestimate");
        let store = WorkbookStore::default();
        let old = store.stage(b"PK\x03\x04 first")?;
        let keep = store.stage(b"PK\x03\x04 second")?;
        let initial = json!({"root":{"children":[{"gridcraft":{"workbookRef":old}},{"gridcraft":{"workbookRef":keep}}]}});
        store.write_project(&path, initial.clone())?;
        drop(store);
        let store = WorkbookStore::default();
        let mut changed = store.read_project(&path)?;
        let newer = store.stage(b"PK\x03\x04 revised first")?;
        changed["root"]["children"][0]["gridcraft"]["workbookRef"] = json!(newer);
        // Any rewrite of the untouched workbook will fail this save.
        let db = database(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.execute_batch(&format!(
            "CREATE TRIGGER keep_blob BEFORE DELETE ON workbooks WHEN old.id='{keep}'
            BEGIN SELECT RAISE(ABORT,'unrelated blob deleted'); END;
            CREATE TRIGGER keep_blob_update BEFORE UPDATE ON workbooks WHEN old.id='{keep}'
            BEGIN SELECT RAISE(ABORT,'unrelated blob updated'); END;"
        ))?;
        drop(db);
        store.write_project(&path, changed.clone())?;
        assert_eq!(store.bytes(&old)?, b"PK\x03\x04 first");
        let mut missing = changed.clone();
        missing["root"]["children"][0]["gridcraft"]["workbookRef"] = json!("0".repeat(64));
        assert!(store.write_project(&path, missing).is_err());
        assert_eq!(store.read_project(&path)?, changed);
        store.write_project(&path, initial.clone())?;
        assert_eq!(store.read_project(&path)?, initial);
        assert!(store.bytes("../other-file").is_err());
        Ok(())
    }
}
