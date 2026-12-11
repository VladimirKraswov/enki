//! On-device media analysis. No HTTP client, uploads, or WebView copies of source media.
use crate::{media_helper, process};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

mod diarization;

// No concat, playlists, URL protocols, image sequences or external resources.
const FORMATS: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav,ogg,flac,aac,avi";
const EXTENSIONS: &[&str] = &[
    "mov", "mp4", "m4v", "webm", "mkv", "m4a", "mp3", "wav", "ogg", "opus", "flac", "aac", "avi",
];
const MAX_SECONDS: f64 = 7200.0;
const MAX_FRAME: u64 = 512 * 1024;
const MAX_JSON: u64 = 4 * 1024 * 1024;

#[derive(Default)]
pub struct State(Mutex<Option<ActiveJob>>);
struct ActiveJob {
    id: String,
    cancel: Arc<AtomicBool>,
}
pub fn shutdown(state: &State) {
    if let Ok(active) = state.0.lock() {
        if let Some(job) = active.as_ref() {
            job.cancel.store(true, Ordering::Relaxed);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && state.0.lock().is_ok_and(|job| job.is_some()) {
        std::thread::sleep(Duration::from_millis(25));
    }
}
struct Job(WebviewWindow);
impl Drop for Job {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.state::<State>().0.lock() {
            *guard = None;
        }
    }
}

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(rename_all = "kebab-case")]
enum Mode {
    Auto,
    Audio,
    Screen,
    Overview,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    mode: Mode,
    max_frames: u8,
    language: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    name: String,
    duration_ms: u64,
    audio: bool,
    video: bool,
    speech_processed: bool,
    frames: Vec<Frame>,
    speech: Vec<Speech>,
    notes: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    at_ms: u64,
    data: String,
    text: Option<String>,
}
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Speech {
    start_ms: u64,
    end_ms: u64,
    text: String,
    speaker: Option<usize>,
}
#[derive(Deserialize)]
struct Whisper {
    transcription: Vec<Line>,
}
#[derive(Deserialize)]
struct Line {
    offsets: Offsets,
    text: String,
}
#[derive(Deserialize)]
struct Offsets {
    from: i64,
    to: i64,
}
#[derive(Deserialize)]
struct Probe {
    format: Container,
    streams: Vec<Stream>,
}
#[derive(Deserialize)]
struct Container {
    duration: Option<String>,
}
#[derive(Deserialize)]
struct Stream {
    index: u32,
    codec_type: String,
    disposition: Option<Disposition>,
}
#[derive(Deserialize)]
struct Disposition {
    attached_pic: Option<u8>,
    default: Option<u8>,
}

fn primary(probe: &Probe, kind: &str) -> Option<u32> {
    probe
        .streams
        .iter()
        .filter(|s| {
            s.codec_type == kind && s.disposition.as_ref().and_then(|d| d.attached_pic) != Some(1)
        })
        .max_by_key(|s| {
            (
                s.disposition.as_ref().and_then(|d| d.default).unwrap_or(0),
                std::cmp::Reverse(s.index),
            )
        })
        .map(|s| s.index)
}
fn ms(seconds: f64) -> u64 {
    (seconds * 1000.0).round() as u64
}
fn ordered_speech(json: &[u8], duration_ms: u64) -> Result<Vec<Speech>, String> {
    let parsed: Whisper =
        serde_json::from_slice(json).map_err(|_| "Движок речи вернул некорректные таймкоды")?;
    let mut lines: Vec<_> = parsed
        .transcription
        .into_iter()
        .filter_map(|line| {
            let text = line.text.trim();
            let start_ms = u64::try_from(line.offsets.from).ok()?.min(duration_ms);
            let end_ms = u64::try_from(line.offsets.to).ok()?.min(duration_ms);
            (end_ms > start_ms
                && !text.is_empty()
                && !text.starts_with('[')
                && !text.starts_with('('))
            .then(|| Speech {
                start_ms,
                end_ms,
                text: text.into(),
                speaker: None,
            })
        })
        .collect();
    lines.sort_by_key(|s| s.start_ms);
    Ok(lines)
}
fn frame_timestamps(stderr: &[u8]) -> Vec<u64> {
    String::from_utf8_lossy(stderr)
        .lines()
        .filter(|line| line.contains("showinfo") && line.contains(" n:"))
        .filter_map(|line| {
            line.split_once("pts_time:")?
                .1
                .split_whitespace()
                .next()?
                .parse::<f64>()
                .ok()
        })
        .filter(|at| at.is_finite() && *at >= 0.0)
        .map(ms)
        .collect()
}
fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(max + 1).read_to_end(&mut bytes))
        .map_err(|_| "Не удалось прочитать результат обработки")?;
    if bytes.len() as u64 > max {
        return Err("Результат обработки слишком большой".into());
    }
    Ok(bytes)
}
fn ffmpeg_input(command: &mut Command, path: &Path) {
    command
        .args([
            "-protocol_whitelist",
            "file,pipe",
            "-format_whitelist",
            FORMATS,
        ])
        .arg("-i")
        .arg(path);
}
fn run(
    command: &mut Command,
    deadline: Instant,
    cancel: &AtomicBool,
    label: &str,
) -> Result<Output, String> {
    let output = process::cancellable_output(command, deadline, cancel, 256 * 1024)?;
    if !output.status.success() {
        return Err(format!(
            "{label}: обработчик вернул ошибку. Проверьте файл, кодек и установленные инструменты."
        ));
    }
    Ok(output)
}
fn configuration(name: &str) -> Result<PathBuf, String> {
    Ok(crate::capabilities::root()?.join(name))
}
fn remembered_path(name: &str) -> Option<PathBuf> {
    serde_json::from_slice(&read_bounded(&configuration(name).ok()?, 16_384).ok()?).ok()
}
const SPEECH_MODEL: &str = "media-analysis-model.json";
const SPEAKER_MODELS: &str = "media-speaker-models.json";
fn speech_model() -> Option<PathBuf> {
    remembered_path(SPEECH_MODEL).filter(|path| path.is_file())
}
fn is_speaker_model_dir(path: &Path) -> bool {
    path.join("segmentation.onnx").is_file() && path.join("embedding.onnx").is_file()
}
fn speaker_models() -> Option<PathBuf> {
    remembered_path(SPEAKER_MODELS).filter(|path| is_speaker_model_dir(path))
}
fn binary(name: &str) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    let mut prefixes: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|paths| {
            std::env::split_paths(&paths)
                .filter(|p| p.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    if !cfg!(windows) {
        prefixes.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    prefixes
        .into_iter()
        .map(|prefix| prefix.join(&name))
        .find(|path| path.is_file())
}

struct Pipeline<'a> {
    ffmpeg: PathBuf,
    path: &'a Path,
    tmp: &'a Path,
    deadline: Instant,
    cancel: &'a AtomicBool,
}
impl Pipeline<'_> {
    fn command(&self, level: &str) -> Command {
        let mut command = Command::new(&self.ffmpeg);
        command.current_dir(self.tmp).args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            level,
            "-filter_threads",
            "2",
            "-max_pixels",
            "33554432",
            "-threads",
            "2",
            "-copyts",
            "-start_at_zero",
        ]);
        ffmpeg_input(&mut command, self.path);
        command
    }
    fn frames(
        &self,
        stream: u32,
        mode: Mode,
        max_frames: u8,
        duration: f64,
    ) -> Result<Vec<Frame>, String> {
        let change = if matches!(mode, Mode::Auto) {
            "0.16"
        } else {
            "0.07"
        };
        // Preserve source PTS through the detector; export only distinct sampled views.
        let filter = if matches!(mode, Mode::Overview) {
            let period = duration / f64::from(max_frames);
            format!("select='isnan(prev_selected_t)+gt(floor(t/{period}),floor(prev_selected_t/{period}))',scale=1440:1440:force_original_aspect_ratio=decrease,showinfo")
        } else {
            format!("select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.5)',scale=1440:1440:force_original_aspect_ratio=decrease,select='isnan(prev_selected_t)+gte(t-prev_selected_t,2)*gt(scene,{change})',showinfo")
        };
        let output = run(
            self.command("info").args([
                "-map",
                &format!("0:{stream}"),
                "-an",
                "-sn",
                "-dn",
                "-vf",
                &filter,
                "-fps_mode",
                "passthrough",
                "-frames:v",
                &max_frames.to_string(),
                "-threads",
                "2",
                "-q:v",
                "5",
                "frame-%03d.jpg",
            ]),
            self.deadline,
            self.cancel,
            "Кадры",
        )?;
        let times = frame_timestamps(&output.stderr);
        let mut frames = Vec::new();
        for index in 1..=usize::from(max_frames) {
            let file = self.tmp.join(format!("frame-{index:03}.jpg"));
            if !file.is_file() {
                break;
            }
            let at_ms = *times
                .get(index - 1)
                .ok_or("Нет таймкода для извлечённого кадра")?;
            if self.cancel.load(Ordering::Relaxed) {
                return Err("Обработка отменена".into());
            }
            frames.push(Frame {
                at_ms,
                text: crate::media_analysis_ocr::screen_text(&file),
                data: format!(
                    "data:image/jpeg;base64,{}",
                    STANDARD.encode(read_bounded(&file, MAX_FRAME)?)
                ),
            });
        }
        Ok(frames)
    }
    fn decode_audio(&self, stream: u32, duration_seconds: f64) -> Result<(), String> {
        run(
            self.command("error").args([
                "-map",
                &format!("0:{stream}"),
                "-vn",
                "-sn",
                "-dn",
                "-t",
                &duration_seconds.to_string(),
                "-af",
                "aresample=async=1:first_pts=0",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                "speech.wav",
            ]),
            self.deadline,
            self.cancel,
            "Звук",
        )?;
        Ok(())
    }
    fn speech(
        &self,
        stream: u32,
        cli: &Path,
        model: &Path,
        lang: &str,
        duration: u64,
        duration_seconds: f64,
    ) -> Result<Vec<Speech>, String> {
        self.decode_audio(stream, duration_seconds)?;
        run(
            Command::new(cli)
                .current_dir(self.tmp)
                .arg("-m")
                .arg(model)
                .args([
                    "-f",
                    "speech.wav",
                    "-l",
                    lang,
                    "-t",
                    "4",
                    "-oj",
                    "-of",
                    "speech",
                    "-np",
                ]),
            self.deadline,
            self.cancel,
            "Локальная расшифровка",
        )?;
        ordered_speech(
            &read_bounded(&self.tmp.join("speech.json"), MAX_JSON)?,
            duration,
        )
    }
}

fn probe_media(
    ffmpeg: &Path,
    path: &Path,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Probe, String> {
    let probe_name = if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    };
    let probe = ffmpeg.with_file_name(probe_name);
    let mut command = Command::new(probe);
    command.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=index,codec_type:stream_disposition=attached_pic,default",
        "-of",
        "json",
    ]);
    ffmpeg_input(&mut command, path);
    let output = run(&mut command, deadline, cancel, "Чтение формата (FFprobe)")?;
    serde_json::from_slice(&output.stdout).map_err(|_| "Не удалось прочитать список дорожек".into())
}

fn local_recording(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("Требуется абсолютный локальный путь".into());
    }
    let path = path.canonicalize().map_err(|_| "Файл недоступен")?;
    if !path.is_file()
        || !path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| EXTENSIONS.contains(&s.to_ascii_lowercase().as_str()))
    {
        return Err(
            "Выберите обычный локальный аудио- или видеофайл поддерживаемого формата".into(),
        );
    }
    Ok(path)
}

fn local_ffmpeg() -> Result<PathBuf, String> {
    let settings = media_helper::read()?;
    media_helper::find_ffmpeg(&settings)
        .map(|(path, _)| path)
        .ok_or_else(|| "Установите FFmpeg в настройках «Файлы и медиа»".into())
}

fn decode_clip(ffmpeg: &Path, path: &Path, at_ms: u64) -> Result<Vec<u8>, String> {
    let tmp = tempfile::tempdir().map_err(|_| "Не удалось создать временную папку")?;
    let path_out = tmp.path().join("snippet.wav");
    let deadline = Instant::now() + Duration::from_secs(20);
    let cancel = AtomicBool::new(false);
    let probe = probe_media(ffmpeg, path, deadline, &cancel)?;
    let stream = primary(&probe, "audio").ok_or("В записи нет звуковой дорожки")?;
    let mut command = Command::new(ffmpeg);
    command.args([
        "-nostdin",
        "-v",
        "error",
        "-threads",
        "2",
        "-ss",
        &format!("{:.3}", at_ms as f64 / 1000.0),
    ]);
    ffmpeg_input(&mut command, path);
    command
        .args([
            "-map",
            &format!("0:{stream}"),
            "-vn",
            "-sn",
            "-dn",
            "-t",
            "12",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
        ])
        .arg(&path_out);
    run(&mut command, deadline, &cancel, "Фрагмент звука")?;
    read_bounded(&path_out, 400 * 1024)
}

#[tauri::command]
pub async fn media_analysis_listen(
    window: WebviewWindow,
    path: PathBuf,
    at_ms: u64,
) -> Result<String, String> {
    main_window(&window)?;
    if at_ms >= ms(MAX_SECONDS) {
        return Err("Некорректный таймкод".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = local_recording(&path)?;
        Ok(STANDARD.encode(decode_clip(&local_ffmpeg()?, &path, at_ms)?))
    })
    .await
    .map_err(|_| "Прослушивание прервано")?
}

fn analyze(
    path: &Path,
    options: &Options,
    cancel: &AtomicBool,
    progress: impl Fn(&str),
) -> Result<Analysis, String> {
    if !(1..=24).contains(&options.max_frames)
        || !matches!(options.language.as_str(), "ru" | "en" | "auto")
    {
        return Err("Проверьте настройки анализа".into());
    }
    let path = local_recording(path)?;
    let deadline = Instant::now() + Duration::from_secs(5400);
    progress("Проверяю дорожки…");
    let ffmpeg = local_ffmpeg()?;
    let probe = probe_media(&ffmpeg, &path, deadline, cancel)?;
    let duration = probe
        .format
        .duration
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0 && *d <= MAX_SECONDS)
        .ok_or("Неизвестная длительность или запись длиннее двух часов")?;
    let audio = primary(&probe, "audio");
    let video = primary(&probe, "video");
    if audio.is_none() && video.is_none() {
        return Err("Нет аудио- или видеодорожки".into());
    }
    if audio.is_none() && matches!(options.mode, Mode::Audio) {
        return Err("В этой записи нет звука. Выберите режим с кадрами.".into());
    }
    let tmp = tempfile::tempdir().map_err(|_| "Не удалось создать временную папку")?;
    let work = Pipeline {
        ffmpeg,
        path: &path,
        tmp: tmp.path(),
        deadline,
        cancel,
    };
    let mut analysis = Analysis {
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        duration_ms: ms(duration),
        audio: audio.is_some(),
        video: video.is_some(),
        speech_processed: false,
        frames: Vec::new(),
        speech: Vec::new(),
        notes: Vec::new(),
    };
    if let Some(stream) = audio {
        match (binary("whisper-cli"), speech_model()) {
            (Some(cli), Some(model)) => {
                progress("Распознаю речь на этом компьютере…");
                match work.speech(stream, &cli, &model, &options.language, ms(duration), duration) {
                    Ok(speech) => { analysis.speech = speech; analysis.speech_processed = true; }
                    Err(error) => analysis.notes.push(error),
                }
            }
            _ => analysis.notes.push("Звук не расшифрован: установите whisper-cli и выберите локальную модель. На сервер ничего не отправлено.".into()),
        }
    }
    if !analysis.speech.is_empty() {
        match (
            binary("sherpa-onnx-offline-speaker-diarization"),
            speaker_models(),
        ) {
            (Some(exe), Some(models)) => {
                progress("Разделяю голоса на этом компьютере…");
                match diarization::label(&work, &exe, &models, &mut analysis.speech, ms(duration)) {
                    Ok(true) => {}
                    Ok(false) => analysis
                        .notes
                        .push("Не удалось уверенно сопоставить реплики с голосами.".into()),
                    Err(error) => analysis.notes.push(error),
                }
            }
            _ => analysis.notes.push(
                "Голоса не разделены: настройте локальный sherpa-onnx и модели спикеров.".into(),
            ),
        }
    }
    if let Some(stream) = video.filter(|_| !matches!(options.mode, Mode::Audio)) {
        progress(if matches!(options.mode, Mode::Overview) {
            "Собираю обзор по всей записи…"
        } else {
            "Ищу изменения изображения…"
        });
        match work.frames(stream, options.mode, options.max_frames, duration) {
            Ok(mut frames) => {
                if matches!(options.mode, Mode::Auto)
                    && audio.is_some()
                    && frames.len() == 1
                    && frames[0].text.is_none()
                {
                    frames.clear();
                    analysis.notes.push("На выборке не обнаружено заметных изменений или читаемого текста. Чтобы сохранить статичный экран, выберите «Звук и экран».".into());
                }
                if !matches!(options.mode, Mode::Overview)
                    && frames.len() == usize::from(options.max_frames)
                {
                    analysis.notes.push("Достигнут лимит кадров; более поздние изменения могли не попасть в результат.".into());
                }
                analysis.frames = frames;
            }
            Err(error) => analysis.notes.push(error),
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("Обработка отменена".into());
    }
    if !analysis.speech_processed && analysis.frames.is_empty() && analysis.notes.is_empty() {
        analysis
            .notes
            .push("Не удалось получить кадры или расшифровку".into());
    }
    Ok(analysis)
}

fn main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Недоступно в этом окне".into())
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Selection {
    Recording,
    SpeechModel,
    SpeakerModels,
}

#[tauri::command]
pub async fn media_analysis_choose(
    window: WebviewWindow,
    kind: Selection,
) -> Result<Option<String>, String> {
    main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let picker = window.dialog().file().set_parent(&window);
        let selected = match kind {
            Selection::Recording => picker
                .set_title("Локальная запись")
                .add_filter("Аудио и видео", EXTENSIONS)
                .blocking_pick_file(),
            Selection::SpeechModel => picker
                .set_title("Локальная модель Whisper")
                .add_filter("Whisper GGML", &["bin"])
                .blocking_pick_file(),
            Selection::SpeakerModels => picker
                .set_title("Папка с segmentation.onnx и embedding.onnx")
                .blocking_pick_folder(),
        };
        let Some(selected) = selected else {
            return Ok(None);
        };
        let path = selected
            .into_path()
            .map_err(|_| "Выберите локальный путь")?
            .canonicalize()
            .map_err(|_| "Файл недоступен")?;
        let config = match kind {
            Selection::Recording if path.is_file() => {
                return path
                    .into_os_string()
                    .into_string()
                    .map(Some)
                    .map_err(|_| "Неподдерживаемый путь".into())
            }
            Selection::SpeechModel if path.is_file() => SPEECH_MODEL,
            Selection::SpeakerModels if is_speaker_model_dir(&path) => SPEAKER_MODELS,
            _ => return Err("Выберите файл или папку с указанными моделями".into()),
        };
        let target = configuration(config)?;
        fs::create_dir_all(target.parent().ok_or("Папка настроек недоступна")?)
            .map_err(|_| "Не удалось создать папку настроек")?;
        let text = serde_json::to_string(&path).map_err(|_| "Неподдерживаемый путь")?;
        crate::config::write_at(
            &target,
            &fs::read_to_string(&target).unwrap_or_default(),
            &text,
        )?;
        Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| "Выбор файла прерван")?
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    whisper: bool,
    model_name: Option<String>,
    diarization: bool,
    speaker_models: bool,
}
#[tauri::command]
pub async fn media_analysis_status(window: WebviewWindow) -> Result<Status, String> {
    main_window(&window)?;
    Ok(Status {
        whisper: binary("whisper-cli").is_some(),
        diarization: binary("sherpa-onnx-offline-speaker-diarization").is_some(),
        speaker_models: speaker_models().is_some(),
        model_name: speech_model()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned())),
    })
}
#[tauri::command]
pub async fn media_analysis_run(
    window: WebviewWindow,
    id: String,
    path: PathBuf,
    options: Options,
    progress: Channel<String>,
) -> Result<Analysis, String> {
    main_window(&window)?;
    if id.len() > 80 || !path.is_absolute() {
        return Err("Некорректный локальный файл или ID задачи".into());
    }
    let state = window.state::<State>();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut active = state.0.lock().map_err(|_| "Обработка недоступна")?;
        if active.is_some() {
            return Err("Enki уже разбирает одну запись".into());
        }
        *active = Some(ActiveJob {
            id,
            cancel: cancel.clone(),
        });
    }
    let job = Job(window.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        analyze(&path, &options, &cancel, |stage| {
            if progress.send(stage.to_owned()).is_err() {
                cancel.store(true, Ordering::Relaxed);
            }
        })
    })
    .await
    .map_err(|_| "Обработка записи прервана")?
}
#[tauri::command]
pub fn media_analysis_cancel(window: WebviewWindow, id: String) -> Result<(), String> {
    main_window(&window)?;
    if let Some(job) = window
        .state::<State>()
        .0
        .lock()
        .map_err(|_| "Обработка недоступна")?
        .as_ref()
        .filter(|job| job.id == id)
    {
        job.cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
