//! Original ZIP bytes, stored privately for either agent's own file tools.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read, Seek},
    sync::Mutex,
    time::{Duration, Instant},
};
use std::{fs, io::Write, path::Path};
use tauri::State;
use tauri_plugin_fs::FsExt;

const MAX_BYTES: usize = 50 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveReference {
    version: u8,
    name: String,
    path: String,
    url: String,
    size: usize,
    sha256: String,
    remote: bool,
}

pub(crate) fn validate_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
}
fn validate_zip(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 4
        || bytes.len() > MAX_BYTES
        || ![b"PK\x03\x04", b"PK\x05\x06"]
            .iter()
            .any(|magic| bytes.starts_with(*magic))
    {
        return Err("Нужен ZIP-архив размером до 50 МБ.".into());
    }
    Ok(())
}
fn save_local(root: &Path, id: &str, mut bytes: impl Read) -> Result<String, String> {
    if !validate_id(id) {
        return Err("Некорректный идентификатор вложения.".into());
    }
    if fs::symlink_metadata(root).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("Каталог вложений не должен быть ссылкой.".into());
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let directory = root.join(id);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&directory).map_err(|e| e.to_string())?;
    let file = directory.join("archive.zip");
    let mut write = || -> std::io::Result<()> {
        let mut staged = tempfile::NamedTempFile::new_in(&directory)?;
        std::io::copy(&mut bytes, staged.as_file_mut())?;
        staged.as_file().sync_all()?;
        staged.persist_noclobber(&file)?;
        Ok(())
    };
    if let Err(e) = write() {
        let _ = fs::remove_dir(&directory);
        return Err(e.to_string());
    }
    Ok(fs::canonicalize(file)
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned())
}

fn owned_archive(root: &Path, id: &str, expected_url: &str) -> Result<std::path::PathBuf, String> {
    if !validate_id(id) {
        return Err("Некорректный идентификатор вложения.".into());
    }
    let directory = root.join(id);
    let file = directory.join("archive.zip");
    for path in [root, directory.as_path(), file.as_path()] {
        if fs::symlink_metadata(path)
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
        {
            return Err("Архив не должен быть ссылкой.".into());
        }
    }
    let metadata = fs::metadata(&file).map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_BYTES as u64 {
        return Err("Архив недоступен.".into());
    }
    let file = fs::canonicalize(file).map_err(|e| e.to_string())?;
    if url::Url::from_file_path(&file)
        .map_err(|_| "Некорректный путь.")?
        .as_str()
        != expected_url
    {
        return Err("Архив находится на другом устройстве.".into());
    }
    Ok(file)
}

/// Authorize only the recorded app-owned ZIP for a gallery click, including after restart.
#[tauri::command]
pub fn archive_access(
    app: tauri::AppHandle,
    id: String,
    expected_url: String,
) -> Result<String, String> {
    let file = owned_archive(
        &crate::paths::app_data_dir()?.join("attachments"),
        &id,
        &expected_url,
    )?;
    app.fs_scope()
        .allow_file(&file)
        .map_err(|e| e.to_string())?;
    Ok(file.to_string_lossy().into_owned())
}

struct Upload {
    file: fs::File,
    size: usize,
    hash: Sha256,
    touched: Instant,
}
#[derive(Default)]
pub struct Uploads(Mutex<HashMap<String, Upload>>);
impl Uploads {
    fn append(&self, id: &str, offset: usize, bytes: &[u8]) -> Result<(), String> {
        if !validate_id(id)
            || bytes.is_empty()
            || bytes.len() > 2 * 1024 * 1024
            || offset > MAX_BYTES - bytes.len()
        {
            return Err("Некорректная часть архива.".into());
        }
        let mut map = self.0.lock().map_err(|e| e.to_string())?;
        map.retain(|_, v| v.touched.elapsed() < Duration::from_secs(300));
        if offset == 0 {
            validate_zip(bytes)?;
            if map.len() >= 4 || map.contains_key(id) {
                return Err("Передача архива уже выполняется.".into());
            }
            map.insert(
                id.into(),
                Upload {
                    file: tempfile::tempfile().map_err(|e| e.to_string())?,
                    size: 0,
                    hash: Sha256::new(),
                    touched: Instant::now(),
                },
            );
        }
        let up = map
            .get_mut(id)
            .filter(|u| u.size == offset)
            .ok_or("Нарушен порядок частей архива.")?;
        if let Err(e) = up.file.write_all(bytes) {
            map.remove(id);
            return Err(e.to_string());
        }
        up.hash.update(bytes);
        up.size += bytes.len();
        up.touched = Instant::now();
        Ok(())
    }
}
#[tauri::command]
pub async fn archive_chunk(
    request: tauri::ipc::Request<'_>,
    uploads: State<'_, Uploads>,
) -> Result<(), String> {
    let headers = request.headers();
    let id = headers
        .get("x-archive-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("Нет идентификатора архива.")?;
    let offset = headers
        .get("x-archive-offset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("Нет смещения архива.")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Нужны бинарные данные.".into());
    };
    uploads.append(id, offset, bytes)
}
#[tauri::command]
pub fn archive_discard(id: String, uploads: State<'_, Uploads>) -> Result<(), String> {
    uploads.0.lock().map_err(|e| e.to_string())?.remove(&id);
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveMeta {
    id: String,
    name: String,
    size: usize,
    server_home: String,
    ssh_target: Option<String>,
    endpoint: String,
}
#[tauri::command]
pub async fn stage_archive(
    meta: ArchiveMeta,
    uploads: State<'_, Uploads>,
    hosts: State<'_, crate::hosts::Hosts>,
) -> Result<ArchiveReference, String> {
    let ArchiveMeta {
        id,
        name,
        size,
        server_home,
        ssh_target,
        endpoint,
    } = meta;
    if !validate_id(&id)
        || name.len() > 1024
        || name.chars().any(char::is_control)
        || !name.to_lowercase().ends_with(".zip")
        || !(4..=MAX_BYTES).contains(&size)
    {
        return Err("Некорректное ZIP-вложение.".into());
    }
    let mut upload = uploads
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&id)
        .filter(|u| u.size == size)
        .ok_or("Архив передан не полностью.")?;
    let handles = hosts.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        upload.file.rewind().map_err(|e|e.to_string())?;
        let remote = ssh_target.is_some();
        let path = if let Some(target) = ssh_target {
            crate::hosts::upload_archive(&handles, &target, &endpoint, &id, upload.file, size)?
        } else {
            let home = crate::paths::user_home()?;
            if fs::canonicalize(home).map_err(|e| e.to_string())? != fs::canonicalize(server_home).map_err(|e| e.to_string())? {
                return Err("Сервер находится на другой машине. Подключитесь через SSH для передачи архива.".into());
            }
            save_local(&crate::paths::app_data_dir()?.join("attachments"), &id, upload.file)?
        };
        let url = if remote {
            let mut url = url::Url::parse("file:///").map_err(|e| e.to_string())?;
            url.set_path(&path); url
        } else { url::Url::from_file_path(&path).map_err(|_| "Некорректный путь вложения.")? };
        Ok(ArchiveReference { version: 1, name, path, url: url.to_string(), size,
            sha256: format!("{:x}", upload.hash.finalize()), remote })
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_is_preserved_without_extraction_or_overwriting() {
        let root = std::env::temp_dir().join(format!("arvela-archive-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let bytes = include_bytes!("../../test/fixtures/source-archive.zip");
        validate_zip(bytes).unwrap();
        let path = save_local(&root, id, bytes.as_slice()).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!root.join(id).join("src/example.ts").exists());
        let url = url::Url::from_file_path(&path).unwrap().to_string();
        assert_eq!(owned_archive(&root, id, &url).unwrap(), Path::new(&path));
        assert!(owned_archive(&root, id, "file:///etc/passwd").is_err());
        assert!(save_local(&root, id, b"other bytes".as_slice()).is_err());
        assert!(save_local(&root, "../../outside", bytes.as_slice()).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn ordered_chunks_preserve_digest_and_reject_replay() {
        let uploads = Uploads::default();
        let id = "12345678-1234-1234-1234-123456789abc";
        uploads.append(id, 0, b"PK\x03\x04").unwrap();
        assert!(uploads.append(id, 0, b"PK\x03\x04").is_err());
        assert!(uploads.append(id, 3, b"bad").is_err());
        uploads.append(id, 4, b"payload").unwrap();
        let mut u = uploads.0.lock().unwrap().remove(id).unwrap();
        u.file.rewind().unwrap();
        let mut buf = Vec::new();
        u.file.read_to_end(&mut buf).unwrap();
        assert_eq!(buf, b"PK\x03\x04payload");
        assert_eq!(u.hash.finalize(), Sha256::digest(&buf));
    }
    #[test]
    fn refuses_non_zip_and_linked_archive_storage() {
        assert!(validate_zip(b"not a zip").is_err());
        #[cfg(unix)]
        {
            let root =
                std::env::temp_dir().join(format!("arvela-archive-link-{}", std::process::id()));
            std::os::unix::fs::symlink(std::env::temp_dir(), &root).unwrap();
            assert!(save_local(
                &root,
                "12345678-1234-1234-1234-123456789abc",
                b"PK\x05\x06data".as_slice()
            )
            .is_err());
            fs::remove_file(root).unwrap();
        }
    }
}
