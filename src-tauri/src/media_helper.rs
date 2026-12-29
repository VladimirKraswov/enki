//! Local media helper.
//!
//! The owner's rule: text and images go to the model as they are, everything
//! else (audio, video, PDF) is unpacked **on this device** with ffmpeg, and only
//! the extracted text, audio chunks and a few frames ever leave the machine.
//!
//! The helper itself is one Node file (stdlib only) embedded into the binary and
//! written into the profile directory at start, so an update cannot leave a
//! stale copy behind. ffmpeg is deliberately not bundled: it is installed from
//! the settings screen (Homebrew, an existing binary, or a static build).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

const HELPER_SOURCE: &str = include_str!("../resources/media-helper/helper.mjs");
const HELPER_VERSION: &str = "1.0.0";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    pub port: u16,
    /// Explicit ffmpeg path; empty means "look it up".
    pub ffmpeg: String,
    /// `auto` extracts frames from a video, `off` prepares audio only.
    pub frame_mode: String,
    pub frame_interval_sec: u32,
    pub max_frames: u32,
    pub chunk_seconds: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            port: 18107,
            ffmpeg: String::new(),
            frame_mode: "auto".into(),
            frame_interval_sec: 20,
            max_frames: 8,
            chunk_seconds: 120,
        }
    }
}

fn validate(settings: &Settings) -> Result<(), String> {
    if settings.port < 1024 {
        return Err("Порт помощника должен быть больше 1023".into());
    }
    if !matches!(settings.frame_mode.as_str(), "auto" | "off") {
        return Err("Режим кадров: auto или off".into());
    }
    if !(2..=600).contains(&settings.frame_interval_sec) {
        return Err("Интервал кадров: от 2 до 600 секунд".into());
    }
    if !(0..=40).contains(&settings.max_frames) {
        return Err("Кадров на видео: от 0 до 40".into());
    }
    if !(10..=900).contains(&settings.chunk_seconds) {
        return Err("Кусок аудио: от 10 до 900 секунд".into());
    }
    if !settings.ffmpeg.is_empty()
        && (settings.ffmpeg.len() > 4096 || settings.ffmpeg.contains(['\r', '\n']))
    {
        return Err("Некорректный путь к ffmpeg".into());
    }
    Ok(())
}

fn path() -> Result<PathBuf, String> {
    Ok(crate::capabilities::root()?.join("media-helper.json"))
}

pub fn read() -> Result<Settings, String> {
    let file = path()?;
    if !file.exists() {
        return Ok(Settings::default());
    }
    let meta = std::fs::symlink_metadata(&file).map_err(|_| "Настройки помощника недоступны")?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 16_384 {
        return Err("Некорректные настройки помощника".into());
    }
    let text = std::fs::read_to_string(&file).map_err(|_| "Настройки помощника недоступны")?;
    let settings: Settings =
        serde_json::from_str(&text).map_err(|_| "Повреждены настройки помощника")?;
    Ok(settings)
}

fn write(settings: &Settings) -> Result<(), String> {
    validate(settings)?;
    let file = path()?;
    let text =
        serde_json::to_string_pretty(settings).map_err(|_| "Некорректные настройки помощника")?;
    crate::config::write_at(
        &file,
        &std::fs::read_to_string(&file).unwrap_or_default(),
        &text,
    )
}

/// Where the helper script lives: rewritten on every start, so the embedded
/// source is authoritative.
fn script() -> Result<PathBuf, String> {
    let dir = crate::capabilities::root()?.join("media-helper");
    std::fs::create_dir_all(&dir).map_err(|_| "Каталог помощника недоступен")?;
    let file = dir.join("helper.mjs");
    let current = std::fs::read_to_string(&file).ok();
    if current.as_deref() != Some(HELPER_SOURCE) {
        std::fs::write(&file, HELPER_SOURCE).map_err(|_| "Не удалось записать помощника")?;
    }
    Ok(file)
}

fn node(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("ENKI_RUNTIME_DIR").map(PathBuf::from) {
        let candidate = dir.join(if cfg!(windows) {
            "node/node.exe"
        } else {
            "node/bin/node"
        });
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    // The verified interpreter, once the runtime has started.
    if let Some(node) = crate::runtime::known_bundled_node() {
        if node.is_file() {
            return Ok(node);
        }
    }
    // The same file on disk, even before the runtime starts: autostart happens at
    // app setup, which may run earlier than the runtime supervisor.
    if let Ok(dir) = app.path().resource_dir() {
        let candidate = dir.join("agent-runtime").join(if cfg!(windows) {
            "node/node.exe"
        } else {
            "node/bin/node"
        });
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Ok(PathBuf::from(if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }))
}

fn endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub running: bool,
    pub healthy: bool,
    pub endpoint: String,
    pub ffmpeg: Option<String>,
    pub version: String,
    pub message: String,
}

pub fn health(port: u16) -> Option<serde_json::Value> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .ok()?;
    let response = client
        .get(format!("{}/health", endpoint(port)))
        .send()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<serde_json::Value>().ok()
}

fn ffmpeg_version(binary: &Path) -> Option<String> {
    let output = crate::process::output_with_timeout(
        Command::new(binary).args(["-hide_banner", "-version"]),
        Duration::from_secs(3),
        16 * 1024,
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let first = String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()?
        .to_string();
    Some(first.replace("ffmpeg version", "").trim().to_string())
}

/// First working ffmpeg: the configured path, PATH, then the usual prefixes.
pub fn find_ffmpeg(settings: &Settings) -> Option<(PathBuf, String)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if !settings.ffmpeg.is_empty() {
        candidates.push(PathBuf::from(&settings.ffmpeg));
    }
    candidates.push(PathBuf::from(if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    }));
    for prefix in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        candidates.push(PathBuf::from(prefix).join("ffmpeg"));
    }
    for candidate in candidates {
        if let Some(version) = ffmpeg_version(&candidate) {
            return Some((candidate, version));
        }
    }
    None
}

pub fn status(settings: &Settings, child: bool) -> Status {
    let health = health(settings.port);
    let ffmpeg = find_ffmpeg(settings).map(|(_, version)| version);
    let (running, healthy, message) = match (&health, child) {
        (Some(info), _) if info["webview"] != true => (true, false, "На порту отвечает старая версия помощника. Нажмите «Запустить» для запуска совместимой версии.".into()),
        (Some(_), _) => (true, true, "Помощник отвечает".to_string()),
        (None, true) => (
            true,
            false,
            "Процесс запущен, но не отвечает: смотрите журнал".to_string(),
        ),
        (None, false) => (
            false,
            false,
            if ffmpeg.is_none() {
                "Помощник остановлен, ffmpeg не найден"
            } else {
                "Помощник остановлен"
            }
            .to_string(),
        ),
    };
    Status {
        running,
        healthy,
        endpoint: endpoint(settings.port),
        ffmpeg,
        version: HELPER_VERSION.to_string(),
        message,
    }
}

/// Keep one owned child process. A helper started by hand is left alone.
pub struct State(pub Mutex<Option<Child>>);

impl State {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }
    /// True while the process we own is still running.
    fn alive(&self) -> bool {
        let mut guard = match self.0.lock() {
            Ok(guard) => guard,
            Err(_) => return false,
        };
        let child = match guard.as_mut() {
            Some(child) => child,
            None => return false,
        };
        child.try_wait().ok().flatten().is_none()
    }
}

pub fn ensure_started(
    app: &tauri::AppHandle,
    state: &State,
    settings: &Settings,
) -> Result<Status, String> {
    validate(settings)?;
    if !settings.enabled {
        return Ok(status(settings, false));
    }
    // An earlier native shell could leave a legacy helper behind. Never
    // terminate a process we don't own or send a user's file to it.
    static START: Mutex<()> = Mutex::new(());
    let _guard = START.lock().map_err(|_| "Ошибка запуска помощника")?;
    let mut selected = settings.clone();
    if let Some(info) = health(settings.port) {
        if info["webview"] == true {
            return Ok(status(settings, state.alive()));
        }
        if info["version"] != "1.0.0" || info["ok"] != true || state.alive() {
            return Err("Порт помощника занят другим сервисом".into());
        }
        let current = read()?;
        if current.port != settings.port {
            return Ok(status(&current, state.alive()));
        }
        selected.port = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .and_then(|listener| listener.local_addr())
            .map_err(|_| "Нет свободного локального порта")?
            .port();
    }
    let previous_port = settings.port;
    let settings = &selected;
    if state.alive() {
        // The process exists but has not answered yet; give it a moment.
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(250));
            if health(settings.port).is_some_and(|info| info["webview"] == true) {
                return Ok(status(settings, true));
            }
        }
        if state.alive() {
            return Err("Помощник занят. Второй процесс не запускался.".into());
        }
    }
    let script = script()?;
    let node = node(app)?;
    let ffmpeg = find_ffmpeg(settings).map(|(path, _)| path);
    let mut command = Command::new(&node);
    command
        .arg(&script)
        .arg("--port")
        .arg(settings.port.to_string())
        .arg("--frameMode")
        .arg(&settings.frame_mode)
        .arg("--frameIntervalSec")
        .arg(settings.frame_interval_sec.to_string())
        .arg("--maxFrames")
        .arg(settings.max_frames.to_string())
        .arg("--chunkSeconds")
        .arg(settings.chunk_seconds.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(path) = ffmpeg {
        command.arg("--ffmpeg").arg(&path);
        if let Some(probe) = path.parent().map(|dir| {
            dir.join(if cfg!(windows) {
                "ffprobe.exe"
            } else {
                "ffprobe"
            })
        }) {
            if probe.is_file() {
                command.arg("--ffprobe").arg(probe);
            }
        }
    }
    let child = command
        .spawn()
        .map_err(|_| "Не удалось запустить помощника: Node недоступен")?;
    if let Ok(mut guard) = state.0.lock() {
        *guard = Some(child);
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if health(settings.port).is_some_and(|info| info["webview"] == true) && state.alive() {
            if settings.port != previous_port {
                let mut current = read()?;
                if current.port != previous_port || !current.enabled {
                    stop(state)?;
                    return Err("Настройки изменились во время запуска".into());
                }
                current.port = settings.port;
                if let Err(error) = write(&current) {
                    stop(state)?;
                    return Err(error);
                }
            }
            return Ok(status(settings, true));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    stop(state)?;
    Err("Помощник не ответил за 15 секунд: проверьте ffmpeg и журнал приложения".into())
}

pub fn stop(state: &State) -> Result<(), String> {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    Ok(())
}

fn brew() -> Option<PathBuf> {
    ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        .iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
}

/// Install ffmpeg without bundling it: an existing binary wins, then Homebrew,
/// then a static build from the well-known macOS archive. Everything lands in
/// the profile directory or Homebrew's own prefix, never in the app bundle.
pub fn install_ffmpeg(settings: &Settings) -> Result<serde_json::Value, String> {
    if let Some((path, version)) = find_ffmpeg(settings) {
        return Ok(
            serde_json::json!({"found": true, "path": path, "version": version, "how": "existing",
                                     "message": "ffmpeg уже установлен"}),
        );
    }
    if let Some(brew) = brew() {
        let output = Command::new(brew)
            .args(["install", "ffmpeg"])
            .stdin(Stdio::null())
            .output()
            .map_err(|_| "Не удалось запустить Homebrew")?;
        let tail: String = String::from_utf8_lossy(&output.stderr)
            .lines()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .join("\n");
        if let Some((path, version)) = find_ffmpeg(settings) {
            return Ok(
                serde_json::json!({"found": true, "path": path, "version": version, "how": "homebrew"}),
            );
        }
        let why = if tail.trim().is_empty() {
            format!("Homebrew завершился с кодом {:?}", output.status.code())
        } else {
            tail
        };
        return Err(format!("Homebrew не установил ffmpeg: {why}"));
    }
    // Static build fallback (macOS arm64): known archive, no checksum published
    // upstream, so the binary is verified by running `-version` before use.
    let dir = crate::capabilities::root()?
        .join("media-helper")
        .join("bin");
    std::fs::create_dir_all(&dir).map_err(|_| "Каталог помощника недоступен")?;
    let archive = dir.join("ffmpeg.zip");
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| "Не удалось создать соединение")?;
    let mut response = client
        .get("https://evermeet.cx/ffmpeg/getrelease/zip")
        .send()
        .map_err(|_| "Не удалось скачать ffmpeg")?;
    if !response.status().is_success() {
        return Err("Источник ffmpeg ответил ошибкой: поставьте ffmpeg вручную".into());
    }
    let mut file = std::fs::File::create(&archive).map_err(|_| "Не удалось сохранить архив")?;
    std::io::copy(&mut response, &mut file).map_err(|_| "Не удалось сохранить архив")?;
    drop(file);
    let unzip = Command::new("unzip")
        .arg("-o")
        .arg(&archive)
        .arg("-d")
        .arg(&dir)
        .output()
        .map_err(|_| "Не удалось распаковать ffmpeg")?;
    if !unzip.status.success() {
        return Err("Не удалось распаковать архив ffmpeg".into());
    }
    let binary = dir.join("ffmpeg");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755));
    }
    match ffmpeg_version(&binary) {
        Some(version) => Ok(
            serde_json::json!({"found": true, "path": binary, "version": version, "how": "static"}),
        ),
        None => Err("Скачанный ffmpeg не запускается: укажите путь вручную".into()),
    }
}

#[tauri::command]
pub async fn media_helper_settings(
    window: tauri::WebviewWindow,
    settings: Option<Settings>,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(next) = settings {
            write(&next)?;
        }
        let current = read()?;
        Ok(serde_json::json!({"settings": current, "status": status(&current, false)}))
    })
    .await
    .map_err(|_| "Операция настроек прервана")?
}

#[tauri::command]
pub async fn media_helper_status(
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read()?;
        Ok(serde_json::json!({"settings": settings, "status": status(&settings, false)}))
    })
    .await
    .map_err(|_| "Операция прервана")?
}

#[tauri::command]
pub async fn media_helper_start(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read()?;
        let started = ensure_started(&app, &app.state::<State>(), &settings)?;
        Ok(serde_json::json!({"status": started, "settings": read()?}))
    })
    .await
    .map_err(|_| "Операция прервана")?
}

#[tauri::command]
pub async fn media_helper_stop(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        stop(&app.state::<State>())?;
        let settings = read()?;
        Ok(serde_json::json!({"status": status(&settings, false), "settings": settings}))
    })
    .await
    .map_err(|_| "Операция прервана")?
}

#[tauri::command]
pub async fn media_helper_install_ffmpeg(
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read()?;
        install_ffmpeg(&settings)
    })
    .await
    .map_err(|_| "Установка прервана")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_a_local_helper_on_the_expected_port() {
        let settings = Settings::default();
        assert_eq!(settings.port, 18107);
        assert_eq!(settings.frame_mode, "auto");
        assert!(validate(&settings).is_ok());
        assert_eq!(endpoint(settings.port), "http://127.0.0.1:18107");
    }

    #[test]
    fn rejects_values_that_would_break_the_helper() {
        let bad_port = Settings {
            port: 80,
            ..Settings::default()
        };
        assert!(validate(&bad_port).is_err());
        let bad_mode = Settings {
            frame_mode: "frames".into(),
            ..Settings::default()
        };
        assert!(validate(&bad_mode).is_err());
        let too_many = Settings {
            max_frames: 200,
            ..Settings::default()
        };
        assert!(validate(&too_many).is_err());
        let short_chunk = Settings {
            chunk_seconds: 5,
            ..Settings::default()
        };
        assert!(validate(&short_chunk).is_err());
        let injected = Settings {
            ffmpeg: "/usr/bin/ffmpeg\n--evil".into(),
            ..Settings::default()
        };
        assert!(validate(&injected).is_err());
    }

    #[test]
    fn settings_round_trip_as_camel_case_json() {
        let settings = Settings::default();
        let text = serde_json::to_string(&settings).unwrap();
        assert!(text.contains("\"frameMode\":\"auto\""));
        let parsed: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.port, settings.port);
    }

    #[test]
    fn embedded_helper_is_a_complete_node_program() {
        assert!(HELPER_SOURCE.contains("/v1/convert"));
        assert!(HELPER_SOURCE.contains("/health"));
        assert!(HELPER_SOURCE.contains("frameTimes"));
        assert_eq!(HELPER_VERSION, "1.0.0");
        assert!(HELPER_SOURCE.contains(HELPER_VERSION));
    }
}
