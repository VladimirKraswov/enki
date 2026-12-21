# CPU GigaAM service

## Optional preview pilot

`live_preview.py` is a separate service, not a replacement for `server.py`. Uses the same transcribe.cpp library, Python bindings, `developer_terms.py` and `GIGAAM_MODEL` v4 file, with two independent CPU model instances (6 threads each). `PREVIEW_HOST` defaults to loopback on port 18089. Set `PREVIEW_CLIENT` to the participating workstation IP. Optional comma-separated `PREVIEW_CLIENTS` adds specific owner clients; CT201 uses `/etc/systemd/system/enki-live-pilot.service.d/99-web-preview.conf` to additionally allow Hub `192.168.31.223` for Web preview. Removing that override and restarting only the preview service restores workstation-only access; `/opt/enki-ending-303/live_preview.py.pre-web316` preserves the pre-Web code. Only for a trusted LAN: source filtering is not authentication, HTTP audio is not encrypted. No audio or text logs. For rollback disable `enki-live-pilot` and turn the option off locally. The main service never depends on the pilot.

The main-window switch in Settings → Dictation is shown only on a Mac opted in with an empty regular `giga-preview.enabled` file in the Enki data directory. Off by default, localStorage only, standard Russian endpoint only. Every ~500 ms a bounded PCM snapshot (at most six seconds, one outstanding request per capture) is recognised independently; this is incremental re-decoding, not streaming decoder state. After three errors the preview stops for this recording. The normal journal retains the authoritative audio, and only final text enters the editable draft. Live mode uses earlier pause detection and conservative developer-term normalization.

## Short dictation boundaries (2.0.297)

As of 2.0.303 the main and preview services on CT201 use separate `98-enki-ending.conf` overrides pointing to `/opt/enki-ending-303/`. Move those two overrides outside their drop-in directories, reload systemd and restart only the idle ASR services to roll back. The installed transcribe.cpp reports supports_streaming=false. The preview keeps one replaceable voiced window behind its active request. It never substitutes for final audio. For Enki dictation the VAD shortens confident internal gaps of at least 1.6 s, retaining 400 ms per side. A late first token relative to speech onset or an isolated short terminal sentence can trigger two bounded re-decodes with shifted padding; only identical single-word corrections are accepted. The terminal check takes priority. Disagreement, contention or errors preserve the baseline. No text blacklist. Identical model errors can persist. Selected Russian instrumental constructions use words for 2–4, not a general rewrite of numbers.

Previous deployment: CT201 runs the same GigaAM v4 model via `97-enki-edges.conf` and `/opt/enki-edges-297/server.py`. To roll back move only that override outside the drop-in directory, reload systemd, restart `gigaam-asr` when idle and check the endpoint. For Enki dictation containers up to three seconds the server keeps the entire waveform instead of trimming the last syllable. Only a valid padded VAD grid with all probabilities below 0.01 can reject a 250–3000 ms clip as non-speech; uncertain input passes through. No text blacklist. The client asks for 250 ms recorder checkpoints, retains 500 ms on manual stop even before ready, and waits for queued final journal reads. From Enki 2.0.307 both modes use a minimum 5-second clip age and 900 ms pause for natural rotation, or a 15-second forced rotation with overlap. Preview continues independently; short final text can be delayed until the minimum age or manual stop. Preliminary hypotheses are never committed as final text.

## Primary service

CT201 currently runs **GigaAM v4 E2E RNN-T Q8_0** with transcribe.cpp v0.6.0
on CPU (8 threads); the previous v3 runtime and weights remain available for
rollback. The service drop-in `60-enki-gigaam-v4.conf` selects an isolated native
library (`TRANSCRIBE_LIBRARY`), Python bindings (`PYTHONPATH`), model file
(`GIGAAM_MODEL`), and response label (`GIGAAM_MODEL_NAME`). The v4 model
SHA-256 is `debd6179b9948beba5c60c0944285e577f732610dd50dee1233884e4b46e3e29`.
Enki keeps the same URL and request model field. The optional Whisper pass is
**off**. Roll back by backing up and removing only this drop-in, reloading
systemd and restarting `gigaam-asr`; verify v3 in health and an API response.

The default Enki client can send a second, best-effort seam check named
`enki-refine.wav` to the same endpoint. It accepts only 16 kHz mono PCM16 WAV,
1–6 seconds, and returns empty text instead of queuing behind a primary request.
It does not persist the WAV or use Whisper. A seam already running cannot be
preempted in GigaAM; it is bounded by the small input. Other filenames keep the
standard transcription path.

`server.py` tracks the deployed CPU-only service used by Enki dictation. It
requires the separately installed `transcribe_cpp`, its GigaAM model and ffmpeg;
these dependencies and model weights are not included in client updates.
Deployment supplies the existing model path, bind address and worker environment.

Optional quality pass: set `ENKI_ASR_QUALITY_BIN` to an absolute path to a
reviewed CPU `whisper-cli` and `ENKI_ASR_QUALITY_MODEL` to a verified multilingual
Whisper large-v3-turbo Q5_0 model. CT201 was tested with whisper.cpp v1.9.6,
commit `96ec4d9823e9d0211944172da35f9f29134af990`, and the model SHA-256
`394221709cd5ad1f40c46e6031ca61b88931e6e088c188294c6d5a55ffa7e2`.
No audio or text is sent off the service. The multilingual pass does not
translate to English: it transcribes Russian speech with code-switching.
Only nonempty GigaAM results on clips of 0.6–24 s are eligible; at most one
Whisper process runs at once, with a 20 s deadline. On contention, failure,
empty result or clips outside the window, GigaAM remains the response. Health
reports whether the pass is configured, and the response `model` identifies the
engine actually used. Quality can be disabled by removing those two environment
variables; no client configuration change is needed.

**GigaAM VAD** is enabled for CT201 via `95-enki-gigaam-vad.conf`, using an
isolated CPU virtualenv (PyTorch/torchaudio 2.9.1 CPU) and official GigaAM source
`e9bbf2e773eedd217c6f0d3b89b9728c41332b7d`. `ENKI_ASR_VAD_DIRECTORY` locates
`vad_config.json` and `vad.safetensors` from model revision
`9fe3ebf50c9e0cce5eed60d546938632238b6a96`; checkpoint SHA-256
`fd8dfeba717992416d7f76689977c4ae9e9cc99737c1853ed625355b9f2bf692`.
It analyzes primary clips of 1–24 s on one CPU thread. Only the final confidently
non-speech interval is shortened, preserving 300 ms of original sound past
possible speech. Internal pauses, seam refinement, uncertain clips and clips
below the minimum size are not trimmed. Health reports the detector; responses
report `vad_tail_removed_seconds`. To disable VAD without changing v4 or its
weights, archive only the `95-…` drop-in, reload systemd and restart `gigaam-asr`
in idle. Verify live recognition at the original URL.

**Developer terms** are enabled on CT201 via `96-enki-developer-terms.conf`
(`ENKI_ASR_DEVELOPER_TERMS=1`). `developer_terms.py` normalizes an allowlist of
unambiguous spellings on both the primary and seam paths. It joins separately
recognized single digits only after a singular Russian port cue with an explicit
sentence boundary or clip end, within 1–65535; it preserves grouped numbers,
IP addresses, versions and unknown terms. The health response reports whether
this layer is enabled. To roll it back without disabling VAD, archive only the
`96-…` drop-in, reload systemd and restart `gigaam-asr` in idle.

Valid decoded clips keep the existing leading/trailing inference padding even
when shorter than 150 ms. Zero decoded samples
returns empty text without inference; invalid containers and malformed PCM remain
errors. Enki permits empty results only for progressive dictation, saves failed
segments, and never interprets an arbitrary HTTP 400 as success.

Run `python3 -m unittest discover -s services/asr/tests`. Tests use a fixture
model and ffmpeg outputs, require no model weights/GPU, and are a canonical
release gate. Client source/hot publication does not deploy this service.

Service rollout: compare the live source digest to the reviewed baseline,
validate the candidate, keep a private rollback copy, verify no active ASR
connections, replace atomically and restart only the ASR unit. Preserve model,
CPU execution, environment and network routing. Verify synthetic short silence,
normal Russian speech and corrupt-container rejection through the actual API.
On startup failure restore the previous source and restart the unit. Never use
owner recordings as release fixtures or restart agent/inference services.
