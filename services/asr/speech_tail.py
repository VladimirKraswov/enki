"""Conservative endpointing with the official GigaAM VAD (optional CPU path)."""
import json
import math
import threading
from pathlib import Path

RATE = 16000
FRAME_BYTES = 4


def tail_cut(audio_samples, probs, step, *, pad=0.30, min_removed=0.30):
    """Return a sample boundary, or keep the whole clip on uncertain evidence."""
    if not probs or not math.isfinite(step) or step <= 0:
        return audio_samples
    if any(not math.isfinite(p) or not 0 <= p <= 1 for p in probs):
        return audio_samples
    # Only trust short quiet tails when some real speech was positively identified.
    if max(probs) < 0.5 or abs(len(probs) * step * RATE - audio_samples) > 3 * step * RATE:
        return audio_samples
    last_possible = max(i for i, p in enumerate(probs) if p >= 0.35)
    edge = math.ceil(((last_possible + 1) * step + pad) * RATE)
    return edge if audio_samples - edge >= min_removed * RATE else audio_samples


def noise_only(samples, probs, step, *, padded=True):
    # Only the short-clip VAD gets 500 ms of context on each side.
    context = RATE if padded else 0
    return (RATE // 4 <= samples <= RATE * (3 if padded else 17) and bool(probs) and
            math.isfinite(step) and 0 < step <= 0.1 and
            abs(len(probs) * step * RATE - samples - context) <= 3 * step * RATE and
            all(math.isfinite(p) and 0 <= p < 0.01 for p in probs))


def speech_context(pcm, probs, step, onset, *, padded=False):
    """Record the onset and shorten only high-confidence internal silence."""
    offset = .5 if padded else 0
    if (not probs or not 0 < step <= .1 or
            abs(len(probs)*step - 2*offset - len(pcm)/(FRAME_BYTES*RATE)) > 3*step or
            any(not math.isfinite(p) or not 0 <= p <= 1 for p in probs)):
        return pcm
    voiced = [i for i,p in enumerate(probs) if p >= .5]
    if not voiced:
        return pcm
    onset.append(max(0, voiced[0]*step - offset))
    if padded:
        return pcm
    out, cursor, start = [], 0, None
    for i in range(voiced[0], voiced[-1]+1):
        if probs[i] < .01:
            if start is None:
                start = i
        elif start is not None:
            if (i-start)*step >= 1.6:
                out.append(pcm[cursor:int((start*step+.4)*RATE)*FRAME_BYTES])
                cursor = int((i*step-.4)*RATE)*FRAME_BYTES
            start = None
    return b''.join(out+[pcm[cursor:]])


class SpeechTail:
    def __init__(self, directory: str):
        import torch
        from gigaam.vad_utils import GigaAMVAD
        from safetensors.torch import load_file

        assets = Path(directory)
        self.torch = torch
        torch.set_num_threads(1)
        self.model = GigaAMVAD(json.loads((assets / 'vad_config.json').read_text()))
        self.model.load_state_dict(load_file(str(assets / 'vad.safetensors'), device='cpu'), strict=True)
        self.model.eval()
        self.lock = threading.Lock()
        with torch.inference_mode():
            probe = self.model.speech_probs(torch.zeros(RATE))
        if not probe.numel() or not torch.isfinite(probe).all():
            raise RuntimeError('GigaAM VAD self-check failed')

    def short_dictation(self, pcm: bytes, onset=None) -> bytes:
        samples = len(pcm) // FRAME_BYTES
        if not RATE // 4 <= samples <= RATE * 3 or not self.lock.acquire(blocking=False):
            return pcm
        try:
            with self.torch.inference_mode():
                signal = self.torch.frombuffer(bytearray(pcm), dtype=self.torch.float32)
                pad = self.torch.zeros(RATE // 2)
                probs = self.model.speech_probs(self.torch.cat([pad, signal, pad])).tolist()
            if noise_only(samples, probs, self.model.step_sec):
                return b''
            return speech_context(pcm, probs, self.model.step_sec, onset, padded=True) if onset is not None else pcm
        except Exception:
            return pcm
        finally:
            self.lock.release()

    def trim(self, pcm: bytes, *, onset=None) -> bytes:
        samples = len(pcm) // FRAME_BYTES
        if not RATE <= samples <= 24 * RATE or not self.lock.acquire(blocking=False):
            return pcm
        try:
            with self.torch.inference_mode():
                signal = self.torch.frombuffer(bytearray(pcm), dtype=self.torch.float32)
                probs = self.model.speech_probs(signal).tolist()
            if onset is not None and noise_only(samples, probs, self.model.step_sec, padded=False):
                return b''
            cut = tail_cut(samples, probs, self.model.step_sec)
            if onset is not None:
                compact = speech_context(pcm, probs, self.model.step_sec, onset)
                return compact[:len(compact)-(samples-cut)*FRAME_BYTES]
            return pcm[:cut * FRAME_BYTES]
        except Exception:
            # ASR must still work if preprocessing fails. Never log audio or text.
            return pcm
        finally:
            self.lock.release()
