"""Optional private GigaAM preview: two independent decoders, no files or history."""
import array
import io
import json
import os
import queue
import threading
import wave
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import transcribe_cpp
from developer_terms import normalize_developer_dictation

LIMIT = 210000
POOL = queue.Queue(2)
ADMIT = threading.BoundedSemaphore(4)


def decode(body, content_type):
    if not content_type.startswith('multipart/form-data') or '\n' in content_type or '\r' in content_type:
        raise ValueError()
    message = BytesParser(policy=default).parsebytes(b'Content-Type: '+content_type.encode('ascii')+b'\r\n\r\n'+body)
    data = next(p.get_payload(decode=True) for p in message.iter_parts() if p.get_param('name', header='content-disposition') == 'file')
    with wave.open(io.BytesIO(data)) as w:
        n = w.getnframes()
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (16000, 1, 2) or not 8000 <= n <= 96000:
            raise ValueError()
        pcm = array.array('h', w.readframes(n))
    if len(pcm) != n:
        raise ValueError()
    if max(map(abs, pcm)) < 120:
        return ''
    # Keep initial phonemes away from the encoder boundary, also for full windows.
    samples = bytes(4800 * 4) + array.array('f', (x / 32768 for x in pcm)).tobytes() + bytes(1600 * 4)
    model = POOL.get(timeout=0.4)
    try:
        with model.session(n_threads=6) as session:
            text = session.run(samples, language='ru', timestamps='none').text.strip()
            return normalize_developer_dictation(text)
    finally:
        POOL.put(model)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, text=''):
        body = json.dumps({'text': text, 'model': 'GigaAM-v4-preview', 'workers': 2}).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(200 if self.path == '/health' else 404)

    def do_POST(self):
        if self.path != '/v1/audio/transcriptions' or self.headers.get('Origin'):
            return self.reply(403)
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= LIMIT or self.headers.get('Transfer-Encoding'):
                return self.reply(413)
            text = decode(self.rfile.read(length), self.headers.get('Content-Type', ''))
        except queue.Empty:
            return self.reply(429)
        except (ValueError, EOFError, StopIteration, TypeError, wave.Error):
            return self.reply(400)
        except Exception:
            return self.reply(500)
        self.reply(200, text)


class Server(ThreadingHTTPServer):
    def verify_request(self, request, client_address):
        request.settimeout(4)
        clients = {'127.0.0.1', os.environ['PREVIEW_CLIENT']}
        clients.update(value.strip() for value in os.environ.get('PREVIEW_CLIENTS', '').split(',') if value.strip())
        return client_address[0] in clients and ADMIT.acquire(False)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            ADMIT.release()


if __name__ == '__main__':
    for _ in range(2):
        POOL.put(transcribe_cpp.Model(os.environ['GIGAAM_MODEL'], backend='cpu'))
    Server((os.environ.get('PREVIEW_HOST', '127.0.0.1'), int(os.environ.get('PREVIEW_PORT', '18089'))), Handler).serve_forever()
