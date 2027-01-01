mod asr;
mod attachments;
pub mod browser;
mod build_job;
#[cfg(test)]
#[path = "../build_runtime_resources.rs"]
mod build_runtime_resources;
pub mod capabilities;
pub mod computer;
mod config;
pub mod control;
pub mod entry;
mod hosts;
pub mod hub;
pub mod hub_updates;
mod image_context;
mod images;
mod incidents;
mod instance_guard;
mod journal;
mod lifecycle;
mod lsp;
mod media_analysis;
mod media_analysis_ocr;
mod media_helper;
mod migration;
mod model_credentials;
mod motion_export;
mod paths;
mod pi_branch_index;
mod pricing;
mod process;
pub mod runtime;
mod runtime_ui;
mod session_snapshot;
mod sound;
mod storage_info;
mod storage_location;
mod system_permissions;
mod tray;
mod tts;
mod updates;
mod usage_store;
mod webview_profile;
pub mod workshop;
use tauri::Manager;
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Still single-threaded: the GUI never needs publisher credentials
    // (publishing is the separate scripts/releases tooling), so an owner shell
    // that exported them cannot hand them to the runtime, model-driven tools,
    // MCP servers, browser or source builds this process spawns.
    for key in hub_updates::PUBLISHER_SECRET_ENV {
        std::env::remove_var(key);
    }
    let profile = paths::profile_override().expect("Некорректный отдельный профиль Enki");
    if profile.is_none() {
        paths::app_data_parent()
            .and_then(|p| migration::initialize(&p))
            .expect("Не удалось безопасно перенести данные Enki");
        #[cfg(windows)]
        migration::initialize_named(
            &paths::user_home().expect("USERPROFILE"),
            ".opencode-desktop",
            ".enki",
        )
        .expect("Не удалось перенести профиль браузера Enki");
        if let Err(error) = paths::app_data_dir().and_then(|p| migration::bundled_defaults(&p)) {
            eprintln!("Обновление стандартных инструкций Enki: {error}");
        }
    }
    // The installer takes the exclusive side after the old process exits.
    // A launch during replacement exits; the installer reopens the final bundle.
    let _installation_guard = match instance_guard::desktop() {
        Ok(guard) => guard,
        Err(error) => {
            eprintln!("{error}");
            return;
        }
    };
    let hot = hub_updates::assets::HotAssets::load();
    let mut context = tauri::generate_context!();
    let mut profile_windows = Vec::new();
    let mut webview_profile = None;
    if let Some(profile) = &profile {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(profile.to_string_lossy().as_bytes());
        webview_profile = Some(
            webview_profile::WebviewProfile::new(profile.clone())
                .expect("Не удалось изолировать WebView тестового профиля"),
        );
        profile_windows =
            webview_profile::WebviewProfile::defer_windows(&mut context.config_mut().app.windows);
        // Also isolate OS/application identity-dependent caches of test profiles.
        context.config_mut().identifier = format!(
            "dev.enki.profile.{}",
            hash[..8]
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
    }

    let embedded = std::mem::replace(&mut context.assets, Box::new(hub_updates::assets::Empty));
    context.set_assets(Box::new(hub_updates::assets::Provider {
        hot: hot.clone(),
        embedded,
    }));
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show(app);
        }))
        .manage(hosts::Hosts::default())
        .manage(attachments::Uploads::default())
        .manage(runtime::RuntimeSupervisor::default())
        .manage(runtime_ui::UiAuthority::default())
        .manage(lifecycle::Lifecycle::default())
        .manage(updates::Updates::default())
        .manage(media_helper::State::new())
        .manage(media_analysis::State::default())
        .manage(hub_updates::HubUpdates::default())
        .manage(hot)
        .manage(capabilities::SharedRuntime::default())
        .manage(browser::BrowserRuntime::default())
        .manage(control::AgentControl::default())
        .setup(move |app| {
            // The single-instance plugin runs before this hook and normally
            // forwards activation to the existing app. Keep this lock as a
            // backstop for stale/unavailable activation IPC, but never turn a
            // duplicate launch into Tauri's setup panic/SIGABRT.
            let ownership = match instance_guard::profile_startup() {
                Ok(Some(guard)) => guard,
                Ok(None) => {
                    eprintln!("Enki profile is already owned; closing duplicate launch.");
                    app.handle().exit(0);
                    return Ok(());
                }
                Err(error) => {
                    eprintln!("Cannot acquire Enki profile ownership: {error}");
                    app.handle().exit(1);
                    return Ok(());
                }
            };
            app.manage(ownership);
            if let Some(profile) = &webview_profile {
                for window in &profile_windows {
                    profile
                        .apply(tauri::WebviewWindowBuilder::from_config(app, window)?)
                        .build()?;
                }
            }
            // Agent Control is optional. A socket that cannot be created (for
            // example a data path beyond the OS socket-name limit) must not stop
            // Desktop from starting; its status then reports it as unavailable.
            if let Err(error) = control::start(app.handle().clone()) {
                eprintln!("Agent Control is unavailable: {error}");
            }
            if let Err(error) = tray::setup(app.handle()) {
                eprintln!("System tray unavailable: {error}");
            }
            // Local media helper: audio/video/PDF are unpacked on this device.
            // It is optional infrastructure: a failure only shows up as status,
            // it never blocks the app or the runtime.
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || match media_helper::read() {
                    Ok(settings) if settings.enabled => {
                        if let Err(error) = media_helper::ensure_started(
                            &handle,
                            &handle.state::<media_helper::State>(),
                            &settings,
                        ) {
                            eprintln!("Media helper: {error}");
                        }
                    }
                    Ok(_) => {}
                    Err(error) => eprintln!("Media helper settings: {error}"),
                });
            }
            // An update restart may resume the workshop chat without the panel
            // being opened again; refresh its runtime contract once at startup.
            std::thread::spawn(|| {
                if let Err(error) = workshop::refresh_existing() {
                    eprintln!("Workshop runtime refresh failed: {error}");
                }
            });
            // The agent runtime is started here, by the native process, so
            // durable queues and schedules resume even before (and
            // independently of) the WebView. A failure is surfaced through
            // `runtime_status`; the UI retries via `runtime_connection`.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let supervisor = handle.state::<runtime::RuntimeSupervisor>().inner().clone();
                if let Err(error) = supervisor.ensure(&handle) {
                    eprintln!("Enki Runtime: {error}");
                }
                if let Err(error) = updates::rotate_legacy_backups() {
                    eprintln!("Could not rotate Enki data backups: {error}");
                }
                // Retire old PID-named bundles only after Runtime startup was
                // attempted; cleanup itself also checks that no process still
                // references any candidate bundle.
                #[cfg(target_os = "macos")]
                if let Err(error) = hub_updates::install::cleanup_legacy_previous() {
                    eprintln!("Could not clean obsolete Enki rollback bundles: {error}");
                }
            });
            runtime::start_rotation(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            incidents::record_incidents,
            asr::transcribe_audio,
            tts::speak_phrase,
            asr::giga_preview_available,
            images::image_settings,
            images::image_asset,
            images::image_export,
            motion_export::motion_export,
            images::image_job,
            images::image_job_preview,
            images::image_job_cancel,
            images::image_model_warm,
            media_analysis::media_analysis_choose,
            media_analysis::media_analysis_status,
            media_analysis::media_analysis_run,
            media_analysis::media_analysis_cancel,
            media_analysis::media_analysis_listen,
            media_helper::media_helper_settings,
            media_helper::media_helper_status,
            media_helper::media_helper_start,
            media_helper::media_helper_stop,
            media_helper::media_helper_install_ffmpeg,
            images::image_job_result,
            images::image_probe,
            image_context::image_prompt_context,
            journal::operation_journal,
            lifecycle::quit_report,
            updates::app_update,
            hub_updates::hub_update,
            tray::runtime_quit_ready,
            attachments::archive_chunk,
            attachments::archive_discard,
            attachments::stage_archive,
            attachments::archive_access,
            hub::hub_config,
            hub::hub_request,
            hub::hub_model_catalog,
            hub::retrieval::memory_retrieval,
            hub::hub_package,
            hub::hub_spool,
            model_credentials::model_service_key,
            browser::browser_status,
            browser::browser_install,
            browser::browser_start,
            browser::browser_open,
            browser::personal::browser_personal_open,
            browser::personal::browser_personal_panel,
            browser::browser_view,
            browser::browser_presence,
            browser::browser_session,
            browser::browser_input,
            browser::monitor::browser_monitor,
            browser::monitor::browser_monitor_frame,
            browser::browser_stop,
            hosts::ssh_aliases,
            hosts::prepare_chat_workspace,
            hosts::connect_remote_runtime,
            workshop::workshop_prepare,
            runtime::runtime_connection,
            runtime::runtime_status,
            runtime::runtime_restart,
            runtime::runtime_broker_relay,
            runtime_ui::runtime_ui_authorize,
            lsp::runtime_setup_lsp,
            capabilities::shared_catalog,
            capabilities::quality::skill_quality,
            capabilities::project_map::project_map_preview,
            capabilities::shared_save,
            capabilities::shared_install,
            capabilities::shared_probe,
            capabilities::shared_mcp_key,
            sound::completion_chime,
            computer::computer_status,
            computer::computer_set_enabled,
            computer::computer_set_policy,
            computer::computer_action,
            system_permissions::system_permissions_status,
            system_permissions::system_permission_request,
            system_permissions::system_permissions_restart,
            system_permissions::system_permissions_open_settings,
            control::agent_control_ready,
            control::agent_control_complete,
            control::agent_control_status,
            storage_info::session_storage,
            pricing::fetch_price_book,
            pricing::fetch_usd_rate,
            usage_store::read_usage_file,
            usage_store::write_usage_file
        ])
        .plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(include_str!("../updater.pub").trim())
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } = &event
            {
                if label == "main" {
                    // Hiding never stops the runtime or its work.
                    api.prevent_close();
                    tray::close(app);
                }
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                tray::show(app);
            }
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                if code.is_none() {
                    api.prevent_exit();
                    tray::close(app);
                } else if *code != Some(tauri::RESTART_EXIT_CODE) && lifecycle::request_exit(app) {
                    api.prevent_exit();
                }
            }
            if let tauri::RunEvent::Exit = event {
                if let Ok(mut tunnels) = app.state::<hosts::Hosts>().0.lock() {
                    tunnels.clear();
                }
                // Only explicit exit stops agents; hiding stays alive. After a
                // Quit the runtime has already drained, so this is a no-op;
                // an updater restart (already verified idle) stops it here.
                app.state::<hub_updates::HubUpdates>().build.cancel();
                media_analysis::shutdown(&app.state::<media_analysis::State>());
                capabilities::shutdown(app.state::<capabilities::SharedRuntime>().inner());
                app.state::<runtime::RuntimeSupervisor>()
                    .inner()
                    .shutdown(std::time::Duration::from_secs(5));
                browser::shutdown(app);
                control::shutdown(app);
            }
        });
}
