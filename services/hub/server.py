#!/usr/bin/env python3
"""Enki's private, single-account LAN catalog and observability store.
No agent loop, inference, execution of uploaded files, or external reporting.
"""
from __future__ import annotations
import base64, contextlib, math, argparse, hashlib, http.cookies, ipaddress, json, os, re, secrets, sqlite3, ssl, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from urllib.parse import parse_qs, urlsplit
import importlib.util
import sys


def _load(name: str, filename: str):
    """Load a sibling module by path. Registration before execution matters: a module
    that declares dataclasses resolves its own class annotations through sys.modules."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_memory_module = _load('enki_memory', 'memory.py')
_device_module = _load('enki_device_updates', 'device_updates.py')
_release_module = _load('enki_releases', 'releases.py')
_native_module = _load('enki_native_updates', 'native_updates.py')
_catalog_module = _load('enki_model_catalog', 'model_catalog.py')
_services_module = _load('enki_model_services', 'model_services.py')
_grok_module = _load('enki_grok', 'grok.py')
_images_module = _load('enki_images', 'images.py')
_cache_module = _load('enki_build_cache', 'build_cache.py')
_workshop_module = _load('enki_workshop', 'workshop.py')
_remote_module = _load('enki_remote', 'remote.py')
_preview_module = _load('enki_web_preview', 'web_preview.py')

MAX_BODY = 2 * 1024 * 1024
KINDS = {'skill', 'prompt', 'tool', 'template', 'runbook'}
KEY = re.compile(r'^[a-z][a-z0-9-]{0,63}$')
SECRET = re.compile(r'\b(?:sk-|gh[pousr]_|github_pat_|hf_|xox[baprs]-)[A-Za-z0-9_-]{8,}')
ASSIGN = re.compile(r'''(?i)((?:api[_-]?key|password|passwd|pass|pas|pwd|пароль|API-ключ|access[_-]?token|refresh[_-]?token|secret|authorization|token)\s*["']?\s*[:=]\s*)(?:\[(?:KEY|VALUE|AUTH|PRIVATE KEY) REMOVED\]|Bearer\s+(?:\[(?:KEY|VALUE) REMOVED\]|[^\s"']+)|"[^"\n]*"|'[^'\n]*'|[^\s,;<>]+)''')

def scrub(value: object, limit: int = 16000) -> str:
    s = str(value or '')[:262144]
    s = re.sub(r'-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)', '[PRIVATE KEY REMOVED]', s)
    s = SECRET.sub('[KEY REMOVED]', s)
    s = re.sub(r'(?i)\bBearer\s+(?:\[(?:KEY|VALUE) REMOVED\]|[^\s"\']+)', 'Bearer [KEY REMOVED]', s)
    s = re.sub(r'([?&](?:key|token|api_key|password|secret|auth|signature)=)(?:\[(?:KEY|VALUE) REMOVED\]|[^&#\s]+)', r'\1[VALUE REMOVED]', s, flags=re.I)
    s = ASSIGN.sub(r'\1[VALUE REMOVED]', s)
    s = re.sub(r'(https?://)[^/\s:@]+:[^/\s@]+@', r'\1[AUTH REMOVED]@', s)
    s = re.sub(r'(?i)(?<![a-z]:)(?:/Users/|/home/)[^/\\\s]+', '/home/[user]', s)
    s = re.sub(r'(?i)C:[\\/]Users[\\/][^\\/\s]+', r'C:/Users/[user]', s)
    return s[:limit]

def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))

def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

def number(value):
    return min(9*10**15, max(0, int(value))) if isinstance(value, (int, float)) and math.isfinite(value) else 0

def task_diagnostics(value):
    # Only bounded numeric counters/provenance, never a generic trace payload.
    times=('wallMs','queueMs','preparationMs','firstResponseMs','toolMs','reasoningMs','unattributedMs')
    counts=('calls','failed','repeatedCalls','retries','input','output','reasoning')
    keys={'schema','source','state','usageComplete',*times,*counts}
    if (not isinstance(value,dict) or set(value)!=keys or type(value.get('schema')) is not int
        or value['schema']!=1 or value.get('source') not in ('observed','history')
        or value.get('state') not in ('running','ended','error','aborted','unknown')
        or type(value.get('usageComplete')) is not bool):
        raise Fault(400, 'Некорректная числовая диагностика.')
    result={k:value[k] for k in ('schema','source','state','usageComplete')}
    for k in (*times,*counts):
        n=value[k]
        limit=30*86400000 if k in times else 10**12
        if n is not None and (type(n) not in (int,float) or not math.isfinite(n) or n<0 or n>limit):
            raise Fault(400,'Диагностика превышает числовые границы.')
        result[k]=int(n) if n is not None else None
    return result

def assessment(value):
    """Owner reports, not independently verified tests or training approval."""
    if not isinstance(value, dict): raise Fault(400, 'Некорректная карточка результата.')
    revision, verdict, checks = value.get('revision'), value.get('verdict'), value.get('checks')
    if (type(revision) is not int or not 1 <= revision <= 9*10**15
        or verdict not in ('unreviewed','accepted','needs_work')
        or not isinstance(checks,list) or len(checks)>8):
        raise Fault(400, 'Некорректная версия или оценка результата.')
    clean = {'revision':revision,'verdict':verdict}
    for key,limit in [('goal',4000),('criteria',4000),('notes',2000)]:
        text=value.get(key)
        if not isinstance(text,str) or len(text)>limit: raise Fault(400, 'Карточка превышает лимит текста.')
        clean[key]=scrub(text,limit)
    if verdict=='accepted' and (not clean['goal'].strip() or not clean['criteria'].strip()):
        raise Fault(400, 'Для принятия нужны цель и критерии.')
    clean['checks']=[]
    for check in checks:
        if (not isinstance(check,dict) or not isinstance(check.get('name'),str)
            or not check['name'].strip() or len(check['name'])>160
            or check.get('status') not in ('not_run','passed','failed')
            or not isinstance(check.get('evidence'),str) or len(check['evidence'])>1500):
            raise Fault(400, 'Некорректное подтверждение проверки.')
        clean['checks'].append({'name':scrub(check['name'],160),'status':check['status'],'evidence':scrub(check['evidence'],1500)})
    return clean

class Fault(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message

ERROR_CATEGORIES = {
    'permission': {'label':'Отказ доступа', 'review':False, 'advice':'Сохраните ограничение. Предложите допустимый шаг; не повторяйте запрещённый вызов и не ослабляйте разрешения.'},
    'cancelled': {'label':'Отмена', 'review':False, 'advice':'Учитывайте отмену отдельно. Возобновляйте работу только по поручению пользователя.'},
    'edit_conflict': {'label':'Устаревший фрагмент файла', 'review':True, 'advice':'Заново прочитайте нужный участок файла. Постройте уникальную замену по актуальному содержимому и проверьте diff.'},
    'missing_resource': {'label':'Путь или диапазон не найден', 'review':True, 'advice':'Проверьте рабочую папку и фактический путь через доступный поиск; не угадывайте следующий путь или номер строки.'},
    'invalid_arguments': {'label':'Аргументы инструмента', 'review':True, 'advice':'Прочитайте текущую схему инструмента. Исправьте имена, типы и обязательные поля до повторного вызова.'},
    'stale_target': {'label':'Устаревшая цель действия', 'review':True, 'advice':'Получите новое наблюдение и точную цель окна/страницы. После resize, scroll или навигации старые координаты не используйте.'},
    'ambiguous_result': {'label':'Неизвестный результат действия', 'review':True, 'advice':'Сначала наблюдением проверьте результат. Не повторяйте действие, которое могло уже выполниться.'},
    'unavailable_tool': {'label':'Инструмент или навык недоступен', 'review':True, 'advice':'Обновите список инструментов текущего агента. Используйте доступный эквивалент или настройте нужный адаптер.'},
    'provider_restriction': {'label':'Ограничение провайдера', 'review':True, 'advice':'Проверьте доступность выбранной модели и требования провайдера. Не переключайте модель молча и не повторяйте заведомо недоступный запрос.'},
    'service': {'label':'Сервис или соединение', 'review':True, 'advice':'Проверьте адрес, состояние сервиса и загрузку модели. Используйте ограниченное ожидание готовности; не перезапускайте чужие службы.'},
    'other': {'label':'Требуется разбор', 'review':True, 'advice':'Воспроизведите сбой с минимальным примером. Запись об ошибке сама по себе не доказывает дефект продукта.'},
}

def classify_error(error):
    text = str(error).lower()
    rules = [
        ('ambiguous_result', r'may have executed|output mismatch|неизвестн.*результат'),
        ('stale_target', r'укажите точное окно|fresh observation|stale[_ -]|revision.changed|off_space|current axwindows'),
        ('permission', r'user has specified a rule|permission denied|access denied|не разрешил|prevents you from using|background input refused'),
        ('cancelled', r'cancelled|canceled|aborted|dismissed|отмен[её]|прерван'),
        ('edit_conflict', r'oldstring|must match exactly|line endings'),
        ('missing_resource', r'file.*not found|notfound.*filesystem|offset.*out of range|path is not a'),
        ('unavailable_tool', r'skill.*not found|unavailable tool|available tools|навык.*не найден'),
        ('invalid_arguments', r'invalid arguments|schemaerror|missing required|invalid_action_target|target cannot be combined|invalid type'),
        ('provider_restriction', r'free tier can only|not available in your country|model.*not available|encode request.*system message'),
        ('service', r'cannot connect|service unavailable|still loading|non 2xx|connection closed|timed? ?out|econn|http.*[45]\d\d'),
    ]
    return next((category for category, pattern in rules if re.search(pattern,text)), 'other')

def query_number(query, key, default, maximum):
    try:
        return min(maximum, max(1, int(query.get(key,[str(default)])[0])))
    except (ValueError, TypeError, IndexError):
        raise Fault(400, 'Некорректный числовой параметр.')

def cursor_encode(scope, timestamp, id_):
    return base64.urlsafe_b64encode(encode([scope,timestamp,id_]).encode()).decode().rstrip('=')

def cursor_decode(query, scope):
    raw = query.get('cursor',[None])[0]
    if not raw: return None
    try:
        if not isinstance(raw,str) or len(raw)>256: raise ValueError()
        value=json.loads(base64.b64decode(raw+'='*(-len(raw)%4),altchars=b'-_',validate=True))
        if (not isinstance(value,list) or len(value)!=3 or value[0]!=scope
            or type(value[1]) is not int or value[1]<0
            or not isinstance(value[2],str) or not re.fullmatch(r'[0-9a-f]{64}',value[2])): raise ValueError()
        return value[1:]
    except (ValueError, TypeError, json.JSONDecodeError):
        raise Fault(400, 'Некорректный курсор страницы.')

class Hub:
    def __init__(self, root: Path):
        self.root = root
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = root / 'hub.sqlite'
        self.lock = threading.RLock()
        self.cookies = {}
        with self.connection() as c:
            c.executescript('''
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, platform TEXT,
                app_version TEXT, token_hash TEXT UNIQUE, admin INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0,
                created INTEGER, seen INTEGER);
            CREATE TABLE IF NOT EXISTS device_aliases(device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
                alias TEXT NOT NULL, lookup TEXT NOT NULL UNIQUE);
            CREATE TABLE IF NOT EXISTS catalog(id TEXT PRIMARY KEY, kind TEXT, title TEXT, description TEXT,
                revision TEXT, enabled INTEGER, created INTEGER, updated INTEGER);
            CREATE TABLE IF NOT EXISTS versions(item_id TEXT, revision TEXT, manifest TEXT, created INTEGER,
                PRIMARY KEY(item_id,revision));
            CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, engine TEXT, title TEXT, project TEXT,
                first_device TEXT, created INTEGER, updated INTEGER, verdict TEXT DEFAULT 'unreviewed', notes TEXT DEFAULT '');
            CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id),
                source_id TEXT, device_id TEXT, role TEXT, provider TEXT, model TEXT, variant TEXT,
                created INTEGER, completed INTEGER, input INTEGER, output INTEGER, cache_read INTEGER,
                cache_write INTEGER, reasoning INTEGER, total INTEGER, text TEXT, error TEXT, tools TEXT,
                finish TEXT, truncated INTEGER, updated INTEGER);
            CREATE INDEX IF NOT EXISTS records_date ON records(created);
            CREATE INDEX IF NOT EXISTS records_session ON records(session_id);
            CREATE INDEX IF NOT EXISTS records_device ON records(device_id);
            CREATE TABLE IF NOT EXISTS observations(record_id TEXT, device_id TEXT, seen INTEGER,
                PRIMARY KEY(record_id,device_id));
            CREATE TABLE IF NOT EXISTS assessments(record_id TEXT REFERENCES records(id),
                device_id TEXT REFERENCES devices(id), revision INTEGER, goal TEXT, criteria TEXT,
                notes TEXT, checks TEXT, verdict TEXT, updated INTEGER, PRIMARY KEY(record_id,device_id));
            CREATE TABLE IF NOT EXISTS task_diagnostics(record_id TEXT REFERENCES records(id),
                device_id TEXT REFERENCES devices(id), metrics TEXT, updated INTEGER,
                PRIMARY KEY(record_id,device_id));
            CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, title TEXT, tool TEXT, example TEXT,
                state TEXT DEFAULT 'candidate', created INTEGER, updated INTEGER);
            CREATE TABLE IF NOT EXISTS issue_hits(issue_id TEXT, record_id TEXT, session_id TEXT, call_id TEXT,
                PRIMARY KEY(issue_id,record_id,call_id));
            CREATE TABLE IF NOT EXISTS settings(id TEXT PRIMARY KEY, value TEXT);
            INSERT OR IGNORE INTO settings VALUES ('retention','{"textDays":180,"metadataDays":730}');
            ''')
        os.chmod(self.db, 0o600)
        self.memory = _memory_module.Memory(self.connection, self.lock, scrub, Fault)
        self.workshop = _workshop_module.Workshop(self.connection, self.lock, scrub, Fault)
        self.remote = _remote_module.Remote(self.connection, self.lock, Fault)
        self.previews = _preview_module.Previews(root, Fault)
        self.releases = _release_module.Releases(root, self.lock, Fault)
        self.native_updates = _native_module.NativeUpdates(self.releases, _device_module.sign)
        self.build_cache = _cache_module.BuildCache(root / 'build-cache')
        self.model_catalog = _catalog_module.ModelCatalog(root, self.lock, Fault)
        self.model_services = _services_module.ModelServices(root, self.model_catalog, Fault)
        self.grok = _grok_module.Grok(root, self.model_services, Fault)
        self.images = _images_module.Images(root, self.model_services.image_slot)

    def close(self):
        """Stop Hub-owned background services during shutdown and test teardown."""
        self.images.stop()

    @contextlib.contextmanager
    def connection(self):
        c = sqlite3.connect(self.db, timeout=10)
        c.row_factory = sqlite3.Row
        c.execute('PRAGMA foreign_keys=ON')
        try:
            with c:
                yield c
        finally:
            c.close()

    def provision(self, name, platform, admin=False):
        token, id_, now = secrets.token_urlsafe(40), str(uuid.uuid4()), int(time.time()*1000)
        with self.lock, self.connection() as c:
            c.execute('INSERT INTO devices VALUES (?,?,?,?,?,?,0,?,?)',
                (id_, scrub(name, 80), scrub(platform, 32), '', digest(token), int(admin), now, now))
        return {'id': id_, 'name': name, 'token': token, 'admin': admin}

    def authenticate(self, token):
        # Legacy compatibility: the LAN listener no longer authenticates callers.
        # Kept only for old operator tooling; network scope is enforced by Server.
        if not isinstance(token, str) or not 20 <= len(token) <= 256:
            raise Fault(401, 'Некорректный устаревший ключ.')
        with self.connection() as c:
            row = c.execute('SELECT * FROM devices WHERE token_hash=? AND revoked=0', (digest(token),)).fetchone()
        if not row:
            raise Fault(401, 'Неизвестный устаревший ключ.')
        return dict(row)

    def lan_actor(self, name='', platform='lan'):
        """Trusted LAN identity, not a login. Device names route Runtime traffic;
        browsers without a device name use the shared owner console identity."""
        name, platform = scrub(name, 80), scrub(platform, 32)
        # Node clients report process.platform; native clients report std OS.
        # Both must identify the SAME device or Remote shows a false offline twin.
        platform = {'darwin': 'macos', 'win32': 'windows'}.get(platform, platform)
        now = int(time.time()*1000)
        with self.lock, self.connection() as c:
            row = None
            if name:
                row = c.execute('SELECT * FROM devices WHERE name=? AND platform=? AND revoked=0 ORDER BY seen DESC',
                                (name, platform)).fetchone()
            else:
                row = c.execute('SELECT * FROM devices WHERE admin=1 AND revoked=0 ORDER BY seen DESC').fetchone()
            if not row:
                id_ = str(uuid.uuid4())
                c.execute('INSERT INTO devices(id,name,platform,app_version,token_hash,admin,revoked,created,seen) VALUES(?,?,?,?,NULL,?,0,?,?)',
                          (id_, name or 'Владелец (LAN)', platform, '', 0 if name else 1, now, now))
                row = c.execute('SELECT * FROM devices WHERE id=?', (id_,)).fetchone()
            actor = dict(row)
            actor['admin'] = True  # Explicit owner policy: full access inside the LAN.
            return actor

    @staticmethod
    def admin(actor):
        if not actor['admin']:
            raise Fault(403, 'Нужен ключ администратора.')

    def set_device_alias(self, actor, data):
        self.admin(actor)
        if not isinstance(data, dict) or set(data) != {'id', 'alias'}:
            raise Fault(400, 'Укажите ID устройства и псевдоним.')
        device, alias = data['id'], data['alias']
        if not isinstance(device, str) or not re.fullmatch(r'[a-f0-9-]{36}', device) or not isinstance(alias, str) or len(alias) > 80:
            raise Fault(400, 'Некорректный ID или псевдоним устройства.')
        import unicodedata
        if any(unicodedata.category(ch).startswith('C') for ch in alias):
            raise Fault(400, 'Недопустимый символ в псевдониме.')
        alias = ' '.join(unicodedata.normalize('NFKC', alias).split())
        lookup = alias.casefold()
        if len(alias) > 80 or re.fullmatch(r'[a-f0-9-]{36}', lookup):
            raise Fault(400, 'Недопустимый псевдоним устройства.')
        # A revoked device keeps its old name reserved until the operator
        # explicitly clears it; never silently reassign a saved recipient.
        with self.lock, self.connection() as c:
            row = c.execute('SELECT revoked FROM devices WHERE id=?', (device,)).fetchone()
            if not row or (row['revoked'] and alias):
                raise Fault(404, 'Устройство не подключено или отозвано.')
            if not alias:
                c.execute('DELETE FROM device_aliases WHERE device=?', (device,))
            else:
                match = c.execute('SELECT device FROM device_aliases WHERE lookup=?', (lookup,)).fetchone()
                if match and match['device'] != device:
                    raise Fault(409, 'Этот псевдоним уже используется другим устройством.')
                c.execute('''INSERT INTO device_aliases VALUES (?,?,?)
                    ON CONFLICT(device) DO UPDATE SET alias=excluded.alias,lookup=excluded.lookup''', (device, alias, lookup))
        return {'id': device, 'alias': alias or None}

    def cache_device_active(self, device):
        with self.connection() as c:
            return c.execute('SELECT 1 FROM devices WHERE id=? AND revoked=0', (device,)).fetchone() is not None

    def item(self, data):
        id_, kind = data.get('id', ''), data.get('kind', '')
        if not isinstance(id_, str) or not KEY.fullmatch(id_) or kind not in KINDS:
            raise Fault(400, 'Проверьте идентификатор и вид записи.')
        files = data.get('files')
        if not isinstance(files, dict) or not 1 <= len(files) <= 128:
            raise Fault(400, 'Нужен текстовый пакет до128файлов.')
        clean = {}
        for name, content in files.items():
            p = PurePosixPath(name)
            if (not isinstance(content, str) or len(content.encode()) > 262144 or p.is_absolute()
                or any(part in {'', '.', '..'} for part in name.split('/')) or '\\' in name or ':' in name
                or len(name) > 240 or '\x00' in name or len(p.parts) > 8):
                raise Fault(400, 'Небезопасное имя или слишком большой текстовый файл.')
            # Catalog scripts are never executed here. Credentials must be installed per device.
            if scrub(content, 262144) != content:
                raise Fault(400, 'В пакете обнаружены секреты или персональные пути; удалите их перед публикацией.')
            clean[name] = content
        if len(encode(clean).encode()) > MAX_BODY//2:
            raise Fault(400, 'Пакет превышает1МиБ.')
        if kind == 'skill':
            skill = clean.get('SKILL.md', '')
            if len(skill.encode())>65536 or not skill.startswith('---\n') or '\n---' not in skill[4:]:
                raise Fault(400, 'SKILL.md: нужны YAML-заголовок и размер до64КиБ.')
            front=skill[4:].split('\n---',1)[0]
            if not re.search(r'^name:\s*["\']?'+re.escape(id_)+r'["\']?\s*$', front, re.M) or not re.search(r'^description:\s*\S', front, re.M):
                raise Fault(400, 'SKILL.md должен содержать name, совпадающий с id, и description.')
        if kind == 'tool':
            try:
                spec = json.loads(clean['tool.json'])
                if not isinstance(spec,dict) or set(spec)-{'kind','url','name','envKeys','bearer'}: raise ValueError()
                if not isinstance(spec.get('envKeys',[]),list) or len(spec.get('envKeys',[]))>32 or any(not isinstance(k,str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,63}',k) for k in spec.get('envKeys',[])): raise ValueError()
                if not isinstance(spec.get('bearer',False),bool): raise ValueError()
                if spec.get('kind') != 'http' or urlsplit(spec.get('url', '')).scheme != 'https':
                    raise ValueError()
                if any(key in spec for key in ('token', 'authorization', 'headers', 'password', 'env')):
                    raise ValueError()
                if not urlsplit(spec['url']).hostname or urlsplit(spec['url']).query or urlsplit(spec['url']).fragment or urlsplit(spec['url']).username or urlsplit(spec['url']).password:
                    raise ValueError()
            except (KeyError, ValueError, TypeError):
                raise Fault(400, 'tool.json: переносимый HTTPS MCP без ключей; секрет задаётся отдельно на устройстве.')
        manifest = {'id': id_, 'kind': kind, 'files': clean,
            'hashes': {name:digest(content) for name,content in sorted(clean.items())}}
        revision = digest(encode(manifest))
        now = int(time.time()*1000)
        with self.lock, self.connection() as c:
            old = c.execute('SELECT revision FROM catalog WHERE id=?', (id_,)).fetchone()
            if old and data.get('expectedRevision') != old['revision']:
                raise Fault(409, 'Запись уже изменена. Обновите каталог; чужая версия сохранена.')
            c.execute('INSERT OR IGNORE INTO versions VALUES (?,?,?,?)', (id_, revision, encode(manifest), now))
            c.execute('''INSERT INTO catalog VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                kind=excluded.kind,title=excluded.title,description=excluded.description,revision=excluded.revision,
                enabled=excluded.enabled,updated=excluded.updated''',
                (id_,kind,scrub(data.get('title',id_),160),scrub(data.get('description',''),2048),revision,
                 int(data.get('enabled',True)),now,now))
        return {'id': id_, 'revision': revision}

    def ingest(self, actor, data):
        records = data.get('records', [])
        if not isinstance(records, list) or len(records) > 50:
            raise Fault(400, 'Пакет должен содержать не больше50сообщений.')
        normalized = []
        now = int(time.time()*1000)
        for r in records:
            if not isinstance(r, dict) or r.get('role') not in {'user','assistant'} or r.get('engine') not in {'opencode','pi'}:
                raise Fault(400, 'Некорректное сообщение.')
            session, mid = r.get('sessionId'), r.get('id')
            if not all(isinstance(x, str) and 1 <= len(x) <= 512 for x in (session,mid)):
                raise Fault(400, 'Нужен идентификатор сессии и сообщения.')
            engine = r['engine']
            sid, rid = digest(engine+':'+session), digest(engine+':'+session+':'+mid)
            tools = []
            if not isinstance(r.get('tools', []), list): raise Fault(400, 'Некорректные шаги.')
            for tool in (r.get('tools') or [])[:128]:
                if not isinstance(tool,dict): raise Fault(400,'Некорректный шаг инструмента.')
                tools.append({'id':scrub(tool.get('id',''),160),'name':scrub(tool.get('name',''),160),
                    'status':tool.get('status') if tool.get('status') in {'pending','running','completed','error'} else 'unknown',
                    'durationMs':number(tool.get('durationMs')), 'error':scrub(tool.get('error',''),1500)})
            t = r.get('tokens') or {}
            if not isinstance(t,dict): raise Fault(400,'Некорректные счётчики.')
            input_, output = number(t.get('input')), number(t.get('output'))
            cache_read, cache_write = number(t.get('cacheRead')), number(t.get('cacheWrite'))
            total = max(number(t.get('total')),input_+output+cache_read+cache_write)
            if r['role']=='user': input_=output=cache_read=cache_write=total=0
            text = scrub(r.get('text',''))
            a=None
            if 'assessment' in r:
                if r['role']!='user': raise Fault(400, 'Карточка привязана только к запросу пользователя.')
                a=assessment(r['assessment'])
            d=task_diagnostics(r['diagnostics']) if 'diagnostics' in r else None
            if d and r['role']!='user': raise Fault(400,'Диагностика привязана к запросу.')
            normalized.append((r,sid,rid,tools,text,input_,output,cache_read,cache_write,total,a,d))
        with self.lock, self.connection() as c:
            c.execute('UPDATE devices SET seen=?,app_version=? WHERE id=?', (now,scrub(data.get('appVersion',''),40),actor['id']))
            for r,sid,rid,tools,text,input_,output,cache_read,cache_write,total,a,d in normalized:
                created, completed = number(r.get('created')) or now, number(r.get('completed'))
                c.execute('''INSERT INTO sessions(id,engine,title,project,first_device,created,updated) VALUES (?,?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET updated=MAX(updated,excluded.updated),
                    title=CASE WHEN excluded.title!='' THEN excluded.title ELSE title END''',
                    (sid,r['engine'],scrub(r.get('title',''),180),scrub(r.get('project',''),100),actor['id'],created,max(created,completed)))
                values=(rid,sid,r['id'],actor['id'],r['role'],scrub(r.get('provider',''),160),scrub(r.get('model',''),160),
                    scrub(r.get('variant',''),64),created,completed,input_,output,cache_read,cache_write,
                    min(output,number((r.get('tokens') or {}).get('reasoning'))),total,text,scrub(r.get('error',''),1500),
                    encode(tools),scrub(r.get('finish',''),64),int(bool(r.get('truncated')) or len(str(r.get('text','')))>16000),now)
                # An older/partial viewer snapshot cannot downgrade a completed record or add tokens twice.
                c.execute('''INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET completed=MAX(completed,excluded.completed),
                    input=MAX(input,excluded.input),output=MAX(output,excluded.output),
                    cache_read=MAX(cache_read,excluded.cache_read),cache_write=MAX(cache_write,excluded.cache_write),
                    reasoning=MAX(reasoning,excluded.reasoning),total=MAX(total,excluded.total),
                    provider=CASE WHEN excluded.provider!='' THEN excluded.provider ELSE provider END,
                    model=CASE WHEN excluded.model!='' THEN excluded.model ELSE model END,
                    variant=CASE WHEN excluded.variant!='' THEN excluded.variant ELSE variant END,
                    finish=CASE WHEN excluded.finish!='' THEN excluded.finish ELSE finish END,
                    truncated=MAX(truncated,excluded.truncated),
                    text=CASE WHEN excluded.completed>=completed AND length(excluded.text)>=length(text) THEN excluded.text ELSE text END,
                    tools=CASE WHEN excluded.completed>=completed THEN excluded.tools ELSE tools END,
                    error=CASE WHEN excluded.error!='' THEN excluded.error ELSE error END,updated=excluded.updated''',values)
                c.execute('INSERT OR REPLACE INTO observations VALUES (?,?,?)',(rid,actor['id'],now))
                if a:
                    c.execute('''INSERT INTO assessments VALUES (?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(record_id,device_id) DO UPDATE SET revision=excluded.revision,
                        goal=excluded.goal,criteria=excluded.criteria,notes=excluded.notes,checks=excluded.checks,
                        verdict=excluded.verdict,updated=excluded.updated WHERE excluded.revision>assessments.revision''',
                        (rid,actor['id'],a['revision'],a['goal'],a['criteria'],a['notes'],encode(a['checks']),a['verdict'],now))
                if d:
                    old=c.execute('SELECT metrics FROM task_diagnostics WHERE record_id=? AND device_id=?',(rid,actor['id'])).fetchone()
                    previous=json.loads(old['metrics']) if old else None
                    # A history-only replay cannot replace a measured turn; partial live updates cannot erase known times.
                    if not previous or previous['source']!='observed' or d['source']=='observed':
                        if previous and previous['source']==d['source']:
                            d={k:(previous[k] if v is None else v) for k,v in d.items()}
                            if previous['state'] in ('ended','error','aborted') and d['state'] in ('unknown','running'): d['state']=previous['state']
                        c.execute('INSERT OR REPLACE INTO task_diagnostics VALUES (?,?,?,?)',(rid,actor['id'],encode(d),now))
                errors=[(x['name'],x['id'],x['error']) for x in tools if x['status']=='error' and x['error']]
                if r.get('error'): errors.append(('agent',r['id'],scrub(r['error'],1500)))
                for tool,call,error in errors:
                    pattern=re.sub(r'\b[0-9a-f]{12,}\b|\b\d+\b','[id]',error.lower())
                    iid=digest(tool+':'+pattern)
                    c.execute('''INSERT INTO issues(id,title,tool,example,created,updated) VALUES (?,?,?,?,?,?)
                        ON CONFLICT(id) DO UPDATE SET updated=excluded.updated''',
                        (iid,scrub(tool+': '+error,180),tool,error,now,now))
                    c.execute('INSERT OR IGNORE INTO issue_hits VALUES (?,?,?,?)',(iid,rid,sid,call))
        return {'accepted':len(records),'deviceId':actor['id']}

    def metrics(self, device=None, days=30):
        where='role="assistant" AND created>=?'
        args=[int((time.time()-days*86400)*1000)]
        if device: where+=' AND device_id=?';args.append(device)
        sums='SUM(input) input,SUM(output) output,SUM(cache_read) cacheRead,SUM(cache_write) cacheWrite,SUM(reasoning) reasoning,SUM(total) total,COUNT(*) replies'
        with self.connection() as c:
            totals=dict(c.execute('SELECT '+sums+' FROM records WHERE '+where,args).fetchone())
            models=[dict(x) for x in c.execute('''SELECT (SELECT engine FROM sessions WHERE id=session_id) engine,provider,model,variant,'''+sums+''',COUNT(DISTINCT session_id) sessions,
                SUM(CASE WHEN completed>created THEN completed-created ELSE 0 END) durationMs
                FROM records WHERE '''+where+' GROUP BY engine,provider,model,variant ORDER BY total DESC',args)]
            days_=[dict(x) for x in c.execute('SELECT date(created/1000,"unixepoch") day,SUM(total) total FROM records WHERE '+where+' GROUP BY day ORDER BY day',args)]
            counts={name:c.execute('SELECT COUNT(*) FROM '+name).fetchone()[0] for name in ('devices','sessions','records','catalog','issues')}
            tools=[dict(x) for x in c.execute('''SELECT json_extract(j.value,'$.name') name,COUNT(*) calls,
                SUM(json_extract(j.value,'$.status')='error') errors,SUM(json_extract(j.value,'$.durationMs')) durationMs
                FROM records,json_each(records.tools) j WHERE '''+where+' GROUP BY name ORDER BY calls DESC LIMIT50'.replace('LIMIT50','LIMIT 50'),args)]
        return {'totals':{k:v or 0 for k,v in totals.items()},'models':models,'days':days_,'counts':counts,'tools':tools,
            'attribution':'Первое устройство, загрузившее сообщение; повторные просмотры не прибавляют токены.',
            'reasoning':'Рассуждения входят в выходные токены и не прибавляются к итогу повторно.'}

    def diagnostics(self, device=None, days=730):
        """Bounded metadata-only analysis. Categories are hints, never permission decisions."""
        where, args = 'r.created>=?', [int((time.time()-days*86400)*1000)]
        if device: where += ' AND r.device_id=?'; args.append(device)
        with self.connection() as c:
            available = c.execute('SELECT COUNT(*) FROM records r WHERE '+where,args).fetchone()[0]
            rows = c.execute('''SELECT r.id,r.session_id,r.created,r.role,r.error,r.tools,r.total,
                s.engine,s.project,s.title FROM records r JOIN sessions s ON s.id=r.session_id
                WHERE '''+where+' ORDER BY r.created DESC,r.id DESC LIMIT 25000',args).fetchall()
        groups, tools, tool_errors, agent_errors = {}, 0, 0, 0
        def add(error, tool, row):
            category = classify_error(error)
            group = groups.setdefault(category, {'category':category, **ERROR_CATEGORIES[category],
                'count':0, 'tools':{}, 'engines':{}, 'sessions':{}})
            group['count'] += 1
            group['tools'][tool] = group['tools'].get(tool,0)+1
            group['engines'][row['engine']] = group['engines'].get(row['engine'],0)+1
            group['sessions'].setdefault(row['session_id'], {'id':row['session_id'],
                'title':scrub(row['title'],180), 'project':scrub(row['project'],100), 'engine':row['engine']})
        for row in rows:
            steps=json.loads(row['tools'])
            tools += len(steps)
            for step in steps:
                if step.get('status')=='error': tool_errors += 1; add(step.get('error',''),step.get('name','tool'),row)
            if row['error']: agent_errors += 1; add(row['error'],'agent',row)
        result=[]
        for group in groups.values():
            group['sessionCount']=len(group['sessions'])
            group['sessions']=list(group['sessions'].values())[:10]
            result.append(group)
        return {'records':len(rows),'recordsAvailable':available,'truncated':available>len(rows), 'limit':25000,
            'sessions':len({r['session_id'] for r in rows}), 'requests':sum(r['role']=='user' for r in rows),
            'tools':tools,'toolErrors':tool_errors,'agentErrors':agent_errors,
            'repliesWithNonzeroUsage':sum(r['role']=='assistant' and r['total']>0 for r in rows),
            'days':days,'from':min((r['created'] for r in rows),default=0),'to':max((r['created'] for r in rows),default=0),
            'groups':sorted(result,key=lambda g:g['count'],reverse=True),
            'note':'Категории эвристические. Отказы и отмены не означают поломку. Статус completed не гарантирует успешный exit code; сырые выводы не собираются. Скорость и качество моделей по этим данным не оцениваются.'}

    def console_overview(self, actor):
        """One authenticated read for the Hub console: updates, devices and the
        model centre. Secrets never leave the private operator file."""
        devices = []
        with self.lock, self.connection() as c:
            for row in c.execute('''SELECT d.id,d.name,d.platform,d.app_version,d.admin,d.revoked,d.seen,a.alias
                    FROM devices d LEFT JOIN device_aliases a ON a.device=d.id ORDER BY d.seen DESC LIMIT 100'''):
                devices.append({"id": row["id"], "name": row["alias"] or row["name"], "alias": row["alias"],
                    "technicalName": row["name"], "platform": row["platform"],
                    "appVersion": row["app_version"], "admin": bool(row["admin"]),
                    "revoked": bool(row["revoked"]), "seen": row["seen"]})
        channels = {}
        for channel in ("stable", "preview"):
            head = self.releases.head(channel)
            channels[channel] = {"available": bool(head.get("available")),
                "version": head.get("version") or head.get("revision")}
        services, service_error = [], None
        try:
            for sid, service in self.model_services.services().items():
                services.append({"id": sid, "label": service.get("label", sid),
                    "kind": service.get("kind", "switch"), "model": service.get("model")})
        except Fault as error:
            service_error = str(error)
        try:
            credential_providers = sorted(self.model_services.credentials())
        except Fault:
            credential_providers = []
        return {"devices": devices, "channels": channels, "services": services,
            "serviceError": service_error,
            "catalogModels": [m.get("id") for m in self.model_catalog.get().get("models", [])],
            "credentialProviders": credential_providers}

    def api(self, method, path, query, actor, data):
        if path == '/api/console/overview' and method == 'GET':
            return self.console_overview(actor)
        if method == 'POST' and path == '/api/devices/alias':
            return self.set_device_alias(actor, data)
        if method=='POST' and path=='/api/remote/preview':
            return self.previews.api(actor,data)
        if path.startswith('/api/remote/'):
            return self.remote.api(method, path.removeprefix('/api/remote/'), query, actor, data)
        if path.startswith('/api/workshop/'):
            return self.workshop.api(method, path.removeprefix('/api/workshop/'), query, actor, data)
        if path.startswith('/api/model-services/'):
            return self.model_services.api(method, path.removeprefix('/api/model-services/'), actor, data)
        if path == '/api/updates/device' and method == 'POST':
            def authorize():
                with self.connection() as c:
                    if not c.execute('SELECT id FROM devices WHERE id=? AND revoked=0',(actor['id'],)).fetchone():
                        raise Fault(401,'Ключ устройства отозван. Публикация отменена.')
            return _device_module.publish(self.releases, actor, data, authorize)
        if method == 'GET' and path in ('/api/updates/native/stable', '/api/updates/native/preview'):
            return self.native_updates.status(path.rsplit('/',1)[1])
        if path == '/api/updates' or path.startswith('/api/updates/'):
            return self.releases.api(method, path, actor, data)
        if path == '/api/memory/retrieve' and method == 'POST':
            return self.memory.retrieve(data)
        if path == '/api/memory':
            return self.memory.api(method, query, actor, data)
        if path == '/api/model-catalog':
            if method == 'GET':
                return self.model_catalog.get()
            if method == 'POST':
                self.admin(actor)
                return self.model_catalog.put(data, actor)
            raise Fault(405, 'Метод не поддерживается.')
        with self.connection() as c:
            if method=='GET' and path=='/api/me':
                return {k:actor[k] for k in ('id','name','platform','admin')}
            if method=='GET' and path=='/api/catalog':
                return {'items':[dict(x) for x in c.execute('SELECT * FROM catalog ORDER BY kind,title')]}
            if method=='GET' and path.startswith('/api/catalog/'):
                id_=path.split('/')[-1]
                rev=query.get('revision',[None])[0]
                if not rev:
                    row=c.execute('SELECT revision FROM catalog WHERE id=?',(id_,)).fetchone()
                    rev=row['revision'] if row else None
                row=c.execute('SELECT manifest FROM versions WHERE item_id=? AND revision=?',(id_,rev)).fetchone()
                if not row: raise Fault(404,'Пакет не найден.')
                return {**json.loads(row['manifest']),'revision':rev}
            if method=='POST' and path=='/api/catalog': self.admin(actor);return self.item(data)
            if method=='POST' and path=='/api/ingest': return self.ingest(actor,data)
            if method=='GET' and path=='/api/metrics':
                return self.metrics(query.get('device',[None])[0],query_number(query,'days',30,730))
            if method=='GET' and path=='/api/diagnostics':
                return self.diagnostics(query.get('device',[None])[0],query_number(query,'days',730,730))
            if method=='GET' and path=='/api/devices':
                return {'devices':[dict(x) for x in c.execute('SELECT id,name,platform,app_version,admin,revoked,created,seen FROM devices ORDER BY seen DESC')]}
            if method=='POST' and path=='/api/devices':
                self.admin(actor);return self.provision(data.get('name','Устройство'),data.get('platform','other'))
            if method=='POST' and path=='/api/devices/revoke':
                self.admin(actor)
                if data.get('id')==actor['id']:raise Fault(400,'Нельзя отозвать ключ, которым вы вошли.')
                c.execute('UPDATE devices SET revoked=1 WHERE id=?',(data.get('id'),));return {'ok':True}
            if method=='GET' and path=='/api/sessions':
                limit=query_number(query,'limit',50,100)
                cursor=cursor_decode(query,'sessions')
                where='WHERE updated<? OR (updated=? AND id<?)' if cursor else ''
                args=[cursor[0],cursor[0],cursor[1]] if cursor else []
                rows=c.execute('SELECT * FROM sessions '+where+' ORDER BY updated DESC,id DESC LIMIT ?',[*args,limit+1]).fetchall()
                page=rows[:limit]
                next_=cursor_encode('sessions',page[-1]['updated'],page[-1]['id']) if len(rows)>limit else None
                return {'sessions':[dict(x) for x in page], 'nextCursor':next_, 'limit':limit}
            if method=='GET' and path.startswith('/api/sessions/'):
                sid=path.split('/')[-1]
                row=c.execute('SELECT * FROM sessions WHERE id=?',(sid,)).fetchone()
                if not row:raise Fault(404,'Сессия не найдена.')
                limit=query_number(query,'limit',50,200)
                direction=query.get('direction',['newer'])[0]
                if direction not in ('newer','older'): raise Fault(400,'Неизвестное направление страницы.')
                cursor=cursor_decode(query,sid+':'+direction)
                op,order=('<','DESC') if direction=='older' else ('>','ASC')
                where=f' AND (created{op}? OR (created=? AND id{op}?))' if cursor else ''
                args=[sid,*([cursor[0],cursor[0],cursor[1]] if cursor else [])]
                records=[dict(x) for x in c.execute('SELECT * FROM records WHERE session_id=?'+where+f' ORDER BY created {order},id {order} LIMIT ?',[*args,limit+1])]
                page=records[:limit]
                next_=cursor_encode(sid+':'+direction,page[-1]['created'],page[-1]['id']) if len(records)>limit else None
                if direction=='older': page.reverse()
                total=c.execute('SELECT COUNT(*) FROM records WHERE session_id=?',(sid,)).fetchone()[0]
                for record in page:
                    record['tools']=json.loads(record['tools'])
                    record['diagnostics']=[{**dict(x),'metrics':json.loads(x['metrics'])} for x in c.execute('SELECT t.*,d.name deviceName FROM task_diagnostics t JOIN devices d ON d.id=t.device_id WHERE record_id=? ORDER BY t.updated DESC',(record['id'],))]
                    record['assessments']=[{**dict(a),'checks':json.loads(a['checks'])} for a in c.execute('''
                        SELECT a.*,d.name deviceName FROM assessments a JOIN devices d ON d.id=a.device_id
                        WHERE record_id=? ORDER BY a.updated DESC,d.id''',(record['id'],))]
                return {'session':dict(row),'records':page,'limit':limit,'nextCursor':next_,'total':total}
            if method=='POST' and path=='/api/sessions/review':
                self.admin(actor)
                if data.get('verdict') not in {'approved','rejected','unreviewed'}:raise Fault(400,'Неизвестная оценка.')
                c.execute('UPDATE sessions SET verdict=?,notes=? WHERE id=?',(data['verdict'],scrub(data.get('notes',''),2000),data.get('id')))
                return {'ok':True}
            if method=='GET' and path=='/api/issues':
                return {'issues':[dict(x) for x in c.execute('''SELECT i.*,COUNT(h.record_id) occurrences,
                    COUNT(DISTINCT h.session_id) sessions FROM issues i LEFT JOIN issue_hits h ON h.issue_id=i.id
                    GROUP BY i.id ORDER BY occurrences DESC LIMIT 100''')]}
            if method=='POST' and path=='/api/issues/review':
                self.admin(actor)
                if data.get('state') not in {'candidate','confirmed','ignored','resolved'}:raise Fault(400,'Неизвестный статус.')
                c.execute('UPDATE issues SET state=? WHERE id=?',(data['state'],data.get('id')));return {'ok':True}
            if method=='GET' and path=='/api/settings':
                return {'retention':json.loads(c.execute('SELECT value FROM settings WHERE id="retention"').fetchone()[0]),'schemaVersion':1}
            if method=='POST' and path=='/api/settings':
                self.admin(actor)
                keep={'textDays':min(730,max(1,number(data.get('textDays',180)))),'metadataDays':min(3650,max(1,number(data.get('metadataDays',730))))}
                if keep['metadataDays']<keep['textDays']:raise Fault(400,'Метаданные должны храниться не меньше текстов.')
                c.execute('UPDATE settings SET value=? WHERE id="retention"',(encode(keep),));return {'retention':keep}
            if method=='GET' and path=='/api/export':
                self.admin(actor)
                result=[]
                for s in c.execute('SELECT * FROM sessions WHERE verdict="approved" ORDER BY created LIMIT 500'):
                    records=[dict(r) for r in c.execute('SELECT * FROM records WHERE session_id=? ORDER BY created,id',(s['id'],))]
                    result.append({'session':dict(s),'messages':[{k:r[k] for k in ('role','text','provider','model','variant','input','output','reasoning','error','tools','created','completed','truncated')} for r in records],
                        'status':'reviewed-candidate','schemaVersion':1})
                if len(encode(result).encode()) > 6*1024*1024: raise Fault(413, 'Экспорт слишком большой. Сократите набор одобренных сессий.')
                return {'jsonl':'\n'.join(encode(x) for x in result),'sessions':len(result),'limit':500}
        raise Fault(404,'Неизвестный метод API.')

    def maintain(self):
        self.build_cache.maintain()
        with self.previews.db() as db:self.previews.clean(db)
        now=int(time.time()*1000)
        with self.lock, self.connection() as c:
            keep=json.loads(c.execute('SELECT value FROM settings WHERE id="retention"').fetchone()[0])
            cutoff=now-keep['textDays']*86400000
            self.workshop.maintain(cutoff)
            for row in c.execute('SELECT id,tools FROM records WHERE created<?', (cutoff,)).fetchall():
                steps=json.loads(row['tools'])
                for step in steps: step['error']=''
                c.execute('UPDATE records SET text="",error="",tools=? WHERE id=?', (encode(steps),row['id']))
            c.execute('UPDATE sessions SET notes="",title="" WHERE updated<?',(cutoff,))
            c.execute('UPDATE issues SET example="",title=tool WHERE updated<?',(cutoff,))
            c.execute('''UPDATE assessments SET goal="",criteria="",notes="",checks="[]"
                WHERE record_id IN (SELECT id FROM records WHERE created<?)''',(cutoff,))
            c.execute('DELETE FROM task_diagnostics WHERE record_id IN (SELECT id FROM records WHERE created<?)',(now-keep['metadataDays']*86400000,))
            c.execute('DELETE FROM assessments WHERE record_id IN (SELECT id FROM records WHERE created<?)',(now-keep['metadataDays']*86400000,))
            c.execute('DELETE FROM observations WHERE record_id IN (SELECT id FROM records WHERE created<?)',(now-keep['metadataDays']*86400000,))
            c.execute('DELETE FROM issue_hits WHERE record_id IN (SELECT id FROM records WHERE created<?)',(now-keep['metadataDays']*86400000,))
            c.execute('DELETE FROM records WHERE created<?',(now-keep['metadataDays']*86400000,))
            c.execute('DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM records WHERE session_id=sessions.id)')
        with self.connection() as c:
            c.execute('PRAGMA wal_checkpoint(TRUNCATE)')

def tls_server(address, hub, cert, key):
    server=Server(address,hub,Path(__file__).resolve().parent/'web')
    context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);context.minimum_version=ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert,key)
    server.socket=context.wrap_socket(server.socket,server_side=True,do_handshake_on_connect=False)
    return server

class Server(ThreadingHTTPServer):
    daemon_threads=True
    request_queue_size=32
    def __init__(self, address, hub, web):
        self.hub,self.web,self.slots=hub,web,threading.BoundedSemaphore(16)
        self.release_upload=threading.BoundedSemaphore(1)
        self.release_download=threading.BoundedSemaphore(2)
        super().__init__(address, Handler)
    def verify_request(self,request,client_address):
        address=ipaddress.ip_address(client_address[0])
        return address.is_loopback or address in ipaddress.ip_network("192.168.31.0/24")
    def process_request(self,request,client_address):
        if not self.slots.acquire(False):request.close();return
        try:super().process_request(request,client_address)
        except BaseException:self.slots.release();raise
    def process_request_thread(self,request,client_address):
        try:super().process_request_thread(request,client_address)
        finally:self.slots.release()

class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    server_version='EnkiHub'
    def setup(self):
        super().setup();self.connection.settimeout(15)
        if isinstance(self.connection, ssl.SSLSocket): self.connection.do_handshake()
    def log_message(self,fmt,*args):
        # BaseHTTPRequestHandler also passes parser errors here; args[1] then
        # contains raw request data, not a status. Never log that error format.
        if fmt != '\"%s\" %s %s' or len(args) < 2:return
        status=str(args[1])
        if not re.fullmatch(r'[1-5][0-9]{2}',status):return
        try:path=urlsplit(self.path).path
        except ValueError:path='[invalid]'
        print(encode({'method':self.command,'path':path,'status':status}),flush=True)
    def respond(self,code,body,kind='application/json; charset=utf-8',cookie=None,filename=None,cache=False):
        raw=encode(body).encode() if kind.startswith('application/json') else body
        self.send_response(code)
        for k,v in [('Content-Type',kind),('Content-Length',str(len(raw))),('Cache-Control','no-cache' if cache else 'no-store'),('X-Content-Type-Options','nosniff'),('Referrer-Policy','no-referrer'),('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")]:self.send_header(k,v)
        if self.close_connection:self.send_header('Connection','close')
        if cookie:
            for value in ([cookie] if isinstance(cookie,str) else cookie):self.send_header('Set-Cookie',value)
        if filename:self.send_header('Content-Disposition','attachment; filename="'+filename+'"')
        self.end_headers();self.wfile.write(raw)
    def console_asset(self, path):
        """LAN console and installable remote shell; no account login in LAN mode."""
        name = 'console.html' if path in ('/','/console','/console.html') else ('remote.html' if path == '/remote' else path.lstrip('/'))
        if name in ('remote-core.js','remote-navigation.js','remote-activity.js','remote-mobile.css','remote-dictation.js','remote-composer.js','remote-context.js','remote-work.js','remote-images.js','remote-queue.js','remote-signals.js','remote-projects.js','remote-schedules.js','remote-preview.js','remote-fields.js','remote-speech.js'):
            file = Path(__file__).resolve().parent / name
            if not file.is_file():raise Fault(404,'Страница не найдена.')
            kind = 'text/css; charset=utf-8' if name.endswith('.css') else 'text/javascript; charset=utf-8'
            return self.respond(200,file.read_bytes(),kind,cache=True)
        if name not in ('console.html','console.js','console.css','remote.html','remote.js','remote-sync.js','remote.css','remote.webmanifest','remote-sw.js','remote-icon-192.png','remote-icon-512.png','remote-apple-touch-icon.png','remote-certificate.crt'):raise Fault(404,'Страница не найдена.')
        file = Path(__file__).resolve().parent / name
        if not file.is_file():raise Fault(404,'Страница не найдена.')
        kind = {'console.html':'text/html; charset=utf-8','console.js':'text/javascript; charset=utf-8','console.css':'text/css; charset=utf-8','remote.html':'text/html; charset=utf-8','remote.js':'text/javascript; charset=utf-8','remote-sync.js':'text/javascript; charset=utf-8','remote.css':'text/css; charset=utf-8','remote.webmanifest':'application/manifest+json; charset=utf-8','remote-sw.js':'text/javascript; charset=utf-8','remote-icon-192.png':'image/png','remote-icon-512.png':'image/png','remote-apple-touch-icon.png':'image/png','remote-certificate.crt':'application/x-x509-ca-cert'}[name]
        return self.respond(200,file.read_bytes(),kind,cache=name.startswith('remote'),filename='enki-hub-ca.crt' if name=='remote-certificate.crt' else None)
    def actor(self):
        # No accounts/tokens by explicit owner policy. Server.verify_request still
        # restricts the listener to loopback and 192.168.31.0/24; do not expose WAN.
        return self.server.hub.lan_actor(self.headers.get('X-Enki-Device-Name',''),
            self.headers.get('X-Enki-Platform','lan'))
    def dispatch(self):
        release_slot=False
        download_slot=False
        try:
            parsed=urlsplit(self.path)
            path=parsed.path
            origin=self.headers.get('Origin')
            if self.command=='GET' and path.startswith('/preview/'):
                if origin and origin!='null' and urlsplit(origin).netloc!=self.headers.get('Host'):raise Fault(403,'Недопустимый источник.')
                return self.server.hub.previews.serve(self,path)
            if origin and urlsplit(origin).netloc != self.headers.get('Host'):
                raise Fault(403,'Запрос с другого сайта отклонён.')
            if self.command=='GET' and path=='/health':return self.respond(200,{'service':'enki-hub','apiVersion':1})
            if self.command=='GET' and path in ('/remote-core.js','/remote-navigation.js','/remote-activity.js','/remote-mobile.css','/remote-dictation.js','/remote-composer.js','/remote-context.js','/remote-work.js','/remote-images.js','/remote-queue.js','/remote-signals.js','/remote-projects.js','/remote-schedules.js','/remote-preview.js','/remote-fields.js','/remote-speech.js'):
                return self.console_asset(path)
            if self.command=='GET' and path in ('/','/console','/console.html','/console.js','/console.css','/remote','/remote.html','/remote.js','/remote-sync.js','/remote.css','/remote.webmanifest','/remote-sw.js','/remote-icon-192.png','/remote-icon-512.png','/remote-apple-touch-icon.png','/remote-certificate.crt'):
                return self.console_asset(path)
            if self.command=='POST' and path=='/api/build-cache/release':
                auth=self.headers.get('Authorization','')
                self.server.hub.build_cache.release(auth[7:] if auth.startswith('Bearer ') else '')
                self.close_connection=True
                return self.respond(200,{'ok':True})
            if path.startswith('/api/build-cache/objects/'):
                if parsed.query:raise Fault(400,'Параметры кэша не поддерживаются.')
                return self.server.hub.build_cache.handle(self,path,self.server.hub.cache_device_active)
            if path.startswith('/downloads/'):
                self.close_connection=True
                if self.command!='GET':raise Fault(405,'Скачивание доступно только через GET.')
                download_slot=self.server.release_download.acquire(False)
                if not download_slot:raise Fault(429,'Загрузка обновлений занята. Повторите позже.')
                body,kind,filename=self.server.hub.releases.download(path)
                return self.respond(200,body,kind,filename=filename)
            if self.command=='GET' and path.startswith('/api/updates/artifacts/'):
                self.close_connection=True
                self.actor()
                download_slot=self.server.release_download.acquire(False)
                if not download_slot:raise Fault(429,'Загрузка обновлений занята. Повторите позже.')
            if self.command=='POST' and path=='/api/remote/tts':
                self.actor()
                return self.server.hub.remote.speech(self)
            if self.command=='POST' and path in ('/api/remote/asr','/api/remote/asr-preview'):
                return self.server.hub.remote.asr(self, preview=path.endswith('asr-preview'))
            if path.startswith('/api/grok/'):
                return self.server.hub.grok.handle(self)
            if path.startswith('/api/images/'):
                # Hub is the authenticated image gateway; ComfyUI remains inside the inference VM.
                return self.server.hub.images.handle(self, path.removeprefix('/api/images/'))
            data={}
            if self.command=='POST':
                size=int(self.headers.get('Content-Length','0'))
                limit = MAX_BODY
                if path in ('/api/updates', '/api/updates/device'):
                    self.close_connection=True
                    # Authenticate *before* accepting a large release body.
                    actor = self.actor()
                    if path == '/api/updates':self.server.hub.admin(actor)
                    release_slot=self.server.release_upload.acquire(False)
                    if not release_slot:raise Fault(429,'Публикация уже выполняется.')
                    limit = _release_module.MAX_UPLOAD
                if not 0<size<=limit or self.headers.get('Transfer-Encoding'):raise Fault(413,'Запрос слишком велик.')
                if not self.headers.get('Content-Type','').startswith('application/json'):raise Fault(415,'Нужен JSON.')
                data=json.loads(self.rfile.read(size))
                if not isinstance(data,dict):raise Fault(400,'Нужен JSON-объект.')
            if self.command=='POST' and path=='/api/build-cache/lease':
                # Browser cookies cannot authorize a compiler cache lease.
                auth=self.headers.get('Authorization','')
                actor=self.actor()
                return self.respond(200,self.server.hub.build_cache.lease(actor,data.get('platform')))
            if self.command=='POST' and path=='/api/login':
                actor=self.actor()
                sid=secrets.token_urlsafe(32)
                with self.server.hub.lock:
                    self.server.hub.cookies={k:v for k,v in self.server.hub.cookies.items() if v[1]>time.time()}
                    if len(self.server.hub.cookies)>1000:raise Fault(429,'Слишком много входов.')
                    self.server.hub.cookies[sid]=(data['token'],time.time()+1800)
                return self.respond(200,{'name':actor['name'],'admin':actor['admin']},cookie='enki_session='+sid+'; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=1800')
            if self.command=='POST' and path=='/api/logout':
                cookie=http.cookies.SimpleCookie(self.headers.get('Cookie',''))
                with self.server.hub.lock:
                    for name in ('enki_session','arvela_session'):
                        if cookie.get(name):self.server.hub.cookies.pop(cookie[name].value,None)
                return self.respond(200,{'ok':True},cookie=[name+'=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0' for name in ('enki_session','arvela_session')])
            if path.startswith('/api/'):
                return self.respond(200,self.server.hub.api(self.command,path,parse_qs(parsed.query),self.actor(),data))
            if self.command=='GET' and path in {'/','/app.js','/style.css'}:
                file=self.server.web/({'/':'index.html'}.get(path,path[1:]))
                kind={'/':'text/html; charset=utf-8','/app.js':'text/javascript; charset=utf-8','/style.css':'text/css; charset=utf-8'}[path]
                return self.respond(200,file.read_bytes(),kind)
            raise Fault(404,'Страница не найдена.')
        except (Fault, _cache_module.CacheError) as e:
            if e.status>=400:self.close_connection=True
            self.respond(e.status,{'error':e.message})
        except (ValueError,TypeError,KeyError):self.respond(400,{'error':'Некорректный запрос.'})
        except (BrokenPipeError,ConnectionResetError,TimeoutError):pass
        except Exception:
            # No payload or credential is included in the error/log.
            self.respond(500,{'error':'Ошибка хранилища. Проверьте журнал сервиса.'})
        finally:
            if release_slot:self.server.release_upload.release()
            if download_slot:self.server.release_download.release()
    do_GET=dispatch
    do_POST=dispatch
    do_PUT=dispatch
    do_HEAD=dispatch
    do_DELETE=dispatch

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--data',default=str(Path('/var/lib/enki-hub') if Path('/var/lib/enki-hub').exists() or not Path('/var/lib/arvela-hub').exists() else Path('/var/lib/arvela-hub')))
    parser.add_argument('--listen',default='0.0.0.0')
    parser.add_argument('--port',type=int,default=8443)
    parser.add_argument('--cert');parser.add_argument('--key')
    parser.add_argument('--alt-port',type=int)
    parser.add_argument('--alt-cert');parser.add_argument('--alt-key')
    parser.add_argument('--provision');parser.add_argument('--platform',default='other');parser.add_argument('--admin',action='store_true')
    parser.add_argument('--backup');parser.add_argument('--maintain',action='store_true')
    args=parser.parse_args();hub=Hub(Path(args.data))
    if args.provision:print(encode(hub.provision(args.provision,args.platform,args.admin)))
    elif args.backup:
        with hub.connection() as src,sqlite3.connect(args.backup) as dst:src.backup(dst)
    elif args.maintain:hub.maintain()
    else:
        if not args.cert or not args.key:parser.error('Production serving requires --cert and --key (HTTPS).')
        if bool(args.alt_port) != bool(args.alt_cert) or bool(args.alt_port) != bool(args.alt_key):
            parser.error('--alt-port, --alt-cert and --alt-key must be provided together.')
        if args.alt_port and args.alt_port == args.port:parser.error('Alternate HTTPS port must differ from the device port.')
        server=tls_server((args.listen,args.port),hub,args.cert,args.key)
        alt=tls_server((args.listen,args.alt_port),hub,args.alt_cert,args.alt_key) if args.alt_port else None
        thread=threading.Thread(target=alt.serve_forever,name='enki-hub-browser-tls',daemon=True) if alt else None
        if thread:thread.start()
        try:
            server.serve_forever()
        finally:
            if alt:
                alt.shutdown();alt.server_close()
            server.server_close()
            hub.close()
