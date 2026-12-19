import importlib.util
import struct
import io
import json
import wave
import subprocess
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

class Model:
    arch = variant = backend = 'fixture'
    def __init__(self, *args, **kwargs): self.samples = []
    def session(self, **kwargs): return self
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def run(self, pcm, **kwargs):
        self.samples.append(pcm)
        return types.SimpleNamespace(text='слово', language='ru', timings=types.SimpleNamespace(mel_ms=0,encode_ms=0,decode_ms=0))

with patch.dict(sys.modules, {'transcribe_cpp': types.SimpleNamespace(Model=Model)}):
    spec = importlib.util.spec_from_file_location('asr_fixture', Path(__file__).parents[1] / 'server.py')
    server = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(server)

class ShortAudioTests(unittest.TestCase):
    def test_short_valid_audio_preserves_every_sample_and_existing_model_padding(self):
        for count in (1, 160, 1600, 8000):
            raw = struct.pack('<f', 0.1) * count
            server.ENGINE.model.samples.clear()
            with patch.object(server.subprocess, 'run', return_value=subprocess.CompletedProcess([],0,raw,b'')):
                result = server.ENGINE.transcribe(b'encoded fixture')
            self.assertEqual(result['text'], 'слово')
            self.assertEqual(result['duration_seconds'], round(count/16000,3))
            [padded] = server.ENGINE.model.samples
            start = int(server.LEADING_PAD_SECONDS*16000)*4
            self.assertEqual(padded[start:start+len(raw)],raw)
            self.assertGreater(len(padded),len(raw))
    def test_short_dictation_keeps_quiet_ending_and_skips_only_classified_noise(self):
        raw = struct.pack('<f', 0.0003) * 16000
        vad = types.SimpleNamespace(short_dictation=lambda pcm, onset: pcm, trim=lambda pcm: pcm[:-400])
        server.ENGINE.model.samples.clear()
        with patch.object(server, 'VAD', vad), patch.object(server.subprocess, 'run', return_value=subprocess.CompletedProcess([],0,raw,b'')):
            result = server.ENGINE.transcribe(b'fixture', 'dictation.m4a')
            self.assertEqual(result['text'], 'слово')
            self.assertIn(raw, server.ENGINE.model.samples[0])
            vad.short_dictation = lambda pcm, onset: b''
            self.assertEqual(server.ENGINE.transcribe(b'fixture', 'dictation.webm')['text'], '')
            self.assertEqual(len(server.ENGINE.model.samples), 1)
            self.assertEqual(server.ENGINE.transcribe(b'fixture', 'other.wav')['text'], 'слово')

    def test_missing_start_requires_early_activity_and_identical_extra_word(self):
        base = 'Работу.'
        for delay, answers, expected in [(200, [], base), (700, ['Продолжаем работу.']*2, 'Продолжаем работу.'),
                (700, ['Продолжаем работу.', 'Начинаем работу.'], base), (700, ['Продолжаем работы.'], base)]:
            model = Model()
            def run(data, **kw):
                result = model.run(data, **kw)
                result.text = answers[len(model.samples)-1]
                return result
            at = server.LEADING_PAD_SECONDS*1000 + delay
            self.assertEqual(server.ENGINE.verify_start(types.SimpleNamespace(run=run),base,b'pcm',at,[0]),expected)
            self.assertEqual(len(model.samples),len(answers))

    def test_terminal_insertions_need_two_exact_audio_rechecks(self):
        raw = struct.pack('<f', 0.1) * 32000
        def check(first, alternatives, expected, name='dictation.webm'):
            responses = iter([first, *alternatives])
            model = Model()
            def run(data, **kw):
                result = model.run(data, **kw)
                result.text = next(responses)
                return result
            with patch.object(server.ENGINE.model, 'run', side_effect=run), patch.object(server.subprocess, 'run', return_value=subprocess.CompletedProcess([],0,raw,b'')):
                result = server.ENGINE.transcribe(b'fixture', name)
            self.assertEqual(result['text'], expected)
            self.assertEqual(len(model.samples),1+len(alternatives))
            self.assertEqual(len(set(model.samples)),len(model.samples))
            for data in model.samples: self.assertIn(raw,data)
        for word in ['Okay','Да','Сбер','Окей','Завтра']:
            first = 'Продолжаем. '+word+'.'
            check(first,['Продолжаем.','Продолжаем.'],'Продолжаем.')
            check(first,[first],first)
            check(first,['Продолжаем.',first],first)
            check(first,['Продолжим.'],first)
            check(first,[],first,'other.wav')
            check(word+'.',[],word+'.')
        check('Версия 2.3.',[],'Версия 2.3.')
        check('Это Сбер.',[],'Это Сбер.')
        check('Продолжаем. Не удалять.',[],'Продолжаем. Не удалять.')

    def test_zero_decoded_samples_are_empty_without_model_inference(self):
        server.ENGINE.model.samples.clear()
        with patch.object(server.subprocess, 'run', return_value=subprocess.CompletedProcess([],0,b'',b'')):
            result = server.ENGINE.transcribe(b'valid empty container')
        self.assertEqual(result['text'],'')
        self.assertEqual(result['chunks'],0)
        self.assertEqual(server.ENGINE.model.samples,[])
    def test_broken_container_and_pcm_remain_errors(self):
        for completed in [subprocess.CompletedProcess([],1,b'',b'invalid format'),subprocess.CompletedProcess([],0,b'x',b'')]:
            with patch.object(server.subprocess,'run',return_value=completed):
                with self.assertRaises(ValueError): server.ENGINE.transcribe(b'bad')

class QualityPassTests(unittest.TestCase):
    def test_exact_samples_and_mixed_language_text(self):
        engine = server.QualityPass('/fixture/whisper-cli', '/fixture/model.bin')
        raw = struct.pack('<fff', 0.0, -0.5, 1.0) * 4000

        def run(args, **options):
            self.assertEqual(options['timeout'], server.QUALITY_TIMEOUT)
            self.assertIn('-nf', args)
            path = args[args.index('-f') + 1]
            with wave.open(path, 'rb') as wav:
                self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getnframes()), (16000, 1, 12000))
                self.assertEqual(struct.unpack('<hhh', wav.readframes(3)), (0, -16383, 32767))
            Path(args[-1] + '.json').write_text(json.dumps({'transcription': [{'text': 'GitHub API, порт 8080.'}]}))

        with patch.object(engine, 'configured', return_value=True), patch.object(server.subprocess, 'run', side_effect=run):
            self.assertEqual(engine.transcribe(raw, 0.75, 'гитхаб'), 'GitHub API, порт 8080.')

    def test_quality_failure_and_busy_do_not_block_the_baseline(self):
        engine = server.QualityPass('/fixture/whisper-cli', '/fixture/model.bin')
        raw = struct.pack('<f', 0.1) * 16000
        with patch.object(engine, 'configured', return_value=True), patch.object(server.subprocess, 'run', side_effect=subprocess.TimeoutExpired('whisper', 20)) as run:
            self.assertIsNone(engine.transcribe(raw, 1, 'текст'))
            self.assertIsNone(engine.transcribe(raw, 1, ''))
            self.assertIsNone(engine.transcribe(raw, 30, 'текст'))
            with engine.lock:
                self.assertIsNone(engine.transcribe(raw, 1, 'текст'))
            run.assert_called_once()

    def test_refinement_is_bounded_and_never_queues_behind_primary(self):
        audio = io.BytesIO()
        with wave.open(audio, 'wb') as wav:
            wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            wav.writeframes(struct.pack('<h', 8192) * 16000)
        engine = server.ENGINE
        engine.model.samples.clear()
        with engine.primary_slot():
            self.assertEqual(engine.refine(audio.getvalue()), '')
        self.assertEqual(engine.refine(audio.getvalue()[:-1]), '')
        self.assertEqual(engine.refine(b'x' * 193000), '')
        self.assertEqual(engine.model.samples, [])
        self.assertEqual(engine.refine(audio.getvalue()), 'слово')
        self.assertEqual(engine.model.samples, [struct.pack('<f', 0.25) * 16000])

    def test_production_transport_accepts_legacy_multipart_and_chunked_audio(self):
        body = b'--unit\r\nContent-Disposition: form-data; name="file"; filename="fixture.m4a"\r\n\r\naudio\r\n--unit--\r\n'
        self.assertEqual(server.parse_audio_request('multipart/form-data; boundary=unit', body), (b'audio', 'fixture.m4a'))
        self.assertEqual(server.read_chunked_body(io.BytesIO(b'2\r\nab\r\n0\r\n\r\n'), 2), b'ab')
        with self.assertRaises(OverflowError):
            server.read_chunked_body(io.BytesIO(b'3\r\nabc\r\n0\r\n\r\n'), 2)


if __name__=='__main__':unittest.main()
