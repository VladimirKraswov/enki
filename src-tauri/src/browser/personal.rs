//! A personal Chrome window, deliberately not a managed context or MCP tool.
use super::main_window;

/// Native, user-operated browser surface. No URL, page data or profile API is exposed to tools.
#[tauri::command]
pub async fn browser_personal_panel(window: tauri::Window) -> Result<(), String> {
    main_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn enki_open_surface(window: *mut std::ffi::c_void) -> i32;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let host = window.clone();
        window
            .run_on_main_thread(move || {
                let opened = host
                    .ns_window()
                    .is_ok_and(|ptr| unsafe { enki_open_surface(ptr) != 0 });
                let _ = tx.send(opened);
            })
            .map_err(|e| e.to_string())?;
        if tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(false))
            .await
            .unwrap_or(false)
        {
            return Ok(());
        }
    }
    Err("Не удалось открыть личную панель на этой системе.".into())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::super::{files, root_dir, support_dir};
    use std::{
        ffi::OsString,
        fs,
        path::{Path, PathBuf},
        process::{Command, Stdio},
    };

    fn launch_args(profile: &Path, passwords: bool) -> [OsString; 5] {
        let mut user_data_dir = OsString::from("--user-data-dir=");
        user_data_dir.push(profile);
        [
            user_data_dir,
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--new-window".into(),
            if passwords {
                "chrome://password-manager/passwords"
            } else {
                "about:blank"
            }
            .into(),
        ]
    }

    fn checked_executable(browser_root: &Path, executable: &Path) -> Result<PathBuf, String> {
        let unavailable =
            || "Не найден установленный Chromium Enki. Нажмите «Настроить и проверить».".to_owned();
        let cache = browser_root
            .join("browsers")
            .canonicalize()
            .map_err(|_| unavailable())?;
        let exe = executable.canonicalize().map_err(|_| unavailable())?;
        if !exe.starts_with(cache)
            || !exe.is_file()
            || !exe.parent().is_some_and(|p| p.ends_with("Contents/MacOS"))
        {
            return Err(unavailable());
        }
        Ok(exe)
    }

    pub(super) fn open(passwords: bool) -> Result<(), String> {
        let root = root_dir()?;
        let support = support_dir()?;
        if !files::dependencies_installed(&support) {
            return Err("Сначала установите Chromium Enki: «Настроить и проверить».".into());
        }
        let manifest = files::read_json(&support.join("installed.json"))
            .ok_or("Не удалось прочитать сведения об установленном Chromium.")?;
        let executable = manifest["browserExecutable"]
            .as_str()
            .ok_or("В установке не найден Chromium.")?;
        let exe = checked_executable(&root, Path::new(executable))?;
        // Neither the daemon nor its monitor ever receive or select this path.
        let profile = crate::paths::app_data_dir()?.join("personal-browser");
        files::private_dir(&profile)?;
        let profile =
            fs::canonicalize(&profile).map_err(|_| "Не удалось открыть личный профиль.")?;
        let managed =
            fs::canonicalize(&root).map_err(|_| "Не удалось проверить каталог браузера.")?;
        if profile.starts_with(&managed) || managed.starts_with(&profile) {
            return Err("Личный профиль не должен пересекаться с профилями агента.".into());
        }
        let mut child = Command::new(exe)
            .args(launch_args(&profile, passwords))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "Не удалось запустить личное окно Chromium.")?;
        // The user owns this window; application updates and agent-browser stop
        // do not terminate it. Reap the process, including Chrome's fast handoff.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn personal_browser_uses_only_fixed_native_flags_and_destinations() {
            let path = Path::new("/example/profile with spaces");
            assert_eq!(
                launch_args(path, true),
                [
                    "--user-data-dir=/example/profile with spaces",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--new-window",
                    "chrome://password-manager/passwords",
                ]
                .map(OsString::from)
            );
            assert_eq!(launch_args(path, false)[4], "about:blank");
        }

        #[test]
        fn personal_browser_refuses_executable_symlink_outside_browser_cache() {
            let fixture = tempfile::tempdir().unwrap();
            let mac = fixture.path().join("browsers/enki.app/Contents/MacOS");
            fs::create_dir_all(&mac).unwrap();
            let outside = fixture.path().join("outside");
            fs::write(&outside, b"").unwrap();
            let exe = mac.join("Chromium");
            std::os::unix::fs::symlink(outside, &exe).unwrap();
            assert!(checked_executable(fixture.path(), &exe).is_err());
            fs::remove_file(&exe).unwrap();
            fs::write(&exe, b"").unwrap();
            assert_eq!(
                checked_executable(fixture.path(), &exe).unwrap(),
                exe.canonicalize().unwrap()
            );
        }
    }
}

#[tauri::command]
pub async fn browser_personal_open(window: tauri::Window, passwords: bool) -> Result<(), String> {
    main_window(&window)?;
    #[cfg(target_os = "macos")]
    return super::blocking(move || mac::open(passwords)).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = passwords;
        Err("Личное окно с паролями пока доступно только в Enki для macOS.".into())
    }
}
