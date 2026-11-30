"""Contracts for profile migration, queued jobs and the Gemini image gateway."""
import base64
import importlib
import io
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient
from PIL import Image

import image_provider
import provider_profiles
from image_backend import Backend, ImageRequest


def channel(**overrides):
    return {'name':'反重力工作室', 'preset':'antigravity', 'base_url':'https://image.example/v1beta',
            'model':'nano-image','auth':'x-goog-api-key','api_key':'qa-only-key','parameters':{'temperature':0.4},
            'capabilities':{'max_references':2},**overrides}


class MigrationTests(unittest.TestCase):
    def test_singletons_are_moved_once_and_old_jobs_are_untouched(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)')
            db.execute('CREATE TABLE jobs(id TEXT,options TEXT)')
            row = json.dumps({'model':'old','base_url':'https://old.example/v1','api_key':'legacy-fixture'})
            db.executemany('INSERT INTO settings VALUES(?,?)',[('image_api',row),('text_api',row),('image_prompt','"keep"')])
            db.execute("INSERT INTO jobs VALUES('old','{}')")
            provider_profiles.initialize(db)
            provider_profiles.initialize(db)
            self.assertEqual(db.execute('SELECT kind,config,active FROM provider_profiles ORDER BY kind').fetchall(),
                             [('image',row,1),('text',row,1)])
            self.assertEqual(db.execute('SELECT * FROM jobs').fetchall(),[('old','{}')])
            self.assertEqual(db.execute('SELECT key FROM settings').fetchall(),[('image_prompt',)])


class ChannelWireTests(unittest.IsolatedAsyncioTestCase):
    async def test_gemini_generation_edit_probe_and_keyless_gateway(self):
        image = io.BytesIO()
        Image.new('RGB',(64,64),'teal').save(image,format='PNG')
        png = image.getvalue()
        seen = []
        def respond(request):
            seen.append(request)
            if request.method == 'GET':
                return httpx.Response(200,json={'models':[{'name':'models/nano-image','supportedGenerationMethods':['generateContent']}]})
            return httpx.Response(200,json={'candidates':[{'content':{'parts':[{'inlineData':{
                'mimeType':'image/png','data':base64.b64encode(png).decode()}}]}}]})
        async def target(url):
            return httpx.URL(url), {}, {}
        profile = image_provider.parse_channel(channel(routes={'edit':'render/{model}:edit'}))
        native = httpx.AsyncClient
        client = lambda **kw:native(transport=httpx.MockTransport(respond),**kw)
        with tempfile.TemporaryDirectory() as directory, patch('image_backend.public_target',target), patch('image_provider.public_target',target), patch.object(httpx,'AsyncClient',client):
            self.assertEqual((await image_provider.probe(profile))['status'],'ok')
            folder = Path(directory)
            runtime = Backend(folder,client_factory=client,provider=profile)
            result = await runtime.generate(ImageRequest('create',aspect_ratio='16:9',resolution='2048',partial_images=0),folder/'source.png')
            self.assertEqual(result.output_path.read_bytes(),png)
            await runtime.generate(ImageRequest('edit',reference_paths=(result.output_path,),partial_images=0),folder/'edit.png')
            no_key = image_provider.parse_channel(channel(auth='none',api_key=''))
            await Backend(folder,client_factory=client,provider=no_key).generate(ImageRequest('draw',partial_images=0),folder/'keyless.png')
        self.assertEqual([r.url.path for r in seen],['/v1beta/models','/v1beta/models/nano-image:generateContent',
                         '/v1beta/render/nano-image:edit','/v1beta/models/nano-image:generateContent'])
        self.assertEqual(seen[1].headers['x-goog-api-key'],'qa-only-key')
        self.assertNotIn('authorization',seen[1].headers)
        self.assertNotIn('x-goog-api-key',seen[-1].headers)
        prompt = json.loads(seen[1].content)
        self.assertEqual(prompt['generationConfig']['imageConfig'],{'aspectRatio':'16:9','imageSize':'2K'})
        self.assertEqual(prompt['generationConfig']['temperature'],0.4)
        self.assertEqual(json.loads(seen[2].content)['contents'][0]['parts'][1]['inlineData']['data'],base64.b64encode(png).decode())
        with patch('image_backend.public_target',target), patch('image_provider.public_target',target), patch.object(httpx,'AsyncClient',client):
            proof=await image_provider.sample(profile)
        self.assertEqual(proof['status'],'ok')
        self.assertEqual([(step['kind'],step['width'],step['height']) for step in proof['checks']],
                         [('generate',64,64),('edit',64,64)])


class ProfileRoutesTests(unittest.TestCase):
    def test_create_switch_edit_snapshot_import_delete_and_restart(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ,{'STUDIO_DATA':temp,'STUDIO_SETUP_TOKEN':'provider-test-only'}):
            import app
            studio = importlib.reload(app)
            with TestClient(studio.app,base_url='https://image.test') as client:
                setup = client.post('/api/auth/setup',json={'username':'admin','password':'test-provider-password','setup_token':'provider-test-only'})
                headers = {'X-CSRF-Token':setup.json()['csrf'],'Origin':'https://image.test'}
                def api(method,path,body=None,status=200):
                    r = client.request(method,path,json=body,headers=headers)
                    self.assertEqual(r.status_code,status,r.text)
                    self.assertNotIn('qa-only-key',r.text)
                    return r.json()
                studio.set_setting('paused',True)
                path = '/api/settings/providers/image'
                first = api('POST',path,channel())
                second = api('POST',path,channel(name='备用'))
                api('POST',f"{path}/{first['id']}/select")
                job = api('POST','/api/jobs',{'prompt':'画一盏灯','ratio':'1:1'})
                options = api('GET','/api/jobs/'+job['ids'][0])['options']
                self.assertEqual(options['generation']['api']['model'],'nano-image')
                api('POST',f"{path}/{second['id']}/select")
                update = channel(name='已修改',model='another',api_key='',revision=first['revision'])
                api('PUT',path+'/'+first['id'],update)
                api('PUT',path+'/'+first['id'],update,409)
                self.assertEqual(options,api('GET','/api/jobs/'+job['ids'][0])['options'])
                api('POST','/api/jobs',{'prompt':'拒绝透明背景','transparent':True},400)
                api('POST',path,channel(parameters={'Authorization':'qa-only-key'}),400)
                invalid = api('PATCH','/api/settings',{'defaults':{'count':'qa-only-key'}},422)
                self.assertEqual(invalid['detail'][0]['loc'],['body','defaults','count'])
                self.assertIn('整数',invalid['detail'][0]['msg'])
                api('PATCH','/api/settings',{'defaults':{'count':3}})
                api('PATCH','/api/settings',{'defaults':{'size':'2048'}})
                api('PATCH','/api/settings',{'image_prompt':'Render the scene {prompt} with qa-only-key pasted accidentally.'})
                exported = api('GET','/api/settings/preferences/export')
                self.assertNotIn('image.example',json.dumps(exported))
                self.assertIn('[已脱敏]',exported['preferences']['image_prompt'])
                self.assertEqual(exported['preferences']['defaults']['count'],3)
                exported['preferences']['defaults']['count']=4
                api('POST','/api/settings/preferences/import',exported)
                self.assertEqual(api('GET','/api/settings')['defaults']['count'],4)
                exported['preferences']['image_api']={}
                api('POST','/api/settings/preferences/import',exported,400)
                api('DELETE',path+'/'+second['id'])
                studio.initialize()
                result = api('GET','/api/settings')
                self.assertEqual(len(result['provider_profiles']),1)
                self.assertEqual(result['provider_profiles'][0]['name'],'已修改')
                self.assertEqual(result['image_backend']['source'],'subscription')
                text_path='/api/settings/providers/text'
                language={'name':'润色','model':'text-one','protocol':'chat','auth':'bearer',
                          'base_url':'https://text.example/v1','api_key':'qa-only-key','enabled':True}
                one=api('POST',text_path,language)
                two=api('POST',text_path,{**language,'name':'视觉验收','model':'text-two','vision_model':'vision-two'})
                api('POST',text_path+'/'+two['id']+'/select')
                api('POST',f"{path}/{first['id']}/select")
                polished=api('POST','/api/jobs',{'prompt':'加入红色背景','polish':True})
                history_url='/api/jobs/'+polished['ids'][0]
                frozen=api('GET',history_url)['options']['generation']['text_api']
                self.assertEqual((frozen['profile_id'],frozen['model'],frozen['vision_model']),(two['id'],'text-two','vision-two'))
                api('POST',text_path+'/'+one['id']+'/select')
                api('DELETE',text_path+'/'+two['id'])
                self.assertEqual(api('GET',history_url)['options']['generation']['text_api'],frozen)
