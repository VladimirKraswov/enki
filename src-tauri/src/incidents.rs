//! Local minute buckets. No strings from the failing service are persisted.
use rusqlite::Connection;
use std::{
    collections::BTreeMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
const CODES: &[&str] = &[
    "ui.error",
    "ui.rejection",
    "stream.failure",
    "hub.failure",
    "hub.local_path",
    "hub.timeout",
    "hub.network",
    "hub.tls",
    "hub.http4xx",
    "hub.http5xx",
    "hub.interrupted",
    "task.failure",
    "task.verification",
    "tool.failure",
    "model.retry",
    "voice.capture",
    "voice.empty",
    "voice.queue",
    "voice.seam",
    "voice.asr",
    "runtime.start",
];
const LIMIT: i64 = 4096;
fn append(db: &mut Connection, minute: i64, counts: BTreeMap<String, u16>) -> rusqlite::Result<()> {
    db.busy_timeout(std::time::Duration::from_millis(100))?;
    db.execute_batch("PRAGMA max_page_count=512; CREATE TABLE IF NOT EXISTS incidents(minute INTEGER,code TEXT,count INTEGER,PRIMARY KEY(minute,code)) WITHOUT ROWID;")?;
    let tx = db.transaction()?;
    tx.execute(
        "DELETE FROM incidents WHERE minute < ? OR minute > ?",
        [minute - 7 * 1440, minute],
    )?;
    for (code, n) in counts {
        if n > 0 && CODES.contains(&code.as_str()) {
            tx.execute("INSERT INTO incidents VALUES(?,?,?) ON CONFLICT(minute,code) DO UPDATE SET count=min(count+excluded.count,2147483647)",rusqlite::params![minute,code,n])?;
        }
    }
    tx.execute("DELETE FROM incidents WHERE (minute,code) IN (SELECT minute,code FROM incidents ORDER BY minute,code LIMIT max(0,(SELECT count(*) FROM incidents)-?))",[LIMIT])?;
    tx.commit()
}
fn save(root: &Path, counts: BTreeMap<String, u16>) {
    let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return;
    };
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
        | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
        | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if let Ok(mut db) = Connection::open_with_flags(root.join("incidents.sqlite"), flags) {
        let _ = append(&mut db, (now.as_secs() / 60) as i64, counts);
    }
}
pub fn startup_failure() {
    if let Ok(root) = crate::paths::app_data_dir() {
        save(&root, BTreeMap::from([("runtime.start".into(), 1)]));
    }
}
#[tauri::command]
pub async fn record_incidents(window: tauri::WebviewWindow, counts: BTreeMap<String, u16>) {
    if window.label() != "main"
        || counts.len() > CODES.len()
        || counts.contains_key("runtime.start")
    {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Ok(root) = crate::paths::app_data_dir() {
            save(&root, counts);
        }
    })
    .await;
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saves_and_reopens_in_isolated_profile() {
        let root = tempfile::tempdir().unwrap();
        for _ in 0..2 {
            save(
                root.path(),
                BTreeMap::from([("task.verification".into(), 3)]),
            );
        }
        let file = root.path().join("incidents.sqlite");
        assert!(file.metadata().unwrap().len() <= 2 * 1024 * 1024);
        let db = Connection::open(file).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT sum(count) FROM incidents WHERE code='task.verification'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            6
        );
    }
    #[test]
    fn aggregates_filters_and_rotates() {
        let mut db = Connection::open_in_memory().unwrap();
        for _ in 0..2 {
            append(
                &mut db,
                1,
                BTreeMap::from([("voice.empty".into(), 3), ("secret".into(), 1)]),
            )
            .unwrap();
        }
        let stats = |db: &Connection| {
            db.query_row("SELECT count(*),sum(count) FROM incidents", [], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .unwrap()
        };
        assert_eq!(stats(&db), (1, 6));
        for i in 2..330 {
            append(
                &mut db,
                i,
                CODES.iter().map(|s| (s.to_string(), 1)).collect(),
            )
            .unwrap();
        }
        assert_eq!(stats(&db), (LIMIT, LIMIT));
        append(&mut db, 20000, BTreeMap::from([("task.failure".into(), 1)])).unwrap();
        assert_eq!(stats(&db), (1, 1));
    }
}
