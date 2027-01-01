import http.server
import http.client
import json
import threading
import time
import unittest
from unittest.mock import patch
from test_http import HTTP
from test_hub import m


class RemoteAPI(unittest.TestCase):
    def setUp(self):
        import tempfile
        from pathlib import Path
        self.tmp = tempfile.TemporaryDirectory()
        self.h = m.Hub(Path(self.tmp.name))
        self.mac = self.h.lan_actor('MacBook', 'macos')
        self.win = self.h.lan_actor('Windows', 'windows')

    def tearDown(self): self.tmp.cleanup()

    def test_digit_leading_uuid_receipts_and_session_reads(self):
        sid = '38a5a9de-2110-46cc-94c3-2acb3f516aa7'
        cmd = '72a5a9de-2110-46cc-94c3-2acb3f516aa7'
        self.h.remote.sync(self.mac, {'overview':{'sessions':[]}})
        self.h.remote.command({'id':cmd,'device':self.mac['id'],'session':sid,'kind':'stop','payload':{}})
        get = self.h.remote.api
        self.assertEqual(get('GET','command',{'id':[cmd]},self.mac,None)['id'],cmd)
        response=get('GET','session',{'device':[self.mac['id']],'session':[sid]},self.mac,None)
        self.assertEqual([c['id'] for c in response['commands']],[cmd])

    def test_snapshots_commands_watch_and_idempotent_receipts(self):
        overview = {'version':'2.0.66','sessions':[], 'providers':{'all':[]}, 'settings':{}}
        first = self.h.remote.sync(self.mac, {'overview':overview})
        self.assertEqual(first['commands'], [])
        command = self.h.remote.command({'id':'cmd-1','device':self.mac['id'],'session':'session-1',
            'kind':'stop','payload':{}})
        self.assertEqual(command['state'],'queued')
        duplicate = self.h.remote.command({'id':'cmd-1','device':self.mac['id'],'session':'session-1',
            'kind':'stop','payload':{}})
        self.assertEqual(duplicate['id'],'cmd-1')
        with self.assertRaises(m.Fault):
            self.h.remote.command({'id':'cmd-1','device':self.mac['id'],'session':None,
                'kind':'providers.refresh','payload':{'other':True}})
        delivered = self.h.remote.sync(self.mac, {'overview':overview})
        self.assertEqual(delivered['commands'][0]['id'],'cmd-1')
        self.assertEqual(self.h.remote.sync(self.mac, {'overview':overview})['commands'][0]['id'],'cmd-1')
        self.h.remote.complete(self.mac, {'id':'cmd-1','ok':True,'result':{'errors':[]}})
        self.assertTrue(self.h.remote.complete(self.mac, {'id':'cmd-1','ok':True,'result':{'errors':[]}})['duplicate'])
        with self.assertRaises(m.Fault): self.h.remote.complete(self.win, {'id':'cmd-1','ok':True,'result':{}})
        listed = self.h.remote.overview()
        self.assertEqual(listed['authorization'],'lan-only')
        self.assertTrue(next(d for d in listed['devices'] if d['id']==self.mac['id'])['online'])
        self.h.remote.watch({'device':self.mac['id'],'session':'session-1'})
        sync = self.h.remote.sync(self.mac, {'overview':overview})
        self.assertEqual(sync['watch'],'session-1')
        self.h.remote.sync(self.mac, {'overview':overview,'detail':{'session':'session-1','messages':[{'info':{'role':'user'},'parts':[]}]}})
        detail = self.h.remote.session({'device':[self.mac['id']],'session':['session-1']})
        self.assertEqual(detail['detail']['messages'][0]['info']['role'],'user')
        self.assertEqual(detail['commands'][0]['state'],'done')

    def test_schedule_actions_relay_scoped_commands_and_keep_rule_reads_out_of_session_poll(self):
        for kind in ('schedule.read','schedule.update','schedule.remove','schedule.toggle'):
            payload={'id':'timer','expected':'revision','patch':{'prompt':'edited rules'}}
            with self.assertRaises(m.Fault):
                self.h.remote.command({'id':kind+'-invalid','device':self.mac['id'],'kind':kind,'payload':payload})
            self.h.remote.command({'id':kind,'device':self.mac['id'],'session':'chat','kind':kind,'payload':payload})
        delivered=self.h.remote.sync(self.mac,{'overview':{}})['commands']
        self.assertEqual(len(delivered),4)
        self.assertTrue(all(c['session']=='chat' and c['payload']['id']=='timer' for c in delivered))
        self.h.remote.complete(self.mac,{'id':'schedule.read','ok':True,'result':{'task':{'prompt':'private rules'}}})
        polled=self.h.remote.session({'device':[self.mac['id']],'session':['chat']})
        self.assertNotIn('schedule.read',[c['kind'] for c in polled['commands']])
        self.assertNotIn('private rules',json.dumps(polled))

    def test_projectless_and_move_payloads_keep_exact_target_and_reject_mixed_modes(self):
        self.h.remote.command({'id':'outside-create','device':self.mac['id'],'kind':'session.create','payload':{'projectless':True}})
        self.h.remote.command({'id':'move-chat','device':self.mac['id'],'session':'chat','kind':'session.move','payload':{'from':'/old','directory':'/new'}})
        for payload in ({'projectless':True,'directory':'/old'},{'projectless':True,'projectName':'New'},{'projectless':'true'}):
            with self.assertRaises(m.Fault):
                self.h.remote.command({'id':'bad-target','device':self.mac['id'],'kind':'session.create','payload':payload})
        commands=self.h.remote.sync(self.mac,{'overview':{}})['commands']
        self.assertEqual(commands[0]['payload'],{'projectless':True})
        self.assertEqual(commands[1]['session'],'chat');self.assertEqual(commands[1]['payload'],{'from':'/old','directory':'/new'})

    def test_queue_actions_relay_exact_session_and_item_without_execution_on_hub(self):
        for kind in ('queue.hold','queue.edit','queue.release','queue.remove','queue.steer'):
            payload={'item':'queued-item','expected':['text',{'providerID':'p','modelID':'m'},[]],'turn':'turn'}
            with self.assertRaises(m.Fault):
                self.h.remote.command({'id':kind+'-invalid','device':self.mac['id'],'kind':kind,'payload':payload})
            command=self.h.remote.command({'id':kind,'device':self.mac['id'],'session':'session','kind':kind,'payload':payload})
            self.assertEqual(command['state'],'queued')
        delivered=self.h.remote.sync(self.mac,{'overview':{}})['commands']
        self.assertEqual(len(delivered),5)
        for command in delivered:
            self.assertEqual(command['session'],'session')
            self.assertEqual(command['payload']['item'],'queued-item')
        self.assertEqual(self.h.remote.sync(self.win,{'overview':{}})['commands'],[])

    def test_image_receipts_are_scoped_temporary_and_never_in_session_snapshots(self):
        request = {'id':'read-image','device':self.mac['id'],'session':'images','kind':'image.read','payload':{'message':'m','part':'p','offset':0}}
        self.h.remote.command(request)
        with self.assertRaises(m.Fault):
            self.h.remote.complete(self.win, {'id':'read-image','ok':True,'result':{}})
        chunk = {'data':'A'*(192*1024),'offset':0,'next':192*1024,'total':300000,'digest':'test'}
        self.h.remote.complete(self.mac, {'id':'read-image','ok':True,'result':chunk})
        receipt = self.h.remote.api('GET','command',{'id':['read-image']},self.mac,None)
        self.assertEqual(receipt['result'],chunk)
        snapshot = self.h.remote.session({'device':[self.mac['id']],'session':['images']})
        self.assertEqual(snapshot['commands'],[])
        with self.h.connection() as c:
            c.execute('UPDATE remote_commands SET updated=0 WHERE id=?',('read-image',))
        self.h.remote.sync(self.mac,{'overview':{}})
        with self.assertRaises(m.Fault):
            self.h.remote.api('GET','command',{'id':['read-image']},self.mac,None)

    def test_prompt_with_prepared_attachment_fits_command_budget(self):
        session = 'session-files'
        payload = {'text': '', 'model': {'providerID': 'p', 'modelID': 'm'},
            'attachments': [{'filename': 'image.jpg', 'mime': 'image/jpeg', 'url': 'data:image/jpeg;base64,' + 'A' * 600_000}]}
        created = self.h.remote.command({'id': 'cmd-files', 'device': self.mac['id'], 'session': session, 'kind': 'prompt', 'payload': payload})
        self.assertEqual(created['state'], 'queued')
        with self.assertRaises(m.Fault) as too_large:
            self.h.remote.command({'id': 'cmd-too-large', 'device': self.mac['id'], 'session': session, 'kind': 'prompt',
                'payload': {'text': 'x' * (1500 * 1024)}})
        self.assertEqual(too_large.exception.status, 413)

    def test_sync_encodes_each_snapshot_once(self):
        overview = {'version': 'fixture', 'sessions': []}
        detail = {'session': 'fixture', 'messages': [{'text': 'Результат'}]}
        with patch.object(m._remote_module, 'encode', wraps=m._remote_module.encode) as encode:
            first = self.h.remote.sync(self.mac, {'overview': overview, 'detail': detail})
            self.assertEqual([call.args[0] for call in encode.call_args_list], [overview, detail])
        second = self.h.remote.sync(self.mac, {'overview': overview, 'detail': detail})
        self.assertEqual(second['revision'], first['revision'])
        self.assertEqual(second['detailRevision'], first['detailRevision'])
        with self.assertRaises(m.Fault) as error:
            self.h.remote.sync(self.mac, {'overview': {'text': 'я' * (1024 * 1024)}})
        self.assertEqual(error.exception.status, 413)
        device = next(d for d in self.h.remote.overview()['devices'] if d['id'] == self.mac['id'])
        self.assertEqual(device['revision'], first['revision'])

    def test_revisioned_atomic_detail_and_long_poll_wakeup(self):
        overview = {'version':'2.0.72','sessions':[], 'providers':{'all':[]}, 'settings':{}}
        detail = {'session':'session-1','messages':[], 'queue':{'items':[{'id':'old'}]}, 'status':{'type':'idle'}}
        first = self.h.remote.sync(self.mac, {'overview':overview,'detail':detail})
        self.assertGreater(first['revision'],0)
        self.assertEqual(first['detailRevision'],1)
        listed = self.h.remote.overview()['devices'][0]
        self.assertEqual(listed['revision'],first['revision'])
        self.assertEqual(listed['detailRevision'],1)
        same = self.h.remote.sync(self.mac, {'overview':overview,'detail':detail})
        self.assertEqual(same['revision'],first['revision'])
        self.assertGreaterEqual(same['serverTime'],first['serverTime'])
        answer = {}
        def wait_for_change():
            answer.update(self.h.remote.overview({'device':[self.mac['id']],'since':[str(first['revision'])]}))
        thread = threading.Thread(target=wait_for_change);thread.start()
        time.sleep(.05)
        detail['queue'] = {'items':[]}
        changed = self.h.remote.sync(self.mac, {'overview':overview,'detail':detail})
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertTrue(answer['waited'])
        self.assertEqual(answer['devices'][0]['revision'],changed['revision'])
        self.assertGreater(changed['revision'],first['revision'])
        current = self.h.remote.session({'device':[self.mac['id']],'session':['session-1']})
        self.assertEqual(current['revision'],changed['detailRevision'])
        self.assertEqual(current['detail']['queue']['items'],[])

    def test_stale_detail_never_presents_old_queue_as_live(self):
        overview = {'version':'2.0.74','sessions':[], 'providers':{'all':[]}, 'settings':{}}
        detail = {'session':'session-1','messages':[{'info':{'role':'user'},'parts':[]}],
                  'queue':{'sessionID':'session-1','armed':True,'items':[{'id':'old','text':'old'}]},
                  'status':{'type':'idle'},'questions':[{'id':'q'}],'permissions':[{'id':'p'}]}
        self.h.remote.sync(self.mac, {'overview':overview,'detail':detail})
        fresh = self.h.remote.session({'device':[self.mac['id']],'session':['session-1']})
        self.assertFalse(fresh['stale'])
        self.assertFalse(fresh['detail']['snapshotStale'])
        with self.h.connection() as c:
            c.execute('UPDATE remote_detail SET updated=0 WHERE device=? AND session=?',(self.mac['id'],'session-1'))
        stale = self.h.remote.session({'device':[self.mac['id']],'session':['session-1']})
        self.assertTrue(stale['stale'])
        self.assertTrue(stale['detail']['snapshotStale'])
        self.assertEqual(stale['detail']['messages'][0]['info']['role'],'user')
        self.assertEqual(stale['detail']['queue']['items'],[])
        self.assertFalse(stale['detail']['queue']['armed'])
        self.assertEqual(stale['detail']['questions'],[])
        self.assertEqual(stale['detail']['permissions'],[])
        self.assertEqual(stale['detail']['status'],{'type':'unknown'})

    def test_offline_duplicate_host_is_hidden_while_same_name_is_live(self):
        other = self.h.lan_actor('MacBook', 'windows')
        overview = {'version':'2.0.78','sessions':[], 'providers':{'all':[]}, 'settings':{}}
        self.h.remote.sync(self.mac, {'overview':overview})
        self.h.remote.sync(other, {'overview':overview})
        with self.h.connection() as c:
            c.execute('UPDATE remote_state SET updated=0 WHERE device=?', (self.mac['id'],))
        devices = self.h.remote.overview()['devices']
        self.assertEqual([d['id'] for d in devices if d['name']=='MacBook'], [other['id']])

    def test_invalid_or_cross_device_commands_fail_closed(self):
        for data in [
            {'device':self.mac['id'],'kind':'shell','payload':{}},
            {'device':self.mac['id'],'kind':'stop','payload':{}},
            {'device':'missing','session':'s','kind':'stop','payload':{}},
        ]:
            with self.subTest(data=data), self.assertRaises(m.Fault): self.h.remote.command(data)


class RemoteHTTP(HTTP):
    def test_speech_fixed_target_and_streaming_wav(self):
        import io, wave
        audio = io.BytesIO()
        with wave.open(audio, 'wb') as w:
            w.setparams((1, 2, 24000, 0, 'NONE', 'NONE'))
            w.writeframes(b'\x01\x00' * 80)
        raw = audio.getvalue()
        payload = dict(engine='rhvoice', voice='anna', text='Ответ', rate=100)
        with patch.object(m._remote_module.http.client, 'HTTPConnection', autospec=True) as conn:
            conn.return_value.getresponse.return_value.status = 200
            conn.return_value.getresponse.return_value.read.return_value = raw[:40] + b'\xff'*4 + raw[44:]
            code, headers, body = self.req('/api/remote/tts', 'POST', payload)
            self.assertEqual((code, headers['Content-Type'], body), (200, 'audio/wav', raw))
            conn.assert_called_once_with('192.168.31.59', 18082, timeout=22)
            for change in [dict(engine='other'),dict(voice='xenia'),dict(rate=220),dict(text='a'*401)]:
                self.assertEqual(self.req('/api/remote/tts','POST',{**payload,**change})[0],400)
            self.assertEqual(conn.call_count,1)

    def test_pwa_manifest_icons_and_worker_are_served_without_login(self):
        import struct
        code, headers, raw = self.req('/remote.webmanifest')
        self.assertEqual(code,200)
        self.assertEqual(headers['Content-Type'],'application/manifest+json; charset=utf-8')
        manifest = json.loads(raw)
        self.assertEqual(manifest['start_url'],'/remote')
        self.assertEqual(manifest['display'],'standalone')
        self.assertEqual([icon['sizes'] for icon in manifest['icons']],['192x192','512x512'])
        for size in (192,512):
            code, headers, icon = self.req(f'/remote-icon-{size}.png')
            self.assertEqual(code,200)
            self.assertEqual(headers['Content-Type'],'image/png')
            self.assertEqual(icon[:8],b'\x89PNG\r\n\x1a\n')
            self.assertEqual(struct.unpack('>II',icon[16:24]),(size,size))
        for asset in ('remote-core.js','remote-navigation.js','remote-activity.js','remote-mobile.css','remote-dictation.js','remote-composer.js','remote-context.js','remote-work.js','remote-images.js','remote-queue.js','remote-signals.js','remote-projects.js','remote-fields.js','remote-speech.js'):
            code, headers, raw = self.req('/' + asset)
            self.assertEqual(code, 200)
            self.assertTrue(raw)
            self.assertIn('no-cache', headers['Cache-Control'])
            self.assertIn('text/css' if asset.endswith('.css') else 'text/javascript', headers['Content-Type'])
        code, headers, worker = self.req('/remote-sw.js')
        self.assertEqual(code,200)
        self.assertIn('no-cache',headers['Cache-Control'])
        text = worker.decode()
        self.assertIn("url.pathname.startsWith('/api/')",text)
        self.assertNotIn("cache.addAll(SHELL)", text.split('self.addEventListener(\'fetch\'')[1])
        code, headers, certificate = self.req('/remote-certificate.crt')
        self.assertEqual(code,200)
        self.assertEqual(headers['Content-Type'],'application/x-x509-ca-cert')
        self.assertIn('attachment; filename="enki-hub-ca.crt"',headers['Content-Disposition'])
        self.assertIn(b'BEGIN CERTIFICATE',certificate)

    def test_page_needs_no_login_and_asr_uses_existing_service(self):
        code, _, body = self.req('/remote')
        self.assertEqual(code, 200)
        self.assertIn('Enki', body.decode())
        self.assertEqual(self.req('/api/remote/overview')[0], 200)
        seen = {}
        class ASR(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers['Content-Length'])
                seen['body'] = self.rfile.read(length)
                seen['type'] = self.headers['Content-Type']
                raw = json.dumps({'text':'Привет с телефона'}).encode()
                self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(raw))); self.end_headers(); self.wfile.write(raw)
            def log_message(self, *args): pass
        fixture = http.server.ThreadingHTTPServer(('127.0.0.1',0), ASR)
        thread = threading.Thread(target=fixture.serve_forever, daemon=True); thread.start()
        old = m._remote_module.ASR_URL
        old_preview = m._remote_module.PREVIEW_ASR_URL
        m._remote_module.ASR_URL = f'http://127.0.0.1:{fixture.server_port}/v1/audio/transcriptions'
        m._remote_module.PREVIEW_ASR_URL = m._remote_module.ASR_URL
        try:
            boundary = 'enki-test-boundary'
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.webm"\r\nContent-Type: audio/webm\r\n\r\n').encode() + b'audio' + f'\r\n--{boundary}--\r\n'.encode()
            # HTTP.req JSON-encodes structured bodies; use the raw client for audio.
            c = http.client.HTTPSConnection('localhost',self.server.server_port,context=self.ctx,timeout=5)
            c.request('POST','/api/remote/asr',body=body,headers={'Content-Type':'multipart/form-data; boundary='+boundary})
            response = c.getresponse(); raw = response.read(); code = response.status; c.close()
            self.assertEqual(code,200)
            self.assertEqual(json.loads(raw)['text'],'Привет с телефона')
            self.assertIn(b'audio',seen['body'])
            self.assertIn('multipart/form-data',seen['type'])
            c = http.client.HTTPSConnection('localhost',self.server.server_port,context=self.ctx,timeout=5)
            c.request('POST','/api/remote/asr-preview',body=body,headers={'Content-Type':'multipart/form-data; boundary='+boundary})
            response=c.getresponse();self.assertEqual(response.status,200);self.assertEqual(json.loads(response.read())['text'],'Привет с телефона');c.close()
            c = http.client.HTTPSConnection('localhost',self.server.server_port,context=self.ctx,timeout=5)
            # Oversize is rejected from headers before the body is accepted.
            c.request('POST','/api/remote/asr-preview',body=b'x',headers={'Content-Type':'multipart/form-data; boundary='+boundary,'Content-Length':'210001'})
            response=c.getresponse();self.assertEqual(response.status,413);response.read();c.close()
        finally:
            m._remote_module.PREVIEW_ASR_URL = old_preview
            m._remote_module.ASR_URL = old; fixture.shutdown(); fixture.server_close(); thread.join()
