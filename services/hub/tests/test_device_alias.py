import tempfile
import unittest
from pathlib import Path
from test_hub import m


class DeviceAlias(unittest.TestCase):
    def test_alias_preserves_identity_and_is_unique(self):
        with tempfile.TemporaryDirectory() as directory:
            hub = m.Hub(Path(directory))
            mac = hub.lan_actor('Mac', 'darwin')
            other = hub.lan_actor('Enki Mac', 'macos')
            rename = lambda actor, data: hub.api('POST','/api/devices/alias',{},actor,data)
            name = 'Энки Ольга'
            self.assertEqual(rename(mac, {'id':other['id'],'alias':'  Энки   Ольга '}), {'id':other['id'],'alias':name})
            with self.assertRaises(m.Fault) as err:
                rename(mac, {'id':mac['id'],'alias':'энки ольга'})
            self.assertEqual(err.exception.status,409)
            with self.assertRaises(m.Fault):
                rename({**mac,'admin':False}, {'id':other['id'],'alias':'Other'})
            with self.assertRaises(m.Fault):
                rename(mac, {'id':other['id'],'alias':'masked\u202ename'})
            self.assertEqual(hub.lan_actor('Enki Mac','darwin')['id'],other['id'])
            for result in (hub.workshop.api('GET','status',{},mac,None), hub.remote.overview(), hub.console_overview(mac)):
                found=next(d for d in result['devices'] if d['id']==other['id'])
                self.assertEqual((found['name'],found['technicalName']),(name,'Enki Mac'))
            command={'id':'same','device':other['id'],'session':'specified','kind':'prompt','payload':{'text':'test'}}
            hub.remote.command(command)
            with self.assertRaises(m.Fault): hub.remote.command({**command,'session':'another'})
            rename(mac, {'id':other['id'],'alias':''})
            self.assertEqual(next(d for d in hub.remote.overview()['devices'] if d['id']==other['id'])['name'],'Enki Mac')
            hub.close()

    def test_new_project_requires_fresh_capability_and_null_session(self):
        with tempfile.TemporaryDirectory() as directory:
            hub = m.Hub(Path(directory))
            try:
                mac = hub.lan_actor('Fixture', 'macos')
                cmd = {'id':'new','device':mac['id'],'session':None,'kind':'session.create','payload':{'projectName':'New','prompt':'task'}}
                with self.assertRaises(m.Fault): hub.remote.command(cmd)
                hub.remote.sync(mac, {'overview':{'capabilities':{'createProject':True}}})
                with self.assertRaises(m.Fault): hub.remote.command({**cmd,'session':'old'})
                with self.assertRaises(m.Fault): hub.remote.command({**cmd,'payload':{**cmd['payload'],'directory':'/old'}})
                self.assertEqual(hub.remote.command(cmd)['state'],'queued')
                self.assertEqual(hub.remote.command(cmd)['id'],'new')
                commands = hub.remote.sync(mac, {'overview':{}})['commands']
                self.assertEqual([(c['id'],c['session'],c['payload']) for c in commands],[('new',None,cmd['payload'])])
            finally: hub.close()
