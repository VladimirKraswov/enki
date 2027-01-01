"""LAN remote control relay. Hub stores snapshots and commands, never executes agents.

The Runtime on each computer remains the only executor and history authority.
This module deliberately has no inference loop and no arbitrary process API.
"""
from __future__ import annotations
import http.client
import json
import re
import threading
import time
import uuid
from urllib.parse import urlsplit

ID = re.compile(r'^[A-Za-z0-9_.:-]{1,160}$')
COMMANDS = {'queue.edit.files','queue.steer.files','provider.usage','question.reply.files','worker.cancel','worker.result','image.read', 'prompt', 'paste', 'stop', 'model.set', 'compact', 'question.reply', 'question.reject',
            'permission.reply', 'session.create', 'session.move', 'settings.update', 'queue.pause', 'queue.resume',
            'queue.remove', 'queue.hold', 'queue.edit', 'queue.release', 'queue.steer',
            'schedule.read', 'schedule.update', 'schedule.remove', 'schedule.toggle',
            'providers.refresh', 'update.check', 'update.prepare', 'update.apply'}
ASR_URL = 'http://192.168.31.59:8080/api/asr/v1/audio/transcriptions'
MAX_ASR = 25 * 1024 * 1024
PREVIEW_ASR_URL = 'http://192.168.31.59:18089/v1/audio/transcriptions'
MAX_PREVIEW_ASR = 210000


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


class Remote:
    def __init__(self, connection, lock, fault):
        self.connection, self.lock, self.Fault = connection, lock, fault
        self.changed = threading.Condition()
        with connection() as c:
            c.executescript('''
                CREATE TABLE IF NOT EXISTS remote_state(
                    device TEXT PRIMARY KEY, payload TEXT NOT NULL, updated INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS remote_detail(
                    device TEXT NOT NULL, session TEXT NOT NULL, payload TEXT NOT NULL,
                    updated INTEGER NOT NULL, PRIMARY KEY(device,session));
                CREATE TABLE IF NOT EXISTS remote_watch(
                    device TEXT PRIMARY KEY, session TEXT NOT NULL, updated INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS remote_commands(
                    id TEXT PRIMARY KEY, device TEXT NOT NULL, session TEXT, kind TEXT NOT NULL,
                    payload TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL,
                    updated INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS remote_queue ON remote_commands(device,state,created);
            ''')

            for table, column in [('remote_state','revision'),('remote_detail','revision')]:
                columns = {row[1] for row in c.execute(f'PRAGMA table_info({table})')}
                if column not in columns:
                    c.execute(f'ALTER TABLE {table} ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0')
            columns = {row[1] for row in c.execute('PRAGMA table_info(remote_state)')}
            if 'detail_revision' not in columns:
                c.execute('ALTER TABLE remote_state ADD COLUMN detail_revision INTEGER NOT NULL DEFAULT 0')

    def identity(self, value, field='id'):
        if not isinstance(value, str) or not ID.fullmatch(value):
            raise self.Fault(400, f'Некорректный идентификатор {field}.')
        return value

    def encode_bounded(self, value, limit=2 * 1024 * 1024):
        try:
            raw = encode(value)
            size = len(raw.encode('utf-8'))
        except (TypeError, ValueError):
            raise self.Fault(400, 'Некорректные данные.')
        if size > limit:
            raise self.Fault(413, 'Снимок или команда слишком велики.')
        return raw

    def sync(self, actor, data):
        # One atomic revisioned snapshot: overview and watched detail together.
        if not isinstance(data, dict) or not isinstance(data.get('overview'), dict):
            raise self.Fault(400, 'Нужен снимок устройства.')
        overview = data['overview']
        overview_raw = self.encode_bounded(overview)
        detail = data.get('detail')
        detail_raw = None
        if detail is not None:
            if not isinstance(detail, dict) or not ID.fullmatch(str(detail.get('session', ''))):
                raise self.Fault(400, 'Некорректный снимок сессии.')
            detail_raw = self.encode_bounded(detail, 4 * 1024 * 1024)
        now = int(time.time() * 1000)
        changed = False
        with self.lock, self.connection() as c:
            # Read-only image receipts are temporary, never session snapshots.
            c.execute("DELETE FROM remote_commands WHERE device=? AND kind IN ('image.read','schedule.read','provider.usage') AND state IN ('done','error') AND updated<?",(actor['id'],now-600_000))
            old = c.execute('SELECT payload,revision,detail_revision FROM remote_state WHERE device=?',(actor['id'],)).fetchone()
            revision = old['revision'] if old else 0
            detail_revision = old['detail_revision'] if old else 0
            if old is None or old['payload'] != overview_raw:
                revision += 1; changed = True
            if detail is not None:
                previous = c.execute('SELECT payload,revision FROM remote_detail WHERE device=? AND session=?',
                                     (actor['id'],detail['session'])).fetchone()
                if previous is None or previous['payload'] != detail_raw:
                    detail_revision += 1; revision += 1; changed = True
                c.execute('''INSERT INTO remote_detail(device,session,payload,updated,revision) VALUES(?,?,?,?,?)
                    ON CONFLICT(device,session) DO UPDATE SET payload=excluded.payload,updated=excluded.updated,revision=excluded.revision''',
                    (actor['id'],detail['session'],detail_raw,now,detail_revision))
            c.execute('''INSERT INTO remote_state(device,payload,updated,revision,detail_revision) VALUES(?,?,?,?,?)
                ON CONFLICT(device) DO UPDATE SET payload=excluded.payload,updated=excluded.updated,
                    revision=excluded.revision,detail_revision=excluded.detail_revision''',
                (actor['id'],overview_raw,now,revision,detail_revision))
            c.execute('UPDATE devices SET seen=?,app_version=? WHERE id=?',
                      (now,str(overview.get('version',''))[:40],actor['id']))
            watch = c.execute('SELECT session FROM remote_watch WHERE device=?',(actor['id'],)).fetchone()
            # Explicit cross-device handoffs must not run until the source
            # Workshop has yielded. Stop, replies and unrelated chats still flow.
            blocked = []
            if c.execute("SELECT 1 FROM workshop_turns WHERE state='running' AND expires>? AND device!=?",(now,actor['id'])).fetchone():
                sessions = overview.get('sessions')
                if isinstance(sessions,list):
                    blocked = [s['id'] for s in sessions[:200] if isinstance(s,dict) and s.get('workshop') is True and isinstance(s.get('id'),str)]
            rows = c.execute("""SELECT * FROM remote_commands WHERE device=? AND state IN ('queued','delivered')
                AND NOT (state='queued' AND kind='prompt' AND session IS NOT NULL AND session IN (SELECT value FROM json_each(?))
                         AND COALESCE(json_extract(payload,'$.modelPolicy'),'')='handoff') ORDER BY created LIMIT 20""",
                             (actor['id'],json.dumps(blocked))).fetchall()
            for row in rows:
                c.execute("UPDATE remote_commands SET state='delivered',updated=? WHERE id=? AND state='queued'",(now,row['id']))
        if changed:
            with self.changed:self.changed.notify_all()
        return {'commands':[{'id':r['id'],'session':r['session'],'kind':r['kind'],'payload':json.loads(r['payload'])} for r in rows],
                'watch':watch['session'] if watch else None,'serverTime':now,
                'revision':revision,'detailRevision':detail_revision}
    def complete(self, actor, data):
        if not isinstance(data, dict) or type(data.get('ok')) is not bool:
            raise self.Fault(400, 'Нужен результат команды.')
        id_ = self.identity(data.get('id'))
        result_raw = self.encode_bounded(data.get('result'), 256 * 1024)
        now = int(time.time() * 1000)
        with self.lock, self.connection() as c:
            row = c.execute('SELECT state FROM remote_commands WHERE id=? AND device=?', (id_, actor['id'])).fetchone()
            if not row:
                raise self.Fault(404, 'Команда не найдена.')
            if row['state'] in ('done', 'error'):
                return {'id': id_, 'state': row['state'], 'duplicate': True}
            state = 'done' if data['ok'] else 'error'
            c.execute('UPDATE remote_commands SET state=?,result=?,updated=? WHERE id=?',
                      (state, result_raw, now, id_))
        return {'id': id_, 'state': state}

    def overview(self, query=None):
        query = query or {}
        device = query.get('device',[''])[0]
        since_raw = query.get('since',[''])[0]
        if not device or not since_raw:
            return self._overview()
        self.identity(device,'device')
        try:since = int(since_raw)
        except (TypeError,ValueError):raise self.Fault(400,'Некорректная ревизия.')
        if since < 0:raise self.Fault(400,'Некорректная ревизия.')
        deadline = time.monotonic() + 20
        while True:
            result = self._overview()
            current = next((item for item in result['devices'] if item['id']==device),None)
            if current is None or current.get('revision',0) > since:
                result['waited'] = True; return result
            remaining = deadline-time.monotonic()
            if remaining <= 0:
                result['waited'] = True; return result
            with self.changed:self.changed.wait(min(remaining,1))
    def _overview(self):
        devices = []
        with self.connection() as c:
            rows = c.execute('''SELECT d.id,d.name,d.platform,d.app_version,d.seen,r.payload,r.updated,r.revision,r.detail_revision,a.alias
                FROM devices d LEFT JOIN remote_state r ON r.device=d.id LEFT JOIN device_aliases a ON a.device=d.id
                WHERE d.revoked=0 AND (r.payload IS NOT NULL OR d.platform IN ('macos','windows','linux')) ORDER BY d.seen DESC''').fetchall()
        now = int(time.time() * 1000)
        for row in rows:
            item = {'id': row['id'], 'name': row['alias'] or row['name'], 'alias': row['alias'], 'technicalName': row['name'], 'platform': row['platform'],
                    'appVersion': row['app_version'], 'seen': row['seen'],
                    'revision': row['revision'] or 0, 'detailRevision': row['detail_revision'] or 0,
                    'online': bool(row['payload'] and now-row['updated'] < 15_000)}
            if row['payload']:
                item['overview'] = json.loads(row['payload'])
                item['updated'] = row['updated']
            devices.append(item)
        # A pre-fix Node client could register the same host as a second
        # platform name. Keep it hidden while the live identity with that name
        # exists; its snapshots remain cached and are not deleted.
        live_names = {item['technicalName'] for item in devices if item['online']}
        devices = [item for item in devices if item['alias'] or item['online'] or item['technicalName'] not in live_names]
        return {'devices': devices, 'serverTime': now, 'authorization': 'lan-only'}

    def session(self, query):
        device = self.identity(query.get('device', [''])[0], 'device')
        session = self.identity(query.get('session', [''])[0], 'session')
        with self.connection() as c:
            row = c.execute('SELECT payload,updated,revision FROM remote_detail WHERE device=? AND session=?',
                            (device, session)).fetchone()
            commands = c.execute('SELECT id,kind,state,result,created,updated FROM remote_commands WHERE device=? AND session=? AND kind NOT IN (\'image.read\',\'schedule.read\',\'provider.usage\') ORDER BY created DESC LIMIT 30',
                                 (device, session)).fetchall()
        result = []
        for command in commands:
            item = dict(command)
            item['result'] = json.loads(item['result']) if item['result'] else None
            result.append(item)
        detail = json.loads(row['payload']) if row else None
        now = int(time.time() * 1000)
        stale = not row or now - row['updated'] > 30_000
        if detail is not None and stale:
            # History is useful as an explicitly stale last snapshot. Queue,
            # status and interactions are live authority and must not lie.
            detail = {**detail,
                'queue': {'sessionID': detail.get('session'), 'armed': False, 'pausedReason': None, 'items': [], 'corrections': []},
                'status': {'type': 'unknown'}, 'questions': [], 'permissions': [], 'snapshotStale': True}
        elif detail is not None:
            detail = {**detail, 'snapshotStale': False}
        return {'detail': detail, 'stale': stale,
                'updated': row['updated'] if row else None,
                'revision': row['revision'] if row else None, 'commands': result}

    def watch(self, data):
        device = self.identity(data.get('device'), 'device')
        session = self.identity(data.get('session'), 'session')
        with self.lock, self.connection() as c:
            c.execute('INSERT INTO remote_watch VALUES(?,?,?) ON CONFLICT(device) DO UPDATE SET session=excluded.session,updated=excluded.updated',
                      (device, session, int(time.time() * 1000)))
        return {'watching': session}

    def command(self, data):
        if not isinstance(data, dict):
            raise self.Fault(400, 'Нужна команда.')
        device = self.identity(data.get('device'), 'device')
        kind = data.get('kind')
        if kind not in COMMANDS:
            raise self.Fault(400, 'Неподдерживаемая операция.')
        session = data.get('session')
        if session is not None:
            session = self.identity(session, 'session')
        elif kind not in ('session.create', 'settings.update', 'providers.refresh', 'update.check', 'update.prepare', 'update.apply'):
            raise self.Fault(400, 'Нужна сессия.')
        id_ = data.get('id') or str(uuid.uuid4())
        self.identity(id_, 'command')
        payload = data.get('payload', {})
        if not isinstance(payload, dict):
            raise self.Fault(400, 'Нужны параметры команды.')
        if kind in ('session.create','session.move') and 'projectless' in payload:
            if type(payload['projectless']) is not bool or payload['projectless'] and ('directory' in payload or 'projectName' in payload):
                raise self.Fault(400, 'Выберите только один вариант размещения чата.')
        payload_raw = self.encode_bounded(payload, 1500 * 1024)
        now = int(time.time() * 1000)
        with self.lock, self.connection() as c:
            if not c.execute('SELECT 1 FROM devices WHERE id=? AND revoked=0', (device,)).fetchone():
                raise self.Fault(404, 'Устройство не подключено.')
            old = c.execute('SELECT * FROM remote_commands WHERE id=?', (id_,)).fetchone()
            if old:
                if old['device'] != device or old['session'] != session or old['kind'] != kind or old['payload'] != payload_raw:
                    raise self.Fault(409, 'ID команды уже использован для другой операции.')
                return self.command_card(old)
            if kind == 'session.create' and session is not None:
                raise self.Fault(400, 'Новая сессия не может ссылаться на существующий чат.')
            if kind == 'session.create' and 'projectName' in payload:
                if 'directory' in payload or not isinstance(payload['projectName'], str) or not payload['projectName'].strip():
                    raise self.Fault(400, 'Для нового проекта нужно имя, а не существующая папка.')
                target = c.execute('SELECT payload,updated FROM remote_state WHERE device=?', (device,)).fetchone()
                caps = json.loads(target['payload']).get('capabilities') if target else None
                if not target or now-target['updated'] >= 15_000 or not isinstance(caps, dict) or caps.get('createProject') is not True:
                    raise self.Fault(409, 'Устройство не подтвердило поддержку создания проекта. Обновите Enki или проверьте подключение.')
            c.execute('INSERT INTO remote_commands VALUES(?,?,?,?,?,?,?,?,?)',
                      (id_, device, session, kind, payload_raw, 'queued', None, now, now))
            row = c.execute('SELECT * FROM remote_commands WHERE id=?', (id_,)).fetchone()
        return self.command_card(row)

    def command_card(self, row):
        return {'id': row['id'], 'device': row['device'], 'session': row['session'],
                'kind': row['kind'], 'state': row['state'],
                'result': json.loads(row['result']) if row['result'] else None,
                'created': row['created'], 'updated': row['updated']}

    def api(self, method, route, query, actor, data):
        # Device Runtime transport still comes through the ordinary LAN identity;
        # browser pages use the same unauthenticated, LAN-gated Hub listener.
        if method == 'POST' and route == 'sync':
            return self.sync(actor, data)
        if method == 'POST' and route == 'complete':
            return self.complete(actor, data)
        if method == 'GET' and route == 'overview':
            return self.overview(query)
        if method == 'GET' and route == 'session':
            return self.session(query)
        if method == 'GET' and route == 'command':
            id_ = self.identity(query.get('id', [''])[0], 'command')
            with self.connection() as c:
                row = c.execute('SELECT * FROM remote_commands WHERE id=?', (id_,)).fetchone()
            if not row:
                raise self.Fault(404, 'Команда не найдена.')
            return self.command_card(row)
        if method == 'POST' and route == 'watch':
            return self.watch(data)
        if method == 'POST' and route == 'command':
            return self.command(data)
        raise self.Fault(404, 'Неизвестная операция удалённого управления.')

    def speech(self, handler):
        if handler.headers.get('Content-Type', '').split(';')[0] != 'application/json':
            raise self.Fault(415, 'Нужен JSON.')
        size = int(handler.headers.get('Content-Length', '0'))
        if handler.headers.get('Transfer-Encoding') or not 0 < size <= 8192:
            raise self.Fault(413, 'Проверьте размер фразы.')
        data = json.loads(handler.rfile.read(size))
        if not isinstance(data, dict):
            raise self.Fault(400, 'Нужен объект.')
        engine, voice, text, rate = (data.get(k) for k in ('engine', 'voice', 'text', 'rate'))
        routes = {'silero': (18083, 'xenia kseniya baya aidar eugene'),
                  'rhvoice': (18082, 'anna aleksandr aleksandr-hq arina artemiy elena evgeniy-rus irina mikhail pavel tatiana victoria vitaliy yuriy')}
        if (engine not in routes or voice not in routes[engine][1].split() or not isinstance(text, str)
                or not text.strip() or len(text) > 400 or type(rate) is not int or not 75 <= rate <= 150):
            raise self.Fault(400, 'Проверьте голос, скорость и длину фразы.')
        conn = http.client.HTTPConnection('192.168.31.59', routes[engine][0], timeout=22)
        try:
            conn.request('POST', '/speak', json.dumps(dict(text=text, voice=voice, rate=rate)).encode(), {'Content-Type': 'application/json'})
            response = conn.getresponse()
            if response.status != 200:
                raise self.Fault(502, 'Синтез речи недоступен.')
            raw = bytearray(response.read(12 * 1024 * 1024 + 1))
        except (OSError, http.client.HTTPException):
            raise self.Fault(502, 'Синтез речи недоступен.') from None
        finally:
            conn.close()
        offset = 36
        while raw[offset:offset+4] == b'LIST':
            length = int.from_bytes(raw[offset+4:offset+8], 'little')
            offset += 8 + length + length % 2
        if (len(raw) <= offset + 8 or len(raw) % 2 or raw[:4] != b'RIFF' or raw[8:16] != b'WAVEfmt '
                or raw[32:36] != b'\x02\x00\x10\x00' or raw[offset:offset+4] != b'data'):
            raise self.Fault(502, 'Некорректная запись.')
        raw[4:8] = (len(raw)-8).to_bytes(4, 'little')
        raw[offset+4:offset+8] = (len(raw)-offset-8).to_bytes(4, 'little')
        return handler.respond(200, bytes(raw), 'audio/wav')

    def asr(self, handler, preview=False):
        """Forward one owner-initiated recording to the existing GigaAM service."""
        type_ = handler.headers.get('Content-Type', '')
        if not type_.startswith('multipart/form-data; boundary='):
            raise self.Fault(415, 'Нужна multipart-запись.')
        try:
            size = int(handler.headers.get('Content-Length', '0'))
        except ValueError:
            raise self.Fault(400, 'Некорректный размер записи.')
        limit = MAX_PREVIEW_ASR if preview else MAX_ASR
        if not 0 < size <= limit or handler.headers.get('Transfer-Encoding'):
            raise self.Fault(413, 'Запись пуста или превышает допустимый размер.')
        body = handler.rfile.read(size)
        target = urlsplit(PREVIEW_ASR_URL if preview else ASR_URL)
        connection = http.client.HTTPConnection(target.hostname, target.port, timeout=15 if preview else 120)
        try:
            connection.request('POST', target.path, body=body, headers={'Content-Type': type_, 'Content-Length': str(size)})
            response = connection.getresponse()
            raw = response.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise self.Fault(502, 'ASR вернул слишком большой ответ.')
            try:
                value = json.loads(raw)
            except (ValueError, UnicodeDecodeError):
                raise self.Fault(502, 'ASR вернул некорректный JSON.')
            if not 200 <= response.status < 300:
                raise self.Fault(502, f'ASR HTTP {response.status}.')
            if not isinstance(value, dict) or not isinstance(value.get('text'), str):
                raise self.Fault(502, 'ASR не вернул текст.')
            handler.respond(200, {'text': value['text'][:200_000]})
        except (OSError, http.client.HTTPException):
            raise self.Fault(503, 'Сервис диктовки недоступен.')
        finally:
            connection.close()
