# CPU GigaAM service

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

Valid decoded clips use the existing leading/trailing inference padding even
when shorter than 150 ms. No decoded sample is discarded. Zero decoded samples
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
