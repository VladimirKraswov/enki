"""LAN static previews. No filesystem mapping, subprocesses or network forwarding."""
import base64, binascii, contextlib, hashlib, io, json, re, sqlite3, threading, time, uuid, zipfile
from urllib.parse import unquote, quote

TYPES = dict(html='text/html; charset=utf-8', css='text/css', js='text/javascript', mjs='text/javascript',
             json='application/json', png='image/png', jpg='image/jpeg', jpeg='image/jpeg', webp='image/webp',
             gif='image/gif', svg='image/svg+xml', ico='image/x-icon', avif='image/avif', glb='model/gltf-binary',
             gltf='model/gltf+json', bin='application/octet-stream', mp3='audio/mpeg', wav='audio/wav', ogg='audio/ogg',
             mp4='video/mp4', webm='video/webm', woff='font/woff', woff2='font/woff2', wasm='application/wasm')
ID = re.compile(r'[a-f0-9]{32}')
DIGEST = re.compile(r'[a-f0-9]{64}')
PART = 384 * 1024
MAX = 64 * 1024 * 1024
TTL = 30 * 86400


def allowed(name):
    return isinstance(name, str) and len(name) <= 240 and name.rsplit('.', 1)[-1].lower() in TYPES and all(
        re.fullmatch(r'[\w-][\w. @()-]{0,119}', part) and not part.endswith((' ', '.')) and
        part.lower() not in ('node_modules', 'vendor-private', 'credentials.json', 'secrets.json', 'package.json', 'package-lock.json')
        for part in name.split('/'))


class Previews:
    def __init__(self, root, fault):
        self.path, self.fault, self.lock = root / 'web-preview.sqlite', fault, threading.Lock()
        with self.db() as db:
            db.executescript('''CREATE TABLE IF NOT EXISTS chunks(hash TEXT PRIMARY KEY, data BLOB, added REAL);
              CREATE TABLE IF NOT EXISTS versions(id TEXT, rev INTEGER, device TEXT, session TEXT, title TEXT,
                entry TEXT, manifest TEXT, size INTEGER, created REAL, cover TEXT, PRIMARY KEY(id, rev));
              CREATE TABLE IF NOT EXISTS refs(id TEXT, rev INTEGER, hash TEXT, PRIMARY KEY(id,rev,hash));''')
        self.path.chmod(0o600)

    @contextlib.contextmanager
    def db(self):
        with self.lock, contextlib.closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def require(self, condition, message='Некорректный предпросмотр', code=400):
        if not condition:
            raise self.fault(code, message)

    def clean(self, db):
        db.execute('DELETE FROM versions WHERE created<?', (time.time()-TTL,))
        db.execute('DELETE FROM refs WHERE (id,rev) NOT IN (SELECT id,rev FROM versions)')
        db.execute('DELETE FROM chunks WHERE added<? AND hash NOT IN (SELECT hash FROM refs)', (time.time()-3600,))

    @staticmethod
    def info(row):
        return {k:row[k] for k in ('id','rev','title','entry','size','created','cover')}

    def api(self, actor, data):
        action, sid, pid = data.get('action'), data.get('session'), data.get('id')
        device = data.get('device') if action in ('list','remove') and data.get('device') else actor['id']
        self.require(isinstance(action,str))
        self.require(isinstance(sid,str) and re.fullmatch(r'[\w-]{1,128}', sid) and isinstance(device,str))
        with self.db() as db:
            if action=='list':
                return {'versions':[self.info(r) for r in db.execute('SELECT * FROM versions WHERE device=? AND session=? AND created>? ORDER BY created DESC LIMIT 100',(device,sid,time.time()-TTL))]}
            if action=='chunk':
                value=data.get('data');self.require(isinstance(value,str) and len(value)<=PART*4//3)
                try: raw=base64.b64decode(value,validate=True)
                except (ValueError,binascii.Error):raise self.fault(400,'Повреждённый блок')
                digest=hashlib.sha256(raw).hexdigest();self.require(digest==data.get('hash'))
                used=db.execute('SELECT coalesce(sum(length(data)),0) FROM chunks').fetchone()[0]
                if used+len(raw)>1024**3:
                    self.clean(db);used=db.execute('SELECT coalesce(sum(length(data)),0) FROM chunks').fetchone()[0]
                self.require(used+len(raw)<=1024**3,'Хранилище предпросмотров заполнено',507)
                db.execute('INSERT OR IGNORE INTO chunks VALUES (?,?,?)',(digest,raw,time.time()))
                return {'hash':digest}
            if action=='missing':
                keys=data.get('hashes');self.require(isinstance(keys,list) and len(keys)<=768 and all(isinstance(k,str) and DIGEST.fullmatch(k) for k in keys))
                return {'missing':[k for k in keys if not db.execute('SELECT 1 FROM chunks WHERE hash=?',(k,)).fetchone()]}
            self.clean(db)
            if action=='create':pid=uuid.uuid4().hex
            self.require(isinstance(pid,str) and ID.fullmatch(pid))
            old=db.execute('SELECT * FROM versions WHERE id=? AND device=? AND session=? ORDER BY rev DESC LIMIT 1',(pid,device,sid)).fetchone()
            if action!='create':self.require(old,'Проект не найден в этом чате',404)
            if action=='remove':
                self.require(data.get('revision')==old['rev'],'Версия изменилась. Обновите список.',409)
                db.execute('DELETE FROM versions WHERE id=?',(pid,));self.clean(db);return {'removed':pid}
            self.require(action in ('create','update'))
            rev=old['rev']+1 if old else 1
            if old:self.require(data.get('revision')==old['rev'],'Версия изменилась. Обновите список.',409)
            else:self.require(db.execute('SELECT count(DISTINCT id) FROM versions WHERE device=? AND session=?',(device,sid)).fetchone()[0]<10,'Не более 10 проектов на чат')
            files=data.get('files');entry=data.get('entry');title=data.get('title');cover=data.get('cover')
            self.require(isinstance(files,dict) and 1<=len(files)<=512 and all(allowed(k) for k in files))
            self.require(isinstance(entry,str) and entry in files and entry.endswith('.html') and isinstance(title,str) and 0<len(title)<=100)
            self.require(cover is None or isinstance(cover,str) and cover in files and cover.lower().endswith(('.jpg','.png','.webp')))
            refs=set();size=0;count=0
            for parts in files.values():
                self.require(isinstance(parts,list) and 1<=len(parts)<=172);count+=len(parts);self.require(count<=768)
                for digest in parts:
                    self.require(isinstance(digest,str) and DIGEST.fullmatch(digest))
                    part=db.execute('SELECT length(data) FROM chunks WHERE hash=?',(digest,)).fetchone()
                    self.require(part,'Не все блоки загружены',409);size+=part[0];refs.add(digest);self.require(size<=MAX,'Проект больше 64 МиБ',413)
            now=time.time();db.execute('INSERT INTO versions VALUES(?,?,?,?,?,?,?,?,?,?)',(pid,rev,device,sid,title,entry,json.dumps(files),size,now,cover))
            db.executemany('INSERT INTO refs VALUES(?,?,?)',[(pid,rev,k) for k in refs]);db.execute('DELETE FROM versions WHERE id=? AND rev<=?',(pid,rev-10));self.clean(db)
            return self.info(db.execute('SELECT * FROM versions WHERE id=? AND rev=?',(pid,rev)).fetchone())

    def serve(self,h,path):
        match=re.fullmatch(r'/preview/([a-f0-9]{32})/(latest|[1-9][0-9]{0,8})/(.*)',path)
        self.require(match,'Нет такого предпросмотра',404);pid,version,tail=match.groups();name=unquote(tail)
        with self.db() as db:
            row=db.execute('SELECT * FROM versions WHERE id=? AND created>? AND (?=\'latest\' OR rev=?) ORDER BY rev DESC LIMIT 1',(pid,time.time()-TTL,version,version)).fetchone()
            self.require(row,'Предпросмотр удалён или устарел',404)
            if name=='@version' and version=='latest':
                return h.respond(200,{'rev':row['rev'],'entry':row['entry']})
            if not name and version=='latest':
                return viewer(h,pid)
            if not name:
                h.send_response(302);h.send_header('Location',f'/preview/{pid}/{version}/'+quote(row['entry']));h.send_header('Cache-Control','no-store');h.send_header('Content-Length','0');h.end_headers();return
            files=json.loads(row['manifest']);archive=name=='@project.zip'
            def read(file):return b''.join(db.execute('SELECT data FROM chunks WHERE hash=?',(k,)).fetchone()[0] for k in files[file])
            if archive:
                buf=io.BytesIO()
                with zipfile.ZipFile(buf,'w') as z:
                    for file in files:z.writestr(file,read(file))
                raw=buf.getvalue();mime='application/zip'
            else:
                self.require(name in files,'Нет такого файла',404);raw=read(name);mime=TYPES[name.rsplit('.',1)[-1].lower()]
        # Opaque origin, no same-origin privileges, no credentials, no worker installation.
        host=h.headers.get('Host','');self.require(re.fullmatch(r'[A-Za-z0-9.\-]+(:\d{1,5})?',host))
        assets=f'https://{host}/preview/{pid}/{version}/'
        policy=(f"sandbox allow-scripts allow-pointer-lock; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; "
                f"script-src 'unsafe-inline' 'wasm-unsafe-eval' {assets}; style-src 'unsafe-inline' {assets}; img-src data: blob: {assets}; "
                f"media-src blob: {assets}; font-src data: {assets}; connect-src {assets}; worker-src 'none'")
        h.send_response(200);h.send_header('Content-Type',mime);h.send_header('Content-Length',str(len(raw)))
        h.send_header('Content-Security-Policy',policy);h.send_header('Referrer-Policy','no-referrer');h.send_header('X-Content-Type-Options','nosniff')
        h.send_header('Cache-Control','no-store');h.send_header('Access-Control-Allow-Origin','null');h.send_header('Permissions-Policy','camera=(), microphone=(), geolocation=()')
        if archive:h.send_header('Content-Disposition','attachment; filename="project.zip"')
        h.end_headers();h.wfile.write(raw)


def viewer(h,pid):
    # The trusted outer page never includes user HTML, metadata or an author-supplied URL.
    import secrets
    nonce=secrets.token_hex(16)
    raw=('''<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Предпросмотр Enki</title>
<style>body{margin:0;font:16px system-ui}iframe{position:fixed;inset:0;width:100%;height:100%;border:0;background:white}p{margin:2em}</style>
<p role="status">Открываю сайт…</p><iframe hidden title="Сайт проекта" allowfullscreen sandbox="allow-scripts allow-pointer-lock"></iframe>
<script nonce="NONCE">
const frame=document.querySelector('iframe'),note=document.querySelector('p');let rev=0;
async function update(){
 try{
  const res=await fetch('@version',{cache:'no-store',signal:AbortSignal.timeout(8000)});
  if(res.status===404){frame.remove();note.textContent='Предпросмотр удалён или устарел.';return;}
  const v=await res.json();if(!Number.isSafeInteger(v.rev)||!res.ok)throw Error();
  if(v.rev>rev){rev=v.rev;frame.src='../'+rev+'/'+v.entry.split('/').map(encodeURIComponent).join('/');frame.hidden=false;note.textContent='';}
 }catch{if(!rev)note.textContent='Нет связи с Hub. Повторяю подключение…';}
 setTimeout(update,document.hidden?30000:5000);
}
update();</script></html>''').replace('NONCE',nonce).encode()
    h.send_response(200);h.send_header('Content-Type','text/html; charset=utf-8');h.send_header('Content-Length',str(len(raw)))
    h.send_header('Cache-Control','no-store');h.send_header('Referrer-Policy','no-referrer');h.send_header('X-Content-Type-Options','nosniff')
    h.send_header('Content-Security-Policy',f"default-src 'none'; frame-src 'self'; connect-src 'self'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    h.end_headers();h.wfile.write(raw)
