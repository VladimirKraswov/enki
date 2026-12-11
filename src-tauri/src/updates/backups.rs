//! On-disk state snapshots: validation, atomic publication and bounded rotation.
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

fn backup_root() -> Result<PathBuf, String> {
    let p = crate::paths::app_data_dir()?.join("update-backups");
    private(&p)?;
    Ok(p)
}
pub(crate) fn private(p: &Path) -> Result<(), String> {
    if p.is_symlink() {
        return Err("Backup cannot be a symbolic link".into());
    }
    fs::create_dir_all(p).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(p, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn snapshot(dir: &Path, data: &str) -> Result<(), String> {
    if data.len() > 200_000_000 {
        return Err("Резервная копия превышает 200 МБ".into());
    }
    let v: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
    if v["schema"] != 1 || !v["prefs"].is_object() || !v["attachments"].is_array() {
        return Err("Invalid backup data".into());
    }
    private(dir)?;
    let temp = dir.join("data.partial");
    fs::write(&temp, data).map_err(|e| e.to_string())?;
    // FlushFileBuffers requires write access on Windows, even after fs::write.
    fs::OpenOptions::new()
        .read(true)
        .write(cfg!(target_os = "windows"))
        .open(&temp)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    fs::rename(temp, dir.join("data.json")).map_err(|e| e.to_string())
}
fn backup_lock(root: &Path) -> Result<fs::File, String> {
    let path = root.join(".rotation.lock");
    if path.is_symlink() {
        return Err("Invalid backup lock".into());
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| e.to_string())?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|e| e.to_string())?;
    Ok(file)
}
fn backup_id(id: &str) -> Option<u128> {
    let digits = id.strip_prefix("backup-")?;
    if digits.is_empty() || digits.len() > 20 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}
fn managed_backups(root: &Path) -> Result<Vec<(u128, PathBuf)>, String> {
    let mut out = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        let Some(stamp) = backup_id(&entry.file_name().to_string_lossy()) else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let dir = entry.path();
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        if entries.into_iter().all(|item| {
            item.is_ok_and(|e| {
                matches!(
                    e.file_name().to_str(),
                    Some("data.json" | "version.txt" | "operations.sqlite")
                ) && e.file_type().is_ok_and(|kind| kind.is_file())
            })
        }) && dir.join("data.json").is_file()
            && dir.join("version.txt").is_file()
        {
            out.push((stamp, dir));
        }
    }
    out.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    Ok(out)
}
fn load_snapshot(dir: &Path) -> Result<Value, String> {
    let path = dir.join("data.json");
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if dir.is_symlink() || !meta.is_file() || meta.len() > 200_000_000 {
        return Err("Invalid backup".into());
    }
    let saved: Value = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|_| "Invalid backup")?;
    if saved["schema"] != 1 || !saved["prefs"].is_object() || !saved["attachments"].is_array() {
        return Err("Invalid backup".into());
    }
    Ok(saved)
}
fn prune_backups(candidates: Vec<(u128, PathBuf)>, keep: &Path) -> Result<(), String> {
    for (_, path) in candidates {
        if path != keep {
            fs::remove_dir_all(path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
pub(crate) fn rotate_legacy_backups() -> Result<(), String> {
    let root = backup_root()?;
    let _lock = backup_lock(&root)?;
    let candidates = managed_backups(&root)?;
    if candidates.len() < 2 {
        return Ok(());
    }
    // Preserve all candidates if the most recent complete snapshot is invalid.
    let keep = candidates[0].1.clone();
    load_snapshot(&keep)?;
    prune_backups(candidates, &keep)
}
fn publish_backup(root: &Path, data: &str, journal: &Path) -> Result<String, String> {
    let _lock = backup_lock(root)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let before = managed_backups(root)?;
    let mut next = before.first().map_or(stamp, |(old, _)| stamp.max(old + 1));
    while root
        .join(format!("backup-{next}"))
        .symlink_metadata()
        .is_ok()
    {
        next += 1;
    }
    let id = format!("backup-{next}");
    let dir = root.join(&id);
    let stage = tempfile::Builder::new()
        .prefix(".pending-backup-")
        .tempdir_in(root)
        .map_err(|e| e.to_string())?;
    snapshot(stage.path(), data)?;
    if journal.exists() {
        let db = rusqlite::Connection::open_with_flags(
            journal,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(|e| e.to_string())?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(|e| e.to_string())?;
        db.execute(
            "VACUUM INTO ?1",
            [stage
                .path()
                .join("operations.sqlite")
                .to_string_lossy()
                .as_ref()],
        )
        .map_err(|e| e.to_string())?;
    }
    fs::write(stage.path().join("version.txt"), env!("CARGO_PKG_VERSION"))
        .map_err(|e| e.to_string())?;
    for name in ["version.txt", "operations.sqlite"] {
        let path = stage.path().join(name);
        if path.exists() {
            fs::OpenOptions::new()
                .read(true)
                .write(cfg!(target_os = "windows"))
                .open(path)
                .and_then(|file| file.sync_all())
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(unix)]
    fs::File::open(stage.path())
        .and_then(|file| file.sync_all())
        .map_err(|e| e.to_string())?;
    fs::rename(stage.path(), &dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|file| file.sync_all())
        .map_err(|e| e.to_string())?;
    prune_backups(before, &dir)?;
    Ok(id)
}
pub(crate) fn backup(data: &str) -> Result<String, String> {
    publish_backup(
        &backup_root()?,
        data,
        &crate::paths::app_data_dir()?.join("recovery/operations.sqlite"),
    )
}
pub(super) fn saved_path(id: &str) -> Result<PathBuf, String> {
    if backup_id(id).is_none() {
        return Err("Invalid backup".into());
    }
    let dir = backup_root()?.join(id);
    if dir.is_symlink() {
        return Err("Invalid backup path".into());
    }
    Ok(dir)
}

pub(super) fn list() -> Result<Value, String> {
    let items: Vec<_> = managed_backups(&backup_root()?)?.into_iter().map(|(_, path)| {
                json!({"id":path.file_name().unwrap_or_default().to_string_lossy(),"version":fs::read_to_string(path.join("version.txt")).unwrap_or_default()})
            }).collect();
    Ok(json!(items))
}

pub(super) fn read(id: &str) -> Result<Value, String> {
    load_snapshot(&saved_path(id)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_backups_keep_one_and_preserve_it_on_failed_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let db_dir = tempfile::tempdir().unwrap();
        let journal = db_dir.path().join("journal.sqlite");
        let conn = rusqlite::Connection::open(&journal).unwrap();
        conn.execute_batch("CREATE TABLE journal (id INTEGER); INSERT INTO journal VALUES (42);")
            .unwrap();
        let unrelated = root.path().join("backup-1");
        fs::create_dir(&unrelated).unwrap();
        fs::write(unrelated.join("personal.txt"), "do not delete").unwrap();
        let data = r#"{"schema":1,"prefs":{"draft":"preserve"},"attachments":[]}"#;
        let id = publish_backup(root.path(), data, &journal).unwrap();
        assert!(publish_backup(root.path(), "{}", &journal).is_err());
        let bad_journal = db_dir.path().join("corrupt.sqlite");
        fs::write(&bad_journal, b"not sqlite").unwrap();
        assert!(publish_backup(root.path(), data, &bad_journal).is_err());
        assert_eq!(managed_backups(root.path()).unwrap().len(), 1);
        assert!(root.path().join(&id).is_dir());
        let next = publish_backup(root.path(), data, &journal).unwrap();
        assert_ne!(id, next);
        assert!(!root.path().join(id).exists() && unrelated.is_dir());
        let candidates = managed_backups(root.path()).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(
            load_snapshot(&candidates[0].1).unwrap()["prefs"]["draft"],
            "preserve"
        );
        let saved = rusqlite::Connection::open(candidates[0].1.join("operations.sqlite")).unwrap();
        assert_eq!(
            saved
                .query_row("SELECT id FROM journal", [], |row| row.get::<_, i32>(0))
                .unwrap(),
            42
        );
    }

    #[test]
    fn backup_is_complete_or_absent_and_rejects_invalid_payload() {
        let p = std::env::temp_dir().join(format!(
            "arvela-backup-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert!(snapshot(&p, "{}").is_err());
        assert!(!p.exists());
        let body = r#"{"schema":1,"prefs":{"drafts":{"s":"keep me"}},"attachments":[]}"#;
        snapshot(&p, body).unwrap();
        assert_eq!(fs::read_to_string(p.join("data.json")).unwrap(), body);
        assert!(!p.join("data.partial").exists());
        fs::remove_dir_all(p).unwrap();
    }
}
