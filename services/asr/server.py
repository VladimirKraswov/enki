#!/usr/bin/env python3
"""Small localhost HTTP service for persistent CPU-only GigaAM inference."""

from __future__ import annotations

import base64
import binascii
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave
from array import array
from contextlib import contextmanager
from pathlib import Path
from email import policy
from email.parser import BytesParser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import transcribe_cpp

if os.environ.get("ENKI_ASR_DEVELOPER_TERMS") == "1":
    from developer_terms import normalize_developer_dictation
else:
    def normalize_developer_dictation(text: str) -> str:
        return text

VAD_DIRECTORY = os.environ.get("ENKI_ASR_VAD_DIRECTORY", "")
VAD = None
if VAD_DIRECTORY:
    from speech_tail import SpeechTail

    VAD = SpeechTail(VAD_DIRECTORY)


MODEL_PATH = os.environ.get(
    "GIGAAM_MODEL",
    "/Volumes/Extend/asr/gigaam-v3-e2e-rnnt-Q8_0.gguf",
)
HOST = os.environ.get("GIGAAM_HOST", "127.0.0.1")
PORT = int(os.environ.get("GIGAAM_PORT", "18081"))
THREADS = int(os.environ.get("GIGAAM_THREADS", "8"))
MAX_AUDIO_SECONDS = float(os.environ.get("GIGAAM_MAX_AUDIO_SECONDS", "600"))
CHUNK_SECONDS = float(os.environ.get("GIGAAM_CHUNK_SECONDS", "24"))
LEADING_PAD_SECONDS = float(os.environ.get("GIGAAM_LEADING_PAD_SECONDS", "0.65"))
TRAILING_PAD_SECONDS = float(os.environ.get("GIGAAM_TRAILING_PAD_SECONDS", "0.20"))
MAX_BODY_BYTES = int(os.environ.get("GIGAAM_MAX_BODY_BYTES", str(72 * 1024 * 1024)))
SAMPLE_RATE = 16_000
F32_BYTES = 4


QUALITY_BIN = os.environ.get("ENKI_ASR_QUALITY_BIN", "")
QUALITY_MODEL = os.environ.get("ENKI_ASR_QUALITY_MODEL", "")
QUALITY_NAME = "Whisper large-v3-turbo Q5_0"
BASELINE_NAME = os.environ.get("GIGAAM_MODEL_NAME", "GigaAM-v3 e2e RNN-T Q8_0")
QUALITY_MAX_SECONDS = 24.0
QUALITY_MIN_SECONDS = 0.6
QUALITY_TIMEOUT = 20
QUALITY_THREADS = 12


class QualityPass:
    """One bounded local worker; never queue unbounded CPU work behind dictation."""

    def __init__(self, binary: str, model: str) -> None:
        self.binary = binary
        self.model = model
        self.lock = threading.Lock()

    def configured(self) -> bool:
        return bool(self.binary and self.model and os.access(self.binary, os.X_OK)
                    and Path(self.binary).is_file() and Path(self.model).is_file())

    def transcribe(self, pcm: bytes, seconds: float, baseline: str) -> str | None:
        if not baseline or not QUALITY_MIN_SECONDS <= seconds <= QUALITY_MAX_SECONDS:
            return None
        if not self.configured() or not self.lock.acquire(blocking=False):
            return None
        try:
            with tempfile.TemporaryDirectory(prefix="enki-asr-quality-") as directory:
                root = Path(directory)
                values = array("f")
                values.frombytes(pcm)
                if values.itemsize != F32_BYTES:
                    return None
                if sys.byteorder != "little":
                    values.byteswap()
                samples = array("h", (int(max(-1.0, min(1.0, v)) * 32767) for v in values))
                if sys.byteorder != "little":
                    samples.byteswap()
                with wave.open(str(root / "audio.wav"), "wb") as wav:
                    wav.setparams((1, 2, SAMPLE_RATE, 0, "NONE", "not compressed"))
                    wav.writeframes(samples.tobytes())
                # Whisper audio units are 20 ms. Leave padding and cap at the model's context.
                context = min(1500, max(256, int(seconds * 50) + 96))
                subprocess.run([
                    self.binary, "-m", self.model, "-f", str(root / "audio.wav"),
                    "-l", "ru", "-t", str(QUALITY_THREADS), "-ac", str(context),
                    "-bs", "3", "-bo", "1", "-nf", "-np", "-oj", "-of", str(root / "result"),
                ], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    check=True, timeout=QUALITY_TIMEOUT)
                with (root / "result.json").open("rb") as result:
                    raw = result.read(128 * 1024 + 1)
                if len(raw) > 128 * 1024:
                    return None
                lines = [line["text"].strip() for line in json.loads(raw)["transcription"]]
                return " ".join(line for line in lines if line) or None
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
            return None
        finally:
            self.lock.release()


QUALITY = QualityPass(QUALITY_BIN, QUALITY_MODEL)


def parse_audio_request(content_type: str, body: bytes) -> tuple[bytes, str]:
    """Accept both OpenAI-compatible multipart and the legacy JSON payload."""
    if content_type.lower().startswith("multipart/form-data"):
        envelope = (
            f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode(
                "ascii", "strict"
            )
            + body
        )
        message = BytesParser(policy=policy.default).parsebytes(envelope)
        if not message.is_multipart():
            raise ValueError("Некорректное multipart-содержимое")
        for part in message.iter_parts():
            field_name = part.get_param("name", header="content-disposition")
            if field_name != "file":
                continue
            audio = part.get_payload(decode=True) or b""
            if not audio:
                raise ValueError("Аудиофайл пуст")
            return audio, (part.get_filename() or "recording.wav")[:240]
        raise ValueError("Поле file с аудиозаписью обязательно")

    request = json.loads(body)
    encoded = request.get("audio", "")
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("Поле audio с base64-данными обязательно")
    if encoded.startswith("data:"):
        encoded = encoded.split(",", 1)[-1]
    audio = base64.b64decode(encoded, validate=True)
    if not audio:
        raise ValueError("Аудиофайл пуст")
    return audio, str(request.get("filename", "recording.wav"))[:240]


def read_chunked_body(stream, max_bytes: int) -> bytes:
    """Read RFC 9112 chunked request data while enforcing a total size limit."""
    body = bytearray()
    while True:
        size_line = stream.readline(128)
        if not size_line:
            raise ValueError("Поток chunked body неожиданно завершился")
        try:
            chunk_size = int(size_line.split(b";", 1)[0].strip(), 16)
        except ValueError as exc:
            raise ValueError("Некорректный размер HTTP chunk") from exc
        if chunk_size < 0:
            raise ValueError("Некорректный размер HTTP chunk")
        if chunk_size == 0:
            while True:
                trailer = stream.readline(8192)
                if trailer in {b"\r\n", b"\n", b""}:
                    return bytes(body)
        if len(body) + chunk_size > max_bytes:
            raise OverflowError("HTTP body превышает допустимый размер")
        chunk = stream.read(chunk_size)
        if len(chunk) != chunk_size:
            raise ValueError("HTTP chunk получен не полностью")
        body.extend(chunk)
        if stream.read(2) != b"\r\n":
            raise ValueError("Некорректное завершение HTTP chunk")


DICTATION_FILES = ('dictation.webm', 'dictation.m4a', 'dictation.ogg', 'dictation.wav')
# Only an isolated short sentence, never an in-sentence word, number or code.
TERMINAL_WORD = re.compile(r'(.+[.!?…])\s+[А-Яа-яЁёA-Za-z]{1,12}[.!?…]?')


class ASREngine:
    def __init__(self) -> None:
        started = time.perf_counter()
        self.model = transcribe_cpp.Model(MODEL_PATH, backend="cpu")
        self.lock = threading.Lock()
        self.admission = threading.Lock()
        self.foreground = 0
        self.loaded_seconds = time.perf_counter() - started
        self.arch = self.model.arch
        self.variant = self.model.variant
        self.backend = self.model.backend
        warmup_started = time.perf_counter()
        warmup_audio = b"\x00" * int(1.5 * SAMPLE_RATE) * F32_BYTES
        with self.model.session(n_threads=THREADS) as session:
            session.run(warmup_audio, language="ru", timestamps="none")
        self.warmup_seconds = time.perf_counter() - warmup_started
        print(
            f"GigaAM startup warmup completed in {self.warmup_seconds:.3f}s",
            flush=True,
        )

    @contextmanager
    def primary_slot(self):
        with self.admission:
            self.foreground += 1
        try:
            with self.lock:
                yield
        finally:
            with self.admission:
                self.foreground -= 1

    def verify_start(self, session, text, pcm, first_ms, onset):
        if (not onset or first_ms is None or not text or len(pcm) > SAMPLE_RATE * F32_BYTES * 17
                or first_ms / 1000 - LEADING_PAD_SECONDS - onset[0] < .46):
            return text
        # VAD reports speech well before the first decoded token. Accept only
        # an identical single extra leading word with the entire old suffix intact.
        candidate = None
        for lead in (.291, .927):
            with self.admission:
                if self.foreground > 1:
                    return text
            try:
                probe = bytes(int(lead*SAMPLE_RATE)*F32_BYTES) + pcm + bytes(SAMPLE_RATE)
                value = session.run(probe, language='ru', timestamps='none').text.strip()
            except Exception:
                return text
            word, _, rest = value.partition(' ')
            if not word.isalpha() or rest.casefold() != text.casefold() or (candidate and candidate != value):
                return text
            candidate = value
        return candidate or text

    def verify_ending(self, session, text: str, original: bytes) -> str:
        match = TERMINAL_WORD.fullmatch(text)
        if not match or len(original) > min(17, CHUNK_SECONDS - 1.5) * SAMPLE_RATE * F32_BYTES:
            return text
        prefix = match[1]
        # Shift the encoder frame alignment without cutting ANY decoded samples.
        # Do not hold the primary queue for a second opinion when another user waits.
        for lead, tail in ((0.317, 0.41), (0.843, 0.52)):
            with self.admission:
                if self.foreground > 1:
                    return text
            probe = bytes(int(lead * SAMPLE_RATE) * F32_BYTES) + original + bytes(int(tail * SAMPLE_RATE) * F32_BYTES)
            try:
                if session.run(probe, language='ru', timestamps='none').text.strip() != prefix:
                    return text
            except Exception:
                return text
        return prefix

    def refine(self, encoded_audio: bytes) -> str:
        # This private mode only accepts Enki's small, already-normalized PCM.
        # No decoder, temporary file, optional Whisper pass or queued ASR work.
        if len(encoded_audio) > 44 + SAMPLE_RATE * 6 * 2:
            return ""
        try:
            with wave.open(io.BytesIO(encoded_audio), "rb") as wav:
                if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, SAMPLE_RATE):
                    return ""
                count = wav.getnframes()
                if not SAMPLE_RATE <= count <= 6 * SAMPLE_RATE:
                    return ""
                raw = wav.readframes(count)
        except (EOFError, ValueError, wave.Error):
            return ""
        if len(raw) != count * 2:
            return ""
        with self.admission:
            if self.foreground or not self.lock.acquire(blocking=False):
                return ""
        try:
            samples = array("h", raw)
            if sys.byteorder != "little":
                samples.byteswap()
            pcm = array("f", (sample / 32768 for sample in samples))
            if sys.byteorder != "little":
                pcm.byteswap()
            with self.model.session(n_threads=THREADS) as session:
                text = session.run(pcm.tobytes(), language="ru", timestamps="none").text.strip()
                return normalize_developer_dictation(text)
        finally:
            self.lock.release()

    def transcribe(self, encoded_audio: bytes, filename: str = "recording.wav") -> dict[str, object]:
        started = time.perf_counter()
        suffix = os.path.splitext(os.path.basename(filename))[1].lower()
        if (
            not suffix
            or len(suffix) > 12
            or not suffix.removeprefix(".").isalnum()
        ):
            suffix = ".audio"
        try:
            # MP4/M4A recordings commonly keep their moov index at the end.
            # FFmpeg cannot seek to that index when stdin is used, so decode
            # from a bounded temporary file instead.
            with tempfile.NamedTemporaryFile(
                mode="w+b",
                prefix="cyberchat-asr-",
                suffix=suffix,
            ) as source:
                source.write(encoded_audio)
                source.flush()
                decoded = subprocess.run(
                    [
                        "/usr/bin/ffmpeg",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-protocol_whitelist",
                        "file,pipe",
                        "-format_whitelist",
                        "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav,ogg,flac,aac",
                        "-i",
                        source.name,
                        "-t",
                        str(MAX_AUDIO_SECONDS + 0.15),
                        "-map_metadata",
                        "-1",
                        "-vn",
                        "-ac",
                        "1",
                        "-ar",
                        str(SAMPLE_RATE),
                        "-f",
                        "f32le",
                        "pipe:1",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    check=False,
                    timeout=max(30.0, MAX_AUDIO_SECONDS * 2.0),
                )
        except subprocess.TimeoutExpired as exc:
            raise ValueError("Аудио не удалось декодировать за допустимое время") from exc

        if decoded.returncode != 0:
            detail = decoded.stderr.decode("utf-8", "replace").strip()[-400:]
            raise ValueError(f"FFmpeg не распознал формат аудио: {detail or 'unknown error'}")
        if len(decoded.stdout) % F32_BYTES:
            raise ValueError("Декодер вернул повреждённый PCM-буфер")

        samples = len(decoded.stdout) // F32_BYTES
        audio_seconds = samples / SAMPLE_RATE
        # Preserve CT201 progressive dictation: accept short valid audio chunks.
        if audio_seconds > MAX_AUDIO_SECONDS + 0.05:
            raise ValueError(
                f"Запись длится {audio_seconds:.1f} с; максимум {MAX_AUDIO_SECONDS:.0f} с"
            )

        decode_seconds = time.perf_counter() - started
        infer_started = time.perf_counter()
        content_seconds = max(
            1.0, CHUNK_SECONDS - LEADING_PAD_SECONDS - TRAILING_PAD_SECONDS
        )
        content_bytes = int(content_seconds * SAMPLE_RATE) * F32_BYTES
        leading_silence = b"\x00" * int(LEADING_PAD_SECONDS * SAMPLE_RATE) * F32_BYTES
        trailing_silence = b"\x00" * int(TRAILING_PAD_SECONDS * SAMPLE_RATE) * F32_BYTES
        pcm = decoded.stdout
        onset = []
        # Quality refinement uses its own explicit window; only the primary
        # recognizer path should see VAD endpointing, not the archived input.
        if VAD is not None:
            # Short Enki dictation: preserve every speech sample, including
            # trailing low-confidence syllables. Skip only confident non-speech.
            if filename in DICTATION_FILES and audio_seconds <= 3:
                pcm = VAD.short_dictation(pcm, onset)
            elif filename in DICTATION_FILES:
                pcm = VAD.trim(pcm, onset=onset)
            else:
                pcm = VAD.trim(pcm)
        raw_chunks = [
            pcm[offset : offset + content_bytes]
            for offset in range(0, len(pcm), content_bytes)
        ]
        if len(raw_chunks) > 1 and len(raw_chunks[-1]) < int(0.3 * SAMPLE_RATE) * F32_BYTES:
            raw_chunks[-2] += raw_chunks.pop()
        chunks = [leading_silence + chunk + trailing_silence for chunk in raw_chunks]
        results = []
        with self.primary_slot():
            with self.model.session(n_threads=THREADS) as session:
                for chunk in chunks:
                    results.append(
                        session.run(
                            chunk,
                            language="ru",
                            timestamps="token" if onset else "none",
                        )
                    )
                baseline = " ".join(result.text.strip() for result in results if result.text.strip())
                if filename in DICTATION_FILES and len(results) == 1:
                    tokens = getattr(results[0], 'tokens', ())
                    first_ms = tokens[0].t0_ms if tokens else None
                    if TERMINAL_WORD.fullmatch(baseline):
                        baseline = self.verify_ending(session, baseline, decoded.stdout)
                    else:
                        baseline = self.verify_start(session, baseline, decoded.stdout, first_ms, onset)
        infer_seconds = time.perf_counter() - infer_started
        improved = QUALITY.transcribe(decoded.stdout, audio_seconds, baseline) if pcm else None
        total_seconds = time.perf_counter() - started
        return {
            "text": normalize_developer_dictation(improved or baseline),
            "language": next((result.language for result in results if result.language), "ru"),
            "duration_seconds": round(audio_seconds, 3),
            "processing_seconds": round(total_seconds, 3),
            "inference_seconds": round(infer_seconds, 3),
            "decode_seconds": round(decode_seconds, 3),
            "realtime_factor": round(audio_seconds / max(total_seconds, 0.001), 2),
            "inference_realtime_factor": round(
                audio_seconds / max(infer_seconds, 0.001), 2
            ),
            "format": "pcm_f32le_16000_mono",
            "model": QUALITY_NAME if improved else BASELINE_NAME,
            "chunks": len(chunks),
            "leading_padding_seconds": LEADING_PAD_SECONDS,
            "trailing_padding_seconds": TRAILING_PAD_SECONDS,
            "vad_tail_removed_seconds": round((len(decoded.stdout) - len(pcm)) / (SAMPLE_RATE * F32_BYTES), 3),
            "timings": {
                "mel_ms": round(sum(result.timings.mel_ms for result in results), 2),
                "encode_ms": round(
                    sum(result.timings.encode_ms for result in results), 2
                ),
                "decode_ms": round(
                    sum(result.timings.decode_ms for result in results), 2
                ),
            },
        }


ENGINE = ASREngine()


class Handler(BaseHTTPRequestHandler):
    server_version = "colibri-gigaam-asr/1"

    def log_message(self, fmt: str, *args: object) -> None:
        print(
            f"{self.log_date_time_string()} {self.client_address[0]} {fmt % args}",
            flush=True,
        )

    def _json(self, status: int, payload: dict[str, object]) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
            "utf-8"
        )
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") not in {"", "/health"}:
            self._json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return
        self._json(
            HTTPStatus.OK,
            {
                "status": "ok",
                "model": BASELINE_NAME,
                "quality_pass_configured": QUALITY.configured(),
                "quality_max_audio_seconds": QUALITY_MAX_SECONDS,
                "arch": ENGINE.arch,
                "variant": ENGINE.variant,
                "backend": ENGINE.backend,
                "threads": THREADS,
                "max_audio_seconds": MAX_AUDIO_SECONDS,
                "chunk_seconds": CHUNK_SECONDS,
                "vad": "GigaAM VAD" if VAD is not None else None,
                "developer_terms": os.environ.get("ENKI_ASR_DEVELOPER_TERMS") == "1",
                "leading_padding_seconds": LEADING_PAD_SECONDS,
                "trailing_padding_seconds": TRAILING_PAD_SECONDS,
                "loaded_seconds": round(ENGINE.loaded_seconds, 3),
                "warmup_seconds": round(ENGINE.warmup_seconds, 3),
            },
        )

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Allow", "GET, POST, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _read_request_body(self) -> bytes:
        transfer_encoding = self.headers.get("Transfer-Encoding", "").lower()
        if "chunked" in {value.strip() for value in transfer_encoding.split(",")}:
            return read_chunked_body(self.rfile, MAX_BODY_BYTES)

        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise ValueError("Некорректный Content-Length") from exc
        if content_length <= 0:
            raise ValueError("Тело запроса пусто")
        if content_length > MAX_BODY_BYTES:
            raise OverflowError("HTTP body превышает допустимый размер")
        return self.rfile.read(content_length)

    def do_POST(self) -> None:  # noqa: N802
        if self.path.rstrip("/") not in {
            "/transcribe",
            "/v1/audio/transcriptions",
        }:
            self._json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return

        try:
            body = self._read_request_body()
            audio, filename = parse_audio_request(
                self.headers.get("Content-Type", ""),
                body,
            )
            if filename == "enki-refine.wav":
                self._json(HTTPStatus.OK, {"text": ENGINE.refine(audio)})
                return
            result = ENGINE.transcribe(audio, filename)
            result["filename"] = filename
            self._json(HTTPStatus.OK, result)
        except OverflowError:
            self._json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": "body_too_large", "max_bytes": MAX_BODY_BYTES},
            )
        except (ValueError, TypeError, json.JSONDecodeError, binascii.Error) as exc:
            self._json(
                HTTPStatus.BAD_REQUEST,
                {"error": "invalid_audio", "message": str(exc)},
            )
        except BrokenPipeError:
            return
        except Exception as exc:  # keep the daemon alive and return a useful error
            self._json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": "transcription_failed", "message": str(exc)},
            )


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(
        json.dumps(
            {
                "event": "ready",
                "host": HOST,
                "port": PORT,
                "model": MODEL_PATH,
                "backend": ENGINE.backend,
                "threads": THREADS,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    server.serve_forever(poll_interval=0.25)


if __name__ == "__main__":
    main()
