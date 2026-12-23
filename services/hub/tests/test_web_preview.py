import base64, hashlib, io, json, zipfile
import test_http

class Preview(test_http.HTTP):
    def api(self,action,status=200,session='a',**fields):
        code,_,body=self.req('/api/remote/preview','POST',dict(session=session,action=action,**fields),{'X-Enki-Device-Name':'fixture'})
        self.assertEqual(code,status,body[:130]);return json.loads(body)

    def test_versions_scoped_zip_sandbox_and_removal(self):
        data=b'<h1>First</h1>';key=hashlib.sha256(data).hexdigest()
        self.assertEqual(self.api('missing',hashes=[key])['missing'],[key]);self.api('chunk',400,data='AAAA',hash=key)
        self.api('chunk',hash=key,data=base64.b64encode(data).decode());self.assertEqual(self.api('missing',hashes=[key])['missing'],[])
        base=dict(title='Fixture',entry='index.html',files={'index.html':[key]})
        for bad in ['../x.js','a/../x.js','/x.js','a\\x.js','a/.env','x.key','node_modules/a.js','secrets.json']:
            self.api('create',400,**{**base,'files':{'index.html':[key],bad:[key]}})
        v=self.api('create',**base);pid=v['id'];self.assertEqual(v['rev'],1)
        self.assertEqual(self.api('list',session='b')['versions'],[]);self.api('remove',404,session='b',id=pid)
        self.api('update',409,id=pid,revision=0,**base)
        self.api('update',id=pid,revision=1,**{**base,'files':{'index.html':[key,key]}})
        path='/preview/'+pid+'/';self.assertEqual(self.req(path+'1/')[0],302)
        self.assertIn(b'iframe',self.req(path+'latest/')[2]);self.assertEqual(json.loads(self.req(path+'latest/@version')[2])['rev'],2)
        code,headers,body=self.req(path+'latest/index.html');self.assertEqual((code,body),(200,data+data))
        self.assertIn('sandbox allow-scripts',headers['Content-Security-Policy']);self.assertNotIn('allow-same-origin',headers['Content-Security-Policy'])
        self.assertEqual(self.req(path+'1/index.html')[2],data);self.assertEqual(self.req(path+'1/../index.html')[0],404)
        self.assertEqual(self.req('/api/me',headers={'Origin':'null'})[0],403)
        with zipfile.ZipFile(io.BytesIO(self.req(path+'1/@project.zip')[2])) as z:self.assertEqual(z.read('index.html'),data)
        self.api('remove',409,id=pid,revision=1)
        self.api('remove',id=pid,revision=2);self.assertEqual(self.req(path+'latest/index.html')[0],404)
