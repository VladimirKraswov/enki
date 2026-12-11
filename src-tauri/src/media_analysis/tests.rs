use super::*;

#[test]
fn timed_speech_is_clamped_sorted_and_does_not_invent_speakers() {
    let lines = ordered_speech(br#"{"transcription":[{"offsets":{"from":890,"to":1100},"text":" end "},{"offsets":{"from":-4,"to":900},"text":"bad"},{"offsets":{"from":10,"to":700},"text":"start"}]}"#, 1000).unwrap();
    assert_eq!(
        lines,
        [
            Speech {
                start_ms: 10,
                end_ms: 700,
                text: "start".into(),
                speaker: None
            },
            Speech {
                start_ms: 890,
                end_ms: 1000,
                text: "end".into(),
                speaker: None
            }
        ]
    );
    assert_eq!(frame_timestamps(b"[Parsed_showinfo] n: 0 pts: 5 pts_time:0.28\n[not-filter] pts_time:10\n[Parsed_showinfo] n: 1 pts: 50 pts_time:4.01"), [280, 4010]);
}

#[test]
fn default_stream_wins_and_embedded_cover_is_not_video() {
    let probe: Probe = serde_json::from_str(r#"{"format":{},"streams":[{"index":0,"codec_type":"video","disposition":{"attached_pic":1}},{"index":1,"codec_type":"audio"},{"index":2,"codec_type":"audio","disposition":{"default":1}}]}"#).unwrap();
    assert_eq!(primary(&probe, "video"), None);
    assert_eq!(primary(&probe, "audio"), Some(2));
}

// Opt-in codec acceptance, not a system dependency of the ordinary release gates.
#[test]
#[ignore = "requires system FFmpeg/FFprobe; set ENKI_TEST_FFMPEG to its absolute path"]
fn live_browser_and_mac_recordings() {
    let ffmpeg = PathBuf::from(std::env::var_os("ENKI_TEST_FFMPEG").unwrap());
    let tmp = tempfile::tempdir().unwrap();
    let cancel = AtomicBool::new(false);
    let deadline = Instant::now() + Duration::from_secs(90);
    for (name, video, audio, args) in [
        (
            "Screen Recording — No Microphone.mov",
            true,
            false,
            vec!["-c:v", "libx264"],
        ),
        (
            "Screen Recording — Microphone.mov",
            true,
            true,
            vec!["-c:v", "libx264", "-c:a", "aac"],
        ),
        (
            "Browser.mp4",
            true,
            true,
            vec!["-c:v", "libx264", "-c:a", "aac"],
        ),
        (
            "Browser.webm",
            true,
            true,
            vec!["-c:v", "libvpx-vp9", "-c:a", "libopus"],
        ),
        (
            "Browser.mkv",
            true,
            true,
            vec!["-c:v", "libx264", "-c:a", "libopus"],
        ),
        ("Browser.m4a", false, true, vec!["-c:a", "aac"]),
        ("Browser.mp3", false, true, vec!["-c:a", "libmp3lame"]),
        ("Browser.opus", false, true, vec!["-c:a", "libopus"]),
        (
            "Browser.ogg",
            false,
            true,
            vec!["-ac", "2", "-c:a", "vorbis", "-strict", "-2"],
        ),
        ("Browser.wav", false, true, vec!["-c:a", "pcm_s16le"]),
        ("Browser.flac", false, true, vec!["-c:a", "flac"]),
    ] {
        let path = tmp.path().join(name);
        let mut generate = Command::new(&ffmpeg);
        generate.args(["-hide_banner", "-loglevel", "error"]);
        if video {
            generate.args(["-f", "lavfi", "-i", "color=black:s=320x240:r=8:d=3[black];color=white:s=320x240:r=8:d=2[white];[black][white]concat=n=2:v=1:a=0"]);
        }
        if audio {
            generate.args(["-f", "lavfi", "-i", "sine=frequency=440:duration=5"]);
        }
        generate.args(args).arg(&path);
        run(&mut generate, deadline, &cancel, name).unwrap();
        let probe = probe_media(&ffmpeg, &path, deadline, &cancel).unwrap();
        assert_eq!(primary(&probe, "audio").is_some(), audio, "{name}");
        assert_eq!(primary(&probe, "video").is_some(), video, "{name}");
        let scratch = tempfile::tempdir_in(tmp.path()).unwrap();
        let work = Pipeline {
            ffmpeg: ffmpeg.clone(),
            path: &path,
            tmp: scratch.path(),
            deadline,
            cancel: &cancel,
        };
        if let Some(index) = primary(&probe, "video") {
            let frames = work.frames(index, Mode::Auto, 4, 5.0).unwrap();
            assert_eq!(
                frames.iter().map(|frame| frame.at_ms).collect::<Vec<_>>(),
                [0, 3000],
                "{name}"
            );
            assert!(frames[1].data.starts_with("data:image/jpeg;base64,/9j/"));
            if name == "Browser.mp4" {
                let second = tempfile::tempdir().unwrap();
                let overview = Pipeline {
                    tmp: second.path(),
                    ffmpeg: work.ffmpeg.clone(),
                    ..work
                }
                .frames(index, Mode::Overview, 4, 5.0)
                .unwrap();
                assert_eq!(
                    overview.iter().map(|frame| frame.at_ms).collect::<Vec<_>>(),
                    [0, 1250, 2500, 3750]
                );
            }
        }
        if let Some(index) = primary(&probe, "audio") {
            work.decode_audio(index, 5.0).unwrap();
            let wav = fs::read(scratch.path().join("speech.wav")).unwrap();
            assert_eq!(&wav[..4], b"RIFF", "{name}");
            assert_eq!(
                u32::from_le_bytes(wav[24..28].try_into().unwrap()),
                16_000,
                "{name}"
            );
            assert_eq!(
                u16::from_le_bytes(wav[22..24].try_into().unwrap()),
                1,
                "{name}"
            );
            assert!(wav[100..].iter().any(|&b| b != 0), "{name}");
        }
    }
    let clip = decode_clip(&ffmpeg, &tmp.path().join("Browser.mp4"), 3000).unwrap();
    assert_eq!(&clip[..4], b"RIFF");
    assert!(
        (60_000..=70_000).contains(&clip.len()),
        "last 2 s should decode from the requested timestamp"
    );
    let url = tmp.path().join("disguised.mp4");
    fs::write(&url, "#EXTM3U\n#EXTINF:4,\nhttp://127.0.0.1:1/video.ts\n").unwrap();
    assert!(probe_media(&ffmpeg, &url, deadline, &cancel).is_err());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires synthetic HEVC/AAC recording, installed whisper-cli and a multilingual GGML model"]
fn live_hevc_screen_ocr_and_russian_speech() {
    let ffmpeg = PathBuf::from(std::env::var_os("ENKI_TEST_FFMPEG").unwrap());
    let cli = PathBuf::from(std::env::var_os("ENKI_TEST_WHISPER").unwrap());
    let model = PathBuf::from(std::env::var_os("ENKI_TEST_SPEECH_MODEL").unwrap());
    let path = PathBuf::from(std::env::var_os("ENKI_TEST_SCREEN_RECORDING").unwrap());
    let tmp = tempfile::tempdir().unwrap();
    let cancel = AtomicBool::new(false);
    let deadline = Instant::now() + Duration::from_secs(90);
    let probe = probe_media(&ffmpeg, &path, deadline, &cancel).unwrap();
    let work = Pipeline {
        ffmpeg,
        path: &path,
        tmp: tmp.path(),
        deadline,
        cancel: &cancel,
    };
    let frames = work
        .frames(primary(&probe, "video").unwrap(), Mode::Auto, 4, 5.0)
        .unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].at_ms, 0);
    assert!(frames[0]
        .text
        .as_deref()
        .unwrap_or("")
        .contains("PROJECT TOTAL 42"));
    let speech = work
        .speech(
            primary(&probe, "audio").unwrap(),
            &cli,
            &model,
            "ru",
            5000,
            5.0,
        )
        .unwrap();
    let text = speech
        .iter()
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(text.to_lowercase().contains("распознавания речи"));
    assert!(speech[0].start_ms < 1000 && speech.last().unwrap().end_ms > 3000);
}

#[test]
#[ignore = "requires sherpa-onnx models and the synthetic two-voice fixture"]
fn live_two_speakers_keep_their_identity() {
    let path = PathBuf::from(std::env::var_os("ENKI_TEST_TWO_SPEAKERS").unwrap());
    let cli = PathBuf::from(std::env::var_os("ENKI_TEST_SHERPA").unwrap());
    let models = PathBuf::from(std::env::var_os("ENKI_TEST_SPEAKER_MODELS").unwrap());
    let tmp = tempfile::tempdir().unwrap();
    fs::copy(&path, tmp.path().join("speech.wav")).unwrap();
    let cancel = AtomicBool::new(false);
    let work = Pipeline {
        ffmpeg: PathBuf::new(),
        path: &path,
        tmp: tmp.path(),
        deadline: Instant::now() + Duration::from_secs(60),
        cancel: &cancel,
    };
    let mut speech: Vec<_> = [(100, 4000), (4700, 8500), (9200, 13000)]
        .into_iter()
        .map(|(start_ms, end_ms)| Speech {
            start_ms,
            end_ms,
            text: String::new(),
            speaker: None,
        })
        .collect();
    assert!(diarization::label(&work, &cli, &models, &mut speech, 14000).unwrap());
    assert_eq!(
        speech.iter().map(|line| line.speaker).collect::<Vec<_>>(),
        [Some(1), Some(2), Some(1)]
    );
}

#[cfg(unix)]
#[test]
fn stream_processing_can_cancel_an_owned_child() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("ready");
    let cancel = Arc::new(AtomicBool::new(false));
    let control = cancel.clone();
    let marker2 = marker.clone();
    let turn = std::thread::spawn(move || {
        let until = Instant::now() + Duration::from_secs(2);
        while !marker2.exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        control.store(true, Ordering::Relaxed);
        marker2.exists()
    });
    let result = process::cancellable_output(
        Command::new("/bin/sh")
            .args(["-c", r#"touch "$1"; sleep 30"#, "fixture"])
            .arg(marker),
        Instant::now() + Duration::from_secs(5),
        &cancel,
        4096,
    );
    assert!(turn.join().unwrap());
    assert_eq!(result.unwrap_err(), "Обработка отменена");
}
