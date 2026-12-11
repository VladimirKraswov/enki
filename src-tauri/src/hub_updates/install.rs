//! A copy of the current executable applies a verified prepared release only
//! after the parent exits. The plan is private, bounded and hash-bound.
use super::{atomic, packet, read_json, root};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    artifact: PathBuf,
    target: PathBuf,
    version: String,
    hash: String,
    parent: u32,
}
fn tree_hash(path: &Path) -> Result<String, String> {
    fn walk(root: &Path, p: &Path, out: &mut Vec<u8>) -> Result<(), String> {
        let meta = fs::symlink_metadata(p).map_err(|e| e.to_string())?;
        let name = p
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if meta.file_type().is_symlink() {
            out.extend_from_slice(
                format!(
                    "{name}\0link:{}\n",
                    fs::read_link(p).map_err(|e| e.to_string())?.display()
                )
                .as_bytes(),
            );
        } else if meta.is_dir() {
            let mut items = fs::read_dir(p)
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .map(|e| e.path())
                .collect::<Vec<_>>();
            items.sort();
            for f in items {
                walk(root, &f, out)?;
            }
        } else {
            use sha2::{Digest, Sha256};
            use std::io::Read;
            let mut h = Sha256::new();
            let mut f = fs::File::open(p).map_err(|e| e.to_string())?;
            let mut buffer = [0u8; 65536];
            loop {
                let n = f.read(&mut buffer).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                h.update(&buffer[..n]);
            }
            out.extend_from_slice(format!("{name}\0{:x}\n", h.finalize()).as_bytes());
        }
        Ok(())
    }
    let mut out = vec![];
    walk(path, path, &mut out)?;
    Ok(packet::digest(&out))
}
impl Plan {
    pub fn create(artifact: &Path, version: &str) -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        let target = exe
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .filter(|p| p.extension().is_some_and(|e| e == "app"))
            .ok_or("Обновление доступно только установленному приложению .app")?
            .to_path_buf();
        #[cfg(not(target_os = "macos"))]
        let target = std::env::var_os("APPIMAGE")
            .map(PathBuf::from)
            .unwrap_or(exe);
        #[cfg(target_os = "macos")]
        target_writeness(&target, &probe_writable)?;
        Ok(Self {
            artifact: artifact.into(),
            target,
            version: version.into(),
            hash: tree_hash(artifact)?,
            parent: std::process::id(),
        })
    }
}
pub fn launch(plan: Plan) -> Result<(), String> {
    if tree_hash(&plan.artifact)? != plan.hash {
        return Err("Подготовленный пакет изменился. Повторите подготовку.".into());
    }
    let dir = root()?.join(format!("apply-{}", std::process::id()));
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    crate::updates::private(&dir)?;
    let helper = dir.join(if cfg!(windows) { "apply.exe" } else { "apply" });
    fs::copy(std::env::current_exe().map_err(|e| e.to_string())?, &helper)
        .map_err(|e| e.to_string())?;
    let file = dir.join("plan.json");
    atomic(&file, &plan)?;
    let log = fs::File::create(dir.join("install.log")).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(helper);
    cmd.arg("--apply-update")
        .arg(file)
        .stdin(Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    crate::process::hide_console(&mut cmd);
    crate::process::own_process_group(&mut cmd);
    cmd.spawn()
        .map_err(|e| format!("Не запущен установщик: {e}"))?;
    Ok(())
}

/// The installed Mac bundle keeps exactly one rollback copy. Older releases
/// used PID-suffixed names; once the current bundle has started successfully,
/// retire those obsolete copies and leave the canonical rollback untouched.
#[cfg(target_os = "macos")]
pub fn cleanup_legacy_previous() -> Result<usize, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or("Enki application bundle not found")?;
    let parent = bundle.parent().ok_or("Application parent not found")?;
    let mut candidates = Vec::new();
    for entry in fs::read_dir(parent).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_name().to_str().is_some_and(legacy_previous_name) {
            candidates.push(entry.path());
        }
    }
    if candidates.is_empty() {
        return Ok(0);
    }
    let backup = previous_status()?;
    if backup["available"] != true {
        return Ok(0);
    }
    let record: serde_json::Value = read_json(&root()?.join("previous-app.json"))?;
    let rollback = PathBuf::from(record["path"].as_str().ok_or("Invalid rollback path")?);
    let expected = record["hash"].as_str().ok_or("Invalid rollback hash")?;
    if tree_hash(&rollback)? != expected {
        return Err(
            "Не удаляю старые копии: единственная резервная версия не прошла проверку".into(),
        );
    }
    // Some capability helpers may still be executing from a legacy bundle
    // while the new desktop/runtime is starting. A failed process listing is
    // deliberately fatal to cleanup: retain the old files rather than risk
    // unlinking code an Enki-owned process is still using.
    let processes = Command::new("/bin/ps")
        .args(["-axo", "command="])
        .output()
        .map_err(|e| format!("Could not inspect processes before legacy bundle cleanup: {e}"))?;
    if !processes.status.success() {
        return Err("Could not inspect processes before legacy bundle cleanup".into());
    }
    let processes = String::from_utf8_lossy(&processes.stdout);
    let mut removed = 0;
    for path in candidates {
        if process_listing_references_bundle(&processes, &path) {
            eprintln!(
                "Keeping legacy Enki bundle while a process still references it: {}",
                path.display()
            );
            continue;
        }
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if metadata.file_type().is_dir() {
            fs::remove_dir_all(path).map_err(|e| e.to_string())?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(target_os = "macos")]
fn legacy_previous_name(name: &str) -> bool {
    name.strip_prefix(".Enki-previous-")
        .and_then(|n| n.strip_suffix(".app"))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(target_os = "macos")]
fn process_listing_references_bundle(listing: &str, bundle: &Path) -> bool {
    let prefix = format!("{}/", bundle.display());
    listing.lines().any(|line| line.contains(&prefix))
}

/// Current application backup metadata for the one-click rollback UI.
#[cfg(target_os = "macos")]
pub fn previous_status() -> Result<serde_json::Value, String> {
    let record = root()?.join("previous-app.json");
    if !record.is_file() || record.is_symlink() {
        return Ok(serde_json::json!({"available":false}));
    }
    let value: serde_json::Value = read_json(&record)?;
    let path = value["path"].as_str().map(PathBuf::from);
    let version = value["version"].as_str().unwrap_or_default();
    let hash = value["hash"].as_str().unwrap_or_default();
    let Some(path) = path else {
        return Ok(serde_json::json!({"available":false}));
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let current = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or("Enki application bundle not found")?;
    let valid_name = path.file_name().is_some_and(|n| n == ".Enki-previous.app");
    if !valid_name
        || path.parent() != current.parent()
        || path.is_symlink()
        || !path.is_dir()
        || !packet::hash_ok(hash)
        || semver::Version::parse(version).is_err()
    {
        return Ok(
            serde_json::json!({"available":false,"error":"Резервная копия отсутствует или имеет некорректную запись."}),
        );
    }
    Ok(serde_json::json!({"available":true,"version":version,"createdAt":value["createdAt"]}))
}

#[cfg(target_os = "macos")]
pub fn delete_previous() -> Result<(), String> {
    let record = root()?.join("previous-app.json");
    let value: serde_json::Value = read_json(&record)?;
    let path = PathBuf::from(value["path"].as_str().ok_or("Invalid backup record")?);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let current = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or("Enki application bundle not found")?;
    if path.file_name().is_none_or(|n| n != ".Enki-previous.app")
        || path.parent() != current.parent()
        || path.is_symlink()
    {
        return Err("Путь резервной копии не прошёл проверку".into());
    }
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_dir() => {
            fs::remove_dir_all(path).map_err(|e| e.to_string())?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err("Тип резервной копии не прошёл проверку".into()),
    }
    fs::remove_file(record).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub fn rollback_plan() -> Result<Plan, String> {
    let status = previous_status()?;
    if status["available"] != true {
        return Err("Проверенная резервная копия не найдена".into());
    }
    let record: serde_json::Value = read_json(&root()?.join("previous-app.json"))?;
    let source = PathBuf::from(record["path"].as_str().ok_or("Invalid backup record")?);
    let hash = record["hash"].as_str().ok_or("Invalid backup hash")?;
    let version = record["version"].as_str().ok_or("Invalid backup version")?;
    // Цель проверяется до долгого копирования: с read-only тома откат всё
    // равно не установится, а копия уже займёт гигабайты.
    let target = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or("Enki application bundle not found")?
        .to_path_buf();
    target_writeness(&target, &probe_writable)?;
    let dir = root()?.join(format!("build-{hash}"));
    if fs::symlink_metadata(&dir).is_ok() {
        return Err("Каталог отката уже существует; повторите после очистки подготовки".into());
    }
    let attempt = dir.join(format!("attempt-rollback-{}", std::process::id()));
    fs::create_dir_all(&attempt).map_err(|e| e.to_string())?;
    crate::updates::private(&dir)?;
    crate::updates::private(&attempt)?;
    let artifact = attempt.join("Enki.app");
    let status = Command::new("/usr/bin/ditto")
        .arg(&source)
        .arg(&artifact)
        .stdin(Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() || tree_hash(&artifact)? != hash {
        let _ = fs::remove_dir_all(&dir);
        return Err("Резервную копию не удалось проверить при подготовке отката".into());
    }
    Ok(Plan {
        artifact,
        target,
        version: version.into(),
        hash: hash.into(),
        parent: std::process::id(),
    })
}
// On Unix a finished helper can unlink its own executable. Keep the log and
// plan for diagnosis; never remove the directory or another executable.
#[cfg(unix)]
fn retire_own_helper(base: &Path, plan: &Path, parent: u32, exe: &Path) -> std::io::Result<()> {
    let dir = base.join(format!("apply-{parent}"));
    if plan == dir.join("plan.json") && exe == dir.join("apply") && !dir.is_symlink() {
        fs::remove_file(exe)?;
    }
    Ok(())
}
pub fn cli() -> Result<(), String> {
    let file = PathBuf::from(std::env::args_os().nth(2).ok_or("Missing update plan")?);
    let base = fs::canonicalize(root()?).map_err(|e| e.to_string())?;
    let file = fs::canonicalize(file).map_err(|e| e.to_string())?;
    if !file.starts_with(&base) || file.file_name().is_none_or(|n| n != "plan.json") {
        return Err("Invalid private update plan".into());
    }
    let plan: Plan = read_json(&file)?;
    let applied = apply(&plan);
    // The receipt is diagnostics: its failure is reported but never blocks
    // reopening, and it never claims a rollback that did not happen.
    let recorded = atomic(
        &base.join("last-install.json"),
        &applied.receipt(&plan.version),
    );
    if let Some(e) = applied.error() {
        eprintln!("{e}");
    }
    if let Err(e) = &recorded {
        eprintln!("last-install.json: {e}");
    }
    // Reopen the application that actually exists after this phase.
    reopen(applied.reopen_path(&plan.target))?;
    if applied.installed() {
        #[cfg(unix)]
        if let Ok(exe) = std::env::current_exe() {
            if let Err(e) = retire_own_helper(&base, &file, plan.parent, &exe) {
                eprintln!("Cannot retire completed update helper: {e}");
            }
        }
        if let Some(build) = plan.artifact.ancestors().find(|p| {
            p.parent() == Some(base.as_path())
                && p.file_name().is_some_and(|n| {
                    n.to_string_lossy()
                        .strip_prefix("build-")
                        .is_some_and(packet::hash_ok)
                })
        }) {
            let _ = fs::remove_dir_all(build);
        }
    }
    match applied {
        Applied::Committed { .. } => Ok(()),
        Applied::NotCommitted(e) | Applied::Interrupted { error: e, .. } => Err(e),
    }
}

/// Where an application replacement ended. Only `Committed` means the new
/// bundle is installed; recovery reopens the bundle that actually exists.
#[derive(Debug, PartialEq, Eq)]
// `Interrupted` arises only from the macOS bundle rename sequence.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) enum Applied {
    /// Nothing was replaced; the installed application is untouched at its path.
    NotCommitted(String),
    /// The old bundle was moved aside and could not be put back: it is intact at
    /// `previous`, which is what must be reopened. The new bundle is not installed.
    Interrupted { previous: PathBuf, error: String },
    /// The new bundle is installed at `destination`; the old one is retained at
    /// `previous` (macOS). `warning`: bookkeeping AFTER the commit failed.
    Committed {
        destination: PathBuf,
        previous: Option<PathBuf>,
        warning: Option<String>,
    },
}
impl Applied {
    fn installed(&self) -> bool {
        matches!(self, Self::Committed { .. })
    }
    fn error(&self) -> Option<&str> {
        match self {
            Self::NotCommitted(e) | Self::Interrupted { error: e, .. } => Some(e.as_str()),
            Self::Committed { warning, .. } => warning.as_deref(),
        }
    }
    fn reopen_path<'a>(&'a self, target: &'a Path) -> &'a Path {
        match self {
            Self::NotCommitted(_) => target,
            Self::Interrupted { previous, .. } => previous,
            Self::Committed { destination, .. } => destination,
        }
    }
    fn receipt(&self, version: &str) -> serde_json::Value {
        let (phase, previous) = match self {
            Self::NotCommitted(_) => ("not_committed", None),
            Self::Interrupted { previous, .. } => ("interrupted", Some(previous)),
            Self::Committed { previous, .. } => ("committed", previous.as_ref()),
        };
        // `ts` is what lets a restarting app recognise its own just-committed
        // install and explain the restart; without it a receipt is only
        // forensics. A clock jump (NTP step) can make it implausible — the
        // consumer must treat a future or stale stamp as "not fresh".
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        serde_json::json!({"version": version, "installed": self.installed(), "phase": phase,
            "error": self.error(), "previous": previous, "ts": ts})
    }
}

/// Filesystem steps of a macOS bundle replacement (injectable for fault tests).
#[cfg(any(target_os = "macos", test))]
pub(crate) trait BundleOps {
    fn copy(&mut self, from: &Path, to: &Path) -> Result<(), String>;
    fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()>;
    fn record_previous(&mut self, previous: &Path) -> Result<(), String>;
}

/// copy → retire the older rollback → target→previous → staging→destination
/// (the commit) → previous record. The just-installed bundle remains the only
/// rollback copy.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn replace_bundle(
    ops: &mut impl BundleOps,
    artifact: &Path,
    target: &Path,
    destination: &Path,
    staging: &Path,
    previous: &Path,
) -> Applied {
    if let Err(e) = ops.copy(artifact, staging) {
        let _ = fs::remove_dir_all(staging);
        return Applied::NotCommitted(e);
    }
    // Keep exactly one rollback: after the new bundle is safely staged, retire
    // the older backup before moving the currently running version into place.
    match fs::symlink_metadata(previous) {
        Ok(meta) if meta.file_type().is_dir() => {
            if let Err(e) = fs::remove_dir_all(previous) {
                let _ = fs::remove_dir_all(staging);
                return Applied::NotCommitted(format!(
                    "Не удалось заменить прежнюю резервную копию: {e}"
                ));
            }
        }
        Ok(_) => {
            let _ = fs::remove_dir_all(staging);
            return Applied::NotCommitted("Резервная копия имеет небезопасный тип".into());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            let _ = fs::remove_dir_all(staging);
            return Applied::NotCommitted(e.to_string());
        }
    }
    if let Err(e) = ops.rename(target, previous) {
        let _ = fs::remove_dir_all(staging);
        return Applied::NotCommitted(format!("Нет права заменить приложение: {e}"));
    }
    if let Err(e) = ops.rename(staging, destination) {
        return match ops.rename(previous, target) {
            Ok(()) => {
                let _ = fs::remove_dir_all(staging);
                Applied::NotCommitted(format!(
                    "Новая версия не установлена: {e}. Прежнее приложение возвращено на место."
                ))
            }
            Err(restore) => Applied::Interrupted {
                previous: previous.into(),
                error: format!(
                    "Новая версия не установлена ({e}), и прежнее приложение не удалось вернуть на место ({restore}). Оно сохранено без изменений: {}",
                    previous.display()
                ),
            },
        };
    }
    // Committed. The previous bundle is the single rollback exposed in Settings.
    let warning = ops.record_previous(previous).err().map(|e| {
        format!(
            "Новая версия установлена, но запись о прежней версии не сохранена: {e}. Прежняя версия лежит в {}",
            previous.display()
        )
    });
    Applied::Committed {
        destination: destination.into(),
        previous: Some(previous.into()),
        warning,
    }
}

#[cfg(target_os = "macos")]
struct SystemBundle;
#[cfg(target_os = "macos")]
impl BundleOps for SystemBundle {
    fn copy(&mut self, from: &Path, to: &Path) -> Result<(), String> {
        require_space(to.parent().unwrap_or(to), from)?;
        let mut copy = Command::new("/usr/bin/ditto");
        copy.arg(from).arg(to);
        match successful(&mut copy, Duration::from_secs(120)) {
            Ok(()) => Ok(()),
            Err(ditto_error) => {
                // ditto refuses for reasons it will not spell out. A direct
                // recursive copy either succeeds or names the exact file.
                let _ = fs::remove_dir_all(to);
                copy_tree(from, to).map_err(|fallback| {
                    format!("{ditto_error} Резервное копирование тоже не удалось: {fallback}")
                })
            }
        }
    }
    fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
        fs::rename(from, to)
    }
    fn record_previous(&mut self, previous: &Path) -> Result<(), String> {
        let version = bundle_version(previous)?;
        let hash = tree_hash(previous)?;
        atomic(
            &root()?.join("previous-app.json"),
            &serde_json::json!({ "path": previous, "version": version, "hash": hash,
                "createdAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                    .map_err(|e| e.to_string())?.as_millis() }),
        )
    }
}
/// Bytes available on the volume that holds `path`.
/// Приложение иногда запускают прямо со смонтированного образа диска: тогда
/// цель установки — read-only том, установщик умирает с кодом 1, а владелец
/// видит «Установщик завершился с кодом Some(1)». Права каталога о томе ничего
/// не говорят, поэтому проверяется фактическая запись пробником.
#[cfg(any(target_os = "macos", test))]
fn target_writeness(
    target: &Path,
    probe: &dyn Fn(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let Some(dir) = target.parent() else {
        return Ok(());
    };
    match probe(dir) {
        Ok(()) => Ok(()),
        Err(e) => Err(format!(
            "Обновление не может заменить {}: том недоступен для записи ({}). Если Enki запущен с образа диска (например из /Volumes/...), перенесите Enki.app в /Applications и запускайте его оттуда.",
            target.display(),
            e
        )),
    }
}

#[cfg(any(target_os = "macos", test))]
fn probe_writable(dir: &Path) -> std::io::Result<()> {
    use std::io::Write;
    let probe = dir.join(format!(".enki-update-probe-{}", std::process::id()));
    let mut file = fs::File::create(&probe)?;
    file.write_all(b"")?;
    drop(file);
    fs::remove_file(&probe)
}

#[cfg(any(target_os = "macos", test))]
fn free_bytes(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut stat) } != 0 {
            return None;
        }
        Some(stat.f_bavail as u64 * stat.f_frsize as u64)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// The install writes the new bundle beside the old one, so the volume needs
/// room for a second copy. Saying this before copying beats "code 1" after.
#[cfg(any(target_os = "macos", test))]
fn require_space(destination_parent: &Path, artifact: &Path) -> Result<(), String> {
    let needed = dir_size(artifact).saturating_add(256 * 1024 * 1024);
    require_bytes(destination_parent, needed)
}

#[cfg(any(target_os = "macos", test))]
fn require_bytes(destination_parent: &Path, needed: u64) -> Result<(), String> {
    let Some(available) = free_bytes(destination_parent) else {
        return Ok(());
    };
    if available < needed {
        return Err(format!(
            "Недостаточно места для обновления: нужно {} МиБ, свободно {} МиБ. Освободите диск и повторите.",
            needed / (1024 * 1024),
            available / (1024 * 1024)
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn dir_size(path: &Path) -> u64 {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(_) => return 0,
    };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    fs::read_dir(path)
        .map(|entries| entries.flatten().map(|entry| dir_size(&entry.path())).sum())
        .unwrap_or(0)
}

/// Recursive copy that keeps symlinks as links and reports the failing path.
#[cfg(any(target_os = "macos", test))]
fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(from).map_err(|e| format!("{}: {e}", from.display()))?;
    if meta.file_type().is_symlink() {
        // Ссылку сохраняем ссылкой только там, где это умеет ОС без особых прав.
        // На Windows резервный путь — копия содержимого, и читать саму ссылку
        // незачем (иначе компилятор rightly ругается на неиспользуемую переменную).
        #[cfg(unix)]
        {
            let target = fs::read_link(from).map_err(|e| format!("{}: {e}", from.display()))?;
            std::os::unix::fs::symlink(&target, to)
                .map_err(|e| format!("{}: {e}", to.display()))?;
        }
        #[cfg(not(unix))]
        fs::copy(from, to).map_err(|e| format!("{}: {e}", to.display()))?;
        return Ok(());
    }
    if meta.is_file() {
        fs::copy(from, to).map_err(|e| format!("{}: {e}", to.display()))?;
        return Ok(());
    }
    fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for entry in fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        copy_tree(&entry.path(), &to.join(entry.file_name()))?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn bundle_version(bundle: &Path) -> Result<String, String> {
    let output = Command::new("/usr/libexec/PlistBuddy")
        .arg("-c")
        .arg("Print :CFBundleShortVersionString")
        .arg(bundle.join("Contents/Info.plist"))
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Не удалось определить версию резервной копии".into());
    }
    let version = String::from_utf8(output.stdout)
        .map_err(|e| e.to_string())?
        .trim()
        .to_owned();
    semver::Version::parse(&version).map_err(|_| "Некорректная версия резервной копии")?;
    Ok(version)
}
fn destination(p: &Plan) -> PathBuf {
    #[cfg(target_os = "macos")]
    if p.artifact.file_name().is_some_and(|n| n == "Enki.app")
        && p.target.file_name().is_some_and(|n| n == "Arvela.app")
    {
        return p.target.with_file_name("Enki.app");
    }
    p.target.clone()
}
fn apply(p: &Plan) -> Applied {
    let checked = (|| -> Result<(fs::File, fs::File), String> {
        semver::Version::parse(&p.version).map_err(|e| e.to_string())?;
        if p.parent == 0 || p.parent == std::process::id() {
            return Err("Invalid parent process".into());
        }
        if !fs::canonicalize(&p.artifact)
            .map_err(|e| e.to_string())?
            .starts_with(fs::canonicalize(root()?).map_err(|e| e.to_string())?)
            || tree_hash(&p.artifact)? != p.hash
        {
            return Err("Собранный пакет изменён".into());
        }
        wait_parent(p.parent)?;
        let lease = super::lease()?;
        let desktop_guard = crate::instance_guard::installer()?;
        if tree_hash(&p.artifact)? != p.hash {
            return Err("Пакет изменён после завершения приложения".into());
        }
        Ok((lease, desktop_guard))
    })();
    let _lease = match checked {
        Ok(lease) => lease,
        Err(e) => return Applied::NotCommitted(e),
    };
    replace(p)
}
#[cfg(target_os = "macos")]
fn replace(p: &Plan) -> Applied {
    if p.target.extension().is_none_or(|e| e != "app") || p.target.is_symlink() {
        return Applied::NotCommitted("Invalid installed application".into());
    }
    let destination = destination(p);
    if destination != p.target && destination.exists() {
        return Applied::NotCommitted(
            "Enki.app уже существует. Установка не изменяла приложения.".into(),
        );
    }
    let staging = p
        .target
        .with_file_name(format!(".Enki-update-{}.app", std::process::id()));
    let previous = p.target.with_file_name(".Enki-previous.app");
    if fs::symlink_metadata(&staging).is_ok() {
        return Applied::NotCommitted("Installation staging already exists".into());
    }
    replace_bundle(
        &mut SystemBundle,
        &p.artifact,
        &p.target,
        &destination,
        &staging,
        &previous,
    )
}
#[cfg(not(target_os = "macos"))]
fn replace(p: &Plan) -> Applied {
    match replace_package(p) {
        Ok(()) => Applied::Committed {
            destination: destination(p),
            previous: None,
            warning: None,
        },
        Err(e) => Applied::NotCommitted(e),
    }
}
#[cfg(not(target_os = "macos"))]
fn replace_package(p: &Plan) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let destination = p.target.parent().ok_or("Missing install directory")?;
        let mut cmd = Command::new(&p.artifact);
        cmd.arg("/S").arg(format!("/D={}", destination.display()));
        successful(&mut cmd, Duration::from_secs(600))?;
    }
    #[cfg(target_os = "linux")]
    {
        if p.artifact.extension().is_some_and(|e| e == "AppImage") {
            replace_appimage(&p.artifact, &p.target, &root()?.join("previous.AppImage"))?;
        } else {
            let deb = p.artifact.extension().is_some_and(|e| e == "deb");
            if !deb && p.artifact.extension().is_none_or(|e| e != "rpm") {
                return Err("Unsupported Linux package".into());
            }
            let mut cmd = Command::new("/usr/bin/pkexec");
            cmd.arg(if deb { "/usr/bin/dpkg" } else { "/usr/bin/rpm" })
                .arg(if deb { "-i" } else { "-U" })
                .arg(&p.artifact);
            successful(&mut cmd, Duration::from_secs(600))?;
        }
    }
    Ok(())
}
/// Copy the new AppImage beside the installed one, keep a private copy of the
/// installed one, then rename over it (the commit). A failure before the
/// commit leaves the installed AppImage untouched and removes only the staging
/// file this call created, so it can never block every later update.
#[cfg(all(unix, any(target_os = "linux", test)))]
fn replace_appimage(artifact: &Path, target: &Path, previous: &Path) -> Result<(), String> {
    let staging = target.with_extension("update-partial");
    if fs::symlink_metadata(&staging).is_ok() {
        return Err("Installation staging already exists".into());
    }
    let result = (|| {
        use std::os::unix::fs::PermissionsExt;
        fs::copy(artifact, &staging).map_err(|e| e.to_string())?;
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
        fs::copy(target, previous).map_err(|e| e.to_string())?;
        fs::rename(&staging, target).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staging);
    }
    result
}
fn successful(cmd: &mut Command, limit: Duration) -> Result<(), String> {
    let out = crate::process::output_with_timeout(cmd, limit, 65536)
        .map_err(|_| "Установщик не запустился или превысил время ожидания")?;
    if out.status.success() {
        Ok(())
    } else {
        // A bare exit code hides every real cause (no space, permission, an
        // antivirus block). The tool's own first line is what the owner needs.
        let detail = String::from_utf8_lossy(&out.stderr)
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(|line| line.trim().chars().take(300).collect::<String>())
            .unwrap_or_default();
        if detail.is_empty() {
            Err(format!(
                "Установщик завершился с кодом {:?}. Предыдущая версия сохранена.",
                out.status.code()
            ))
        } else {
            Err(format!(
                "Установщик завершился с кодом {:?}: {detail}. Предыдущая версия сохранена.",
                out.status.code()
            ))
        }
    }
}
#[cfg(unix)]
fn wait_parent(pid: u32) -> Result<(), String> {
    for _ in 0..600 {
        if unsafe { libc::kill(pid as i32, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("Приложение не завершилось за 60 секунд; установка отменена".into())
}
#[cfg(windows)]
fn wait_parent(pid: u32) -> Result<(), String> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, id: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const ERROR_INVALID_PARAMETER: i32 = 87;
    let handle = unsafe { OpenProcess(0x00100000, 0, pid) };
    if handle.is_null() {
        // No process has this id any more: the parent has already exited. The
        // update lease taken right after this wait is the second guard.
        if std::io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER) {
            return Ok(());
        }
        return Err("Cannot observe parent exit".into());
    }
    let result = unsafe { WaitForSingleObject(handle, 60000) };
    unsafe { CloseHandle(handle) };
    if result == 0 {
        Ok(())
    } else {
        Err("Приложение не завершилось; установка отменена".into())
    }
}
fn reopen(target: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/open");
        c.arg(target);
        c
    };
    #[cfg(not(target_os = "macos"))]
    let mut cmd = Command::new(target);
    crate::process::hide_console(&mut cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_unwritable_install_target_names_the_volume_instead_of_some_1() {
        // Так выглядит запуск с образа диска: цель есть, записи на неё нет.
        let target = PathBuf::from("/Volumes/Enki/Enki.app");
        let refusal = target_writeness(&target, &|_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Read-only file system",
            ))
        })
        .err()
        .unwrap_or_default();
        assert!(refusal.contains("/Volumes/Enki/Enki.app"), "{refusal}");
        assert!(refusal.contains("Read-only file system"), "{refusal}");
        assert!(refusal.contains("/Applications"), "{refusal}");
        assert!(!refusal.contains("Some(1)"), "{refusal}");
        assert!(target_writeness(&target, &|_| Ok(())).is_ok());
    }

    #[test]
    fn the_probe_leaves_nothing_behind_and_fails_on_a_missing_directory() {
        let root = std::env::temp_dir().join(format!("enki-target-probe-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        assert!(probe_writable(&root).is_ok());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        assert!(probe_writable(&root.join("missing")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_failing_tool_reports_its_own_reason_not_only_a_code() {
        // Тот же смысл на обеих ОС: инструмент пишет причину в stderr и выходит с
        // ненулевым кодом. `/bin/sh` существует только в unix, на Windows ту же
        // роль выполняет PowerShell.
        #[cfg(windows)]
        let mut cmd = {
            let mut cmd = Command::new("powershell");
            cmd.args([
                "-NoProfile",
                "-Command",
                "Write-Error 'ditto: C:\\Applications\\.Enki-update.app: No space left on device'; exit 1",
            ]);
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut cmd = Command::new("/bin/sh");
            cmd.args([
                "-c",
                "echo 'ditto: /Applications/.Enki-update.app: No space left on device' >&2; exit 1",
            ]);
            cmd
        };
        let error = successful(&mut cmd, Duration::from_secs(30)).expect_err("must fail");
        assert!(error.contains("No space left on device"), "{error}");
        assert!(error.contains("кодом Some(1)"), "{error}");
        assert!(error.contains("Предыдущая версия сохранена"), "{error}");
    }

    #[test]
    fn the_install_preflights_free_space_and_names_the_numbers() {
        let dir = std::env::temp_dir();
        // A real small artifact on a real volume passes.
        let artifact = dir.join("enki-preflight-probe.txt");
        fs::write(&artifact, b"x").unwrap();
        assert!(require_space(&dir, &artifact).is_ok());
        // Невыполнимое требование падает с обеими цифрами в сообщении — но только
        // там, где свободное место вообще известно. На Windows его измерить нечем,
        // и установка намеренно не блокируется из-за неизвестного тома.
        match require_bytes(&dir, u64::MAX / 4) {
            Err(error) => assert!(error.contains("Недостаточно места"), "{error}"),
            Ok(()) => assert!(
                free_bytes(&dir).is_none(),
                "свободное место известно, но невыполнимое требование прошло"
            ),
        }
        let _ = fs::remove_file(&artifact);
    }

    #[test]
    fn the_fallback_copy_keeps_symlinks_and_files() {
        let root = std::env::temp_dir().join(format!("enki-copy-tree-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let from = root.join("from");
        let to = root.join("to");
        fs::create_dir_all(from.join("Contents/MacOS")).unwrap();
        fs::write(from.join("Contents/Info.plist"), b"<plist/>").unwrap();
        fs::write(from.join("Contents/MacOS/enki"), b"binary").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("MacOS/enki", from.join("Contents/link")).unwrap();
        copy_tree(&from, &to).expect("copy");
        assert_eq!(
            fs::read(to.join("Contents/Info.plist")).unwrap(),
            b"<plist/>"
        );
        assert_eq!(fs::read(to.join("Contents/MacOS/enki")).unwrap(), b"binary");
        #[cfg(unix)]
        assert_eq!(
            fs::read_link(to.join("Contents/link")).unwrap(),
            Path::new("MacOS/enki")
        );
        assert!(dir_size(&to) >= 12);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn renamed_bundle_has_new_destination_without_overwriting_another_name() {
        let p = Plan {
            artifact: "/build/Enki.app".into(),
            target: "/Applications/Arvela.app".into(),
            version: "0.2.83".into(),
            hash: "a".repeat(64),
            parent: 1,
        };
        assert_eq!(destination(&p), Path::new("/Applications/Enki.app"));
        let custom = Plan {
            target: "/Applications/Custom.app".into(),
            ..p.clone()
        };
        assert_eq!(destination(&custom), custom.target);
        let bridge = Plan {
            artifact: "/build/Arvela.app".into(),
            ..p
        };
        assert_eq!(destination(&bridge), bridge.target);
    }
    /// Real renames in an own temporary directory; one chosen step fails.
    struct Faults {
        fail: &'static str,
        renames: usize,
    }
    impl BundleOps for Faults {
        fn copy(&mut self, from: &Path, to: &Path) -> Result<(), String> {
            if self.fail == "copy" {
                fs::create_dir(to).unwrap();
                return Err("copy failed".into());
            }
            fs::create_dir(to).map_err(|e| e.to_string())?;
            fs::copy(from.join("id"), to.join("id")).map_err(|e| e.to_string())?;
            Ok(())
        }
        fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.renames += 1;
            let step = match self.renames {
                1 => "aside",
                2 => "commit",
                _ => "restore",
            };
            if self.fail == step || (self.fail == "commit+restore" && step != "aside") {
                return Err(std::io::Error::other(format!("{step} failed")));
            }
            fs::rename(from, to)
        }
        fn record_previous(&mut self, _previous: &Path) -> Result<(), String> {
            if self.fail == "record" {
                Err("disk full".into())
            } else {
                Ok(())
            }
        }
    }
    type Outcome = (PathBuf, Applied, PathBuf, PathBuf, PathBuf);
    fn bundle(fail: &'static str, rename_destination: bool) -> Outcome {
        let dir = std::env::temp_dir().join(format!(
            "enki-install-{fail}-{rename_destination}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("build/Enki.app")).unwrap();
        fs::write(dir.join("build/Enki.app/id"), b"new").unwrap();
        let name = if rename_destination {
            "Arvela.app"
        } else {
            "Enki.app"
        };
        let target = dir.join(name);
        fs::create_dir(&target).unwrap();
        fs::write(target.join("id"), b"old").unwrap();
        let destination = dir.join("Enki.app");
        let staging = dir.join(".Enki-update-1.app");
        let previous = dir.join(".Enki-previous-1.app");
        let mut ops = Faults { fail, renames: 0 };
        let artifact = dir.join("build/Enki.app");
        let applied = replace_bundle(
            &mut ops,
            &artifact,
            &target,
            &destination,
            &staging,
            &previous,
        );
        (dir, applied, target, destination, previous)
    }
    fn id(path: &Path) -> Option<String> {
        fs::read_to_string(path.join("id")).ok()
    }
    #[test]
    fn every_replacement_phase_is_classified_and_reopens_the_bundle_that_exists() {
        for rename_destination in [false, true] {
            // Before the commit: nothing changed, the installed app reopens.
            for fail in ["copy", "aside", "commit"] {
                let (dir, applied, target, destination, _) = bundle(fail, rename_destination);
                assert!(
                    matches!(applied, Applied::NotCommitted(_)),
                    "{fail}: {applied:?}"
                );
                assert!(!applied.installed());
                assert_eq!(id(&target).as_deref(), Some("old"), "{fail}");
                assert_eq!(applied.reopen_path(&target), target.as_path());
                if rename_destination {
                    assert!(!destination.exists(), "{fail}");
                }
                assert_eq!(applied.receipt("2.0.0")["phase"], "not_committed");
                fs::remove_dir_all(dir).unwrap();
            }
            // Commit failed AND the old bundle could not be put back: it is intact
            // at its hidden path, which is what is reopened; never "rolled back".
            let (dir, applied, target, _, previous) = bundle("commit+restore", rename_destination);
            assert!(
                matches!(&applied, Applied::Interrupted { .. }),
                "{applied:?}"
            );
            assert!(!target.exists());
            assert_eq!(id(&previous).as_deref(), Some("old"));
            assert_eq!(applied.reopen_path(&target), previous.as_path());
            assert_eq!(applied.receipt("2.0.0")["phase"], "interrupted");
            assert_eq!(applied.receipt("2.0.0")["installed"], false);
            fs::remove_dir_all(dir).unwrap();
            // Committed, previous-app record failed: installed with a warning; the
            // NEW destination reopens and the old bytes stay at the previous path.
            for fail in ["record", "none"] {
                let (dir, applied, target, destination, previous) =
                    bundle(fail, rename_destination);
                assert!(applied.installed(), "{fail}: {applied:?}");
                assert_eq!(id(&destination).as_deref(), Some("new"));
                assert_eq!(id(&previous).as_deref(), Some("old"));
                assert_eq!(applied.reopen_path(&target), destination.as_path());
                let receipt = applied.receipt("2.0.0");
                assert_eq!(receipt["phase"], "committed");
                assert_eq!(receipt["installed"], true);
                assert_eq!(receipt["previous"], previous.display().to_string());
                // The restarting app trusts `ts` to explain its own restart; a
                // committed receipt without a plausible stamp cannot do that.
                assert!(receipt["ts"]
                    .as_u64()
                    .is_some_and(|t| t > 1_700_000_000_000));
                assert_eq!(applied.error().is_some(), fail == "record");
                if rename_destination {
                    assert!(
                        !target.exists(),
                        "the legacy name was moved aside, not overwritten"
                    );
                }
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
    #[test]
    fn a_new_update_replaces_the_previous_rollback_only_after_staging_succeeds() {
        let dir = std::env::temp_dir().join(format!("enki-single-rollback-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("build/Enki.app")).unwrap();
        fs::write(dir.join("build/Enki.app/id"), b"new").unwrap();
        for (name, value) in [
            ("Enki.app", b"current".as_slice()),
            (".Enki-previous.app", b"older".as_slice()),
        ] {
            fs::create_dir(dir.join(name)).unwrap();
            fs::write(dir.join(name).join("id"), value).unwrap();
        }
        let target = dir.join("Enki.app");
        let previous = dir.join(".Enki-previous.app");
        let destination = target.clone();
        let staging = dir.join(".Enki-update-1.app");
        let artifact = dir.join("build/Enki.app");
        let mut failed = Faults {
            fail: "copy",
            renames: 0,
        };
        let not_committed = replace_bundle(
            &mut failed,
            &artifact,
            &target,
            &destination,
            &staging,
            &previous,
        );
        assert!(matches!(not_committed, Applied::NotCommitted(_)));
        assert_eq!(id(&target).as_deref(), Some("current"));
        assert_eq!(id(&previous).as_deref(), Some("older"));
        let mut ops = Faults {
            fail: "none",
            renames: 0,
        };
        let applied = replace_bundle(
            &mut ops,
            &artifact,
            &target,
            &destination,
            &staging,
            &previous,
        );
        assert!(matches!(applied, Applied::Committed { .. }));
        assert_eq!(id(&target).as_deref(), Some("new"));
        assert_eq!(id(&previous).as_deref(), Some("current"));
        assert!(!dir.join(".Enki-update-1.app").exists());
        let _ = fs::remove_dir_all(dir);
    }
    #[cfg(unix)]
    #[test]
    fn retires_only_own_committed_helper_and_keeps_diagnostics() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("apply-42");
        fs::create_dir(&dir).unwrap();
        let plan = dir.join("plan.json");
        let exe = dir.join("apply");
        fs::write(&plan, b"plan").unwrap();
        fs::write(&exe, b"binary").unwrap();
        retire_own_helper(tmp.path(), &plan, 43, &exe).unwrap();
        assert!(exe.exists());
        retire_own_helper(tmp.path(), &plan, 42, &plan).unwrap();
        assert!(exe.exists() && plan.exists());
        retire_own_helper(tmp.path(), &plan, 42, &exe).unwrap();
        assert!(!exe.exists() && plan.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn legacy_rollback_cleanup_matches_only_the_old_pid_bundle_names() {
        assert!(legacy_previous_name(".Enki-previous-9376.app"));
        assert!(legacy_previous_name(".Enki-previous-123456.app"));
        for name in [
            ".Enki-previous.app",
            ".Enki-previous-abc.app",
            ".Enki-previous-12.app.bak",
            ".Other-previous-123.app",
        ] {
            assert!(!legacy_previous_name(name), "unexpected match: {name}");
        }
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn legacy_rollback_cleanup_keeps_bundles_referenced_by_live_processes() {
        let active = Path::new("/Applications/.Enki-previous-9376.app");
        let listing = "/Applications/.Enki-previous-9376.app/Contents/Resources/agent/node/bin/node --proxy\n/Applications/Enki.app/Contents/MacOS/enki";
        assert!(process_listing_references_bundle(listing, active));
        assert!(!process_listing_references_bundle(
            listing,
            Path::new("/Applications/.Enki-previous-123.app")
        ));
        assert!(!process_listing_references_bundle(
            listing,
            Path::new("/Applications/.Enki-previous-9376.app.bak")
        ));
    }
    #[test]
    #[cfg(unix)]
    fn a_failed_appimage_replacement_keeps_the_installed_file_and_never_blocks_retry() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "enki-appimage-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(dir.join("build")).unwrap();
        let artifact = dir.join("build/Enki.AppImage");
        let target = dir.join("Enki.AppImage");
        fs::write(&artifact, b"new").unwrap();
        fs::write(&target, b"old").unwrap();
        // The private previous copy cannot be written: nothing is committed.
        let unwritable = dir.join("missing/previous.AppImage");
        assert!(replace_appimage(&artifact, &target, &unwritable).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert!(
            !target.with_extension("update-partial").exists(),
            "own staging removed, so the next attempt is not refused"
        );
        // The retry commits: new bytes installed and executable, old ones kept.
        let previous = dir.join("previous.AppImage");
        replace_appimage(&artifact, &target, &previous).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(fs::read(&previous).unwrap(), b"old");
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755
        );
        // A foreign staging file is never removed or overwritten.
        fs::write(target.with_extension("update-partial"), b"foreign").unwrap();
        assert!(replace_appimage(&artifact, &target, &previous).is_err());
        assert_eq!(
            fs::read(target.with_extension("update-partial")).unwrap(),
            b"foreign"
        );
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn artifact_hash_detects_post_build_tampering() {
        let p = std::env::temp_dir().join(format!("arvela-artifact-{}", std::process::id()));
        fs::write(&p, b"one").unwrap();
        let before = tree_hash(&p).unwrap();
        fs::write(&p, b"two").unwrap();
        assert_ne!(before, tree_hash(&p).unwrap());
        fs::remove_file(p).unwrap();
    }
}
