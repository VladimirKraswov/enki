import base64
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('hub_workshop_test', Path(__file__).parents[1]/'server.py')
m = importlib.util.module_from_spec(spec)
# dataclasses in a module loaded by path need it registered first.
sys.modules[spec.name] = m
spec.loader.exec_module(m)


class Exchange(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.h = m.Hub(Path(self.tmp.name))
        self.mac = self.h.authenticate(self.h.provision('Mac', 'macos')['token'])
        self.win = self.h.authenticate(self.h.provision('Windows', 'windows')['token'])

    def tearDown(self):
        self.h.close()
        self.tmp.cleanup()

    def call(self, route, actor=None, data=None, query=None):
        return self.h.api('POST' if data is not None else 'GET', '/api/workshop/'+route,
                          query or {}, actor or self.mac, data or {})

    def test_shared_turn_excludes_other_device_and_defers_explicit_prompt(self):
        a=dict(mode='acquire',session='one',agent='enki',turn='uuid-a',task='Fix upload password=hidden')
        b=dict(a,session='two',turn='uuid-b')
        lock=lambda actor,data:self.call('lock',actor,data)
        self.assertTrue(lock(self.mac,a)['granted'])
        self.assertTrue(lock(self.mac,a)['granted'])
        self.assertNotIn('hidden',str(self.call('board',self.win)))
        self.assertFalse(lock(self.win,b)['granted'])
        with self.assertRaises(m.Fault):lock(self.win,dict(a,mode='release',state='completed'))
        with self.assertRaises(m.Fault):lock(self.mac,dict(a,mode='release',turn='stale',state='completed'))
        sync=lambda:self.h.remote.sync(self.win,{'overview':{'sessions':[{'id':'two','workshop':True}]}})['commands']
        sync()
        for sid in ['two','plain']:
            self.h.remote.command(dict(id='job-'+sid,device=self.win['id'],session=sid,kind='prompt',payload={'text':'test','modelPolicy':'handoff'}))
        self.assertEqual([r['session'] for r in sync()],['plain'])
        self.assertTrue(lock(self.mac,dict(a,mode='renew'))['granted'])
        release=dict(a,mode='release',state='completed',reply='Verified')
        lock(self.mac,release)
        self.assertIn('two',[r['session'] for r in sync()])
        history=lock(self.win,b)['history']
        self.assertEqual([x['state'] for x in history],['running','completed'])
        self.assertEqual(history[1]['reply'],'Verified')
        lock(self.mac,release)  # lost receipt must not unlock a later owner
        self.assertEqual(self.call('board')['lock']['device'],self.win['id'])
        with self.h.connection() as c:c.execute('UPDATE workshop_turns SET expires=1 WHERE state="running"')
        self.assertTrue(lock(self.mac,dict(a,turn='next'))['granted'])
        with self.assertRaises(m.Fault):lock(self.win,dict(b,mode='renew'))
        self.assertEqual(self.call('board')['history'][1]['state'],'expired')

    def test_workshop_mail_is_visible_only_at_target_without_execution(self):
        msg=dict(self.message(),recipientAgent='enki')
        receipt=self.call('messages',data=msg)
        def mail(device,session):return self.call('board',device,query={'session':[session]})['letters']
        self.assertEqual(mail(self.mac,'win-session'),[])
        self.assertEqual(mail(self.win,'unrelated'),[])
        self.assertEqual(mail(self.win,'win-session')[0]['text'],msg['text'])
        self.assertEqual(self.call('board',self.win)['history'],[])
        self.call('ack',self.win,dict(id=receipt['id'],agent='enki',session='win-session'))
        self.assertEqual(mail(self.win,'win-session'),[])

    def change(self):
        return dict(requestId='push-1', agent='workshop', session='mac-session',
                    baseCommit='a'*40, commit='b'*40, summary='Reviewed timeout default',
                    files={'src/change.ts': base64.b64encode(b'export const timeout = 1800;').decode(), 'old.ts': None})

    def message(self):
        return dict(requestId='message-1', agent='workshop', session='mac-session', recipient=self.win['id'],
                    recipientAgent='workshop', recipientSession='win-session', text='Please review the timeout patch.')

    def test_changes_survive_restart_and_do_not_publish_or_execute(self):
        receipt = self.call('changes', data=self.change())
        self.h.close()
        self.h = m.Hub(Path(self.tmp.name))
        received = self.call('changes/'+receipt['id'], self.win)
        self.assertEqual(received['payload'], self.change())
        self.assertEqual(received['device'], self.mac['id'])
        self.assertEqual(self.call('changes')['items'][0]['payload']['files'], ['old.ts', 'src/change.ts'])
        self.assertFalse(self.call('status')['execution'])
        self.assertFalse(self.h.releases.head('stable')['available'])

    def test_lost_ack_is_idempotent_but_id_reuse_conflicts(self):
        first = self.call('changes', data=self.change())
        self.assertEqual(first, self.call('changes', data=self.change()))
        changed = self.change() | {'commit': 'c'*40}
        with self.assertRaises(m.Fault) as error: self.call('changes', data=changed)
        self.assertEqual(error.exception.status, 409)

    def test_mailbox_scope_receipt_and_sender_status(self):
        message = self.message()
        receipt = self.call('messages', data=message)
        query = {'agent': ['workshop'], 'session': ['win-session']}
        self.assertEqual(self.call('inbox', self.win, query=query)['items'][0]['id'], receipt['id'])
        self.assertEqual(self.call('inbox', self.mac, query=query)['items'], [])
        self.assertEqual(self.call('inbox', self.win, query=query | {'session':['other']})['items'], [])
        ack = dict(id=receipt['id'], agent='workshop', session='win-session')
        with self.assertRaises(m.Fault): self.call('ack', self.mac, ack)
        with self.assertRaises(m.Fault): self.call('ack', self.win, ack | {'session':'other'})
        self.assertEqual(self.call('ack', self.win, ack), self.call('ack', self.win, ack))
        self.assertEqual(self.call('inbox', self.win, query=query)['items'], [])
        self.assertIsNotNone(self.call('messages')['items'][0]['acknowledged'])

    def test_no_cross_device_agent_identity_or_revocation_bypass(self):
        self.call('messages', data=self.message())
        with self.h.connection() as c: c.execute('UPDATE devices SET revoked=1 WHERE id=?', (self.win['id'],))
        for route, actor, data in [('status',self.win,None), ('messages',self.mac,self.message() | {'requestId':'second'})]:
            with self.assertRaises(m.Fault): self.call(route, actor, data)
        with self.assertRaises(m.Fault): self.call('messages', data=self.message() | {'device':self.win['id']})

    def test_source_paths_and_secrets_are_rejected_atomically(self):
        for name in ['../x', '/x', 'x//y', 'x\\y', '.local/key', '.env', 'target/x', 'src/CON.ts', 'src/x.', 'src/x\ny', 'src/a b']:
            with self.subTest(name=name), self.assertRaises(m.Fault):
                self.call('changes', data=self.change() | {'files': {name:'YQ=='}})
        for content in [b'\x00', b'-----BEGIN '+b'PRIVATE KEY-----', b'sk-'+b'x'*32, b'\xff']:
            with self.assertRaises(m.Fault):
                self.call('changes', data=self.change() | {'files': {'src/x':base64.b64encode(content).decode()}})
        self.assertEqual(self.call('changes')['items'], [])

    def test_logs_are_session_scoped_redacted_and_do_not_become_conversations(self):
        log = dict(requestId='log-1', agent='workshop', session='win-session', level='critical',
                   code='shell.cleanup-unknown', operation='tool-1', detail='Bearer private-secret password=hidden')
        self.call('logs', self.win, log)
        rows = self.call('logs', query={'device':[self.win['id']], 'session':['win-session'], 'operation':['tool-1']})['items']
        self.assertEqual(len(rows), 1)
        self.assertNotIn('private-secret', rows[0]['payload']['detail'])
        self.assertNotIn('hidden', rows[0]['payload']['detail'])
        self.assertEqual(self.call('logs', query={'session':['mac-session']})['items'], [])
        with self.h.connection() as c: self.assertEqual(c.execute('SELECT COUNT(*) FROM records').fetchone()[0], 0)

    def test_pagination_does_not_skip_equal_timestamps(self):
        for i in range(3): self.call('changes', data=self.change() | {'requestId':str(i)})
        first = self.call('changes', query={'limit':['2']})
        second = self.call('changes', query={'limit':['2'], 'after':[str(first['next'])]})
        self.assertEqual(len(first['items'])+len(second['items']), 3)
        self.assertIsNone(second['next'])
        with self.assertRaises(m.Fault): self.call('changes', query={'limit':['100000']})

    def test_agent_discovery_is_observed_presence_not_online_or_execution(self):
        self.call('presence', self.win, {'agent':'enki','session':'win-session'})
        self.call('presence', self.win, {'agent':'enki','session':'win-session'})
        agents = self.call('status')['agents']
        self.assertEqual(len(agents), 1)
        self.assertEqual(agents[0]['device'], self.win['id'])
        self.assertNotIn('online', agents[0])

    def test_piggybacked_session_history_never_loses_the_real_request(self):
        # Приложение привязывает к каждому обмену пакет session-history (`records`),
        # иногда как null. Раньше Hub считал поле неизвестным и отбрасывал весь
        # запрос: агенты не регистрировались, а диагностика не сохранялась.
        for records in (None, [{'id': 'call-1', 'error': 'timeout'}]):
            registered = self.call('presence', self.win, {'agent':'enki','session':'win-session','records':records})
            self.assertEqual(registered, {'device':self.win['id'], 'agent':'enki',
                                         'session':'win-session', 'registered':True})
        self.assertEqual([a['session'] for a in self.call('status')['agents']], ['win-session'])
        log = self.call('logs', self.win, dict(requestId='log-1', agent='enki', session='win-session',
                          level='error', code='runtime.prepare', operation='call-1', detail='code 1',
                          records=[{'id':'call-1','error':'timeout'}]))
        stored = self.call('logs', self.win, query={'session':['win-session']})['items'][0]['payload']
        self.assertNotIn('records', stored)
        self.assertEqual(stored['code'], 'runtime.prepare')
        message = self.call('messages', data=self.message())
        ack = dict(id=message['id'], agent='workshop', session='win-session', records=None)
        self.assertEqual(self.call('ack', self.win, ack), {'id':message['id'], 'acknowledged':True})

    def test_piggybacked_session_history_is_still_validated(self):
        for body in ({'agent':'enki','session':'win-session','records':'trace'},
                     {'agent':'enki','session':'win-session','records':[3]},
                     {'agent':'enki','session':'win-session','records':[{'id':'x'}]*201},
                     {'agent':'enki','session':'win-session','model':'gpt'},
                     {'agent':'enki','records':None}):
            with self.subTest(body=sorted(body)), self.assertRaises(m.Fault) as error:
                self.call('presence', self.win, body)
            self.assertEqual(error.exception.status, 400)
        with self.assertRaises(m.Fault) as error:
            self.call('logs', self.win, dict(requestId='log-1', agent='enki', session='win-session',
                          level='error', code='runtime.prepare', operation='call-1', detail='', records={'id':'x'}))
        self.assertEqual(error.exception.status, 400)

    def test_automatic_ingest_failures_are_retrievable_by_original_session_and_device(self):
        record = dict(engine='pi',sessionId='win-session',id='reply',role='assistant',created=1,
                      tools=[dict(id='tool-1',name='bash',status='error',error='password=hidden timeout',durationMs=1800000)])
        self.h.ingest(self.win, {'records':[record]})
        log = self.call('logs',query={'session':['win-session'],'device':[self.win['id']]})
        self.assertEqual(len(log['historyErrors']), 1)
        self.assertNotIn('hidden', log['historyErrors'][0]['detail'])
        self.assertEqual(self.call('logs',query={'session':['other']})['historyErrors'], [])

    def test_length_without_error_and_device_diagnostics_never_return_chat_content(self):
        rec=dict(engine='pi',sessionId='cut',id='turn',role='assistant',created=100,completed=200,
                 finish='length',model='fixture',text='private-prompt',tokens={'input':3207,'cacheRead':142016,'output':16384,'reasoning':2359})
        self.h.ingest(self.win, {'records':[rec]})
        self.h.ingest(self.mac, {'records':[dict(rec,sessionId='other',id='other')]})
        old=self.call('logs',query={'session':['cut']})['historyErrors']
        self.assertEqual(len(old),1)
        self.assertEqual(old[0]['finish'],'length')
        q={'device':[self.win['id']],'diagnostics':['1']}
        view=self.call('logs',query=q)
        self.assertNotIn('private-prompt',str(view))
        self.assertEqual(len(view['turns']),1)
        self.assertEqual(view['turns'][0]['tokens'],dict(input=3207,cacheRead=142016,output=16384,reasoning=2359))
        self.assertEqual(self.call('logs',query=dict(q,session=['other']))['turns'],[])
        self.assertEqual(self.call('logs',query=dict(q,session=[view['turns'][0]['session']]))['turns'],view['turns'])

    def test_retention_only_removes_exchange_and_keeps_conversations(self):
        self.call('changes',data=self.change())
        self.h.ingest(self.mac, {'records':[dict(engine='pi',sessionId='saved',id='m',role='user',created=1)]})
        self.h.workshop.maintain(9*10**15)
        self.assertEqual(self.call('changes')['items'], [])
        with self.h.connection() as c:self.assertEqual(c.execute('SELECT COUNT(*) FROM records').fetchone()[0], 1)

if __name__ == '__main__':
    unittest.main()
