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

                # Multi-model reuse on one channel & 11 aspect ratios
                multi = api('POST', path, {
                    'name': '可乐AI',
                    'preset': 'compatible',
                    'protocol': 'images',
                    'base_url': 'https://relay.example/v1',
                    'model': 'gpt-image-2.6-sunburst',
                    'models': ['gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'],
                    'auth': 'bearer',
                    'api_key': 'relay-secret-xyz',
                    'size_mode': 'standard',
                    'edit_field': 'image',
                    'send_background': 'transparent_only',
                    'send_quality': True,
                    'send_n': True,
                    'prompt_mode': 'raw',
                    'capabilities': {'ratios': ['1:1', '4:5', '21:9', '16:9'], 'sizes': ['1024', '2048', '4096'], 'qualities': ['low', 'medium', 'high', 'xhigh', 'max'], 'max_references': 14, 'transparent': True, 'edit': True, 'inpaint': True},
                })
                self.assertEqual(multi['models'], ['gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'])
                picked = api('POST', '/api/jobs', {
                    'prompt': '海边灯塔',
                    'ratio': '21:9',
                    'size': '4096',
                    'image_backend': {'source': 'api', 'profile_id': multi['id'], 'api_model': 'gpt-image-2.5-sunburst'},
                })
                snap = api('GET', '/api/jobs/' + picked['ids'][0])['options']['generation']['api']
                self.assertEqual(snap['model'], 'gpt-image-2.5-sunburst')
                self.assertEqual(snap['size_mode'], 'standard')

                # Same-host credential reuse via inherit_from (and cross-host rejection)
                inherited = api('POST', path, {
                    'name': '可乐AI NanoBanana',
                    'preset': 'chat_image',
                    'protocol': 'chat_image',
                    'base_url': 'https://relay.example/v1',
                    'model': 'nano-banana-2',
                    'models': ['nano-banana-2', 'nano-banana-pro'],
                    'auth': 'bearer',
                    'api_key': '',
                    'inherit_from': multi['id'],
                    'size_mode': 'tier',
                })
                self.assertEqual(inherited['protocol'], 'chat_image')
                self.assertTrue(inherited['configured'])
                # Verify inherited key actually works inside DB config without leaking
                row = studio.query('SELECT config FROM provider_profiles WHERE id=?', (inherited['id'],), True)
                self.assertEqual(json.loads(row['config'])['api_key'], 'relay-secret-xyz')
                # Cross-host inherit_from must be rejected
                api('POST', path, {
                    'name': '跨站窃密尝试',
                    'preset': 'compatible',
                    'protocol': 'images',
                    'base_url': 'https://evil.example/v1',
                    'model': 'gpt-image-2',
                    'auth': 'bearer',
                    'api_key': '',
                    'inherit_from': multi['id'],
                }, 400)


class ThirdPartyProtocolRefactorTests(unittest.IsolatedAsyncioTestCase):
    def test_resolve_size_modes_and_prompt_isolation(self):
        import generation_runtime
        ch = image_provider.parse_channel({
            'name': 'Relay', 'preset': 'compatible', 'protocol': 'images',
            'base_url': 'https://relay.example/v1', 'model': 'gpt-image-2.6-sunburst',
            'auth': 'bearer', 'api_key': 'secret', 'size_mode': 'standard',
            'prompt_mode': 'raw',
        })
        self.assertEqual(image_provider.resolve_size(ch, '16:9', '4096'), '3840x2160')
        self.assertEqual(image_provider.resolve_size(ch, '16:9', '1024'), '1536x864')
        self.assertEqual(image_provider.resolve_size(ch, '21:9', '2048'), '2560x1088')
        self.assertEqual(image_provider.resolve_size(ch, 'auto', 'auto'), 'auto')

        tier_ch = image_provider.parse_channel({
            'name': 'Tier', 'preset': 'chat_image', 'protocol': 'chat_image',
            'base_url': 'https://relay.example/v1', 'model': 'nano-banana-2',
            'auth': 'bearer', 'api_key': 'secret', 'size_mode': 'tier',
        })
        self.assertEqual(image_provider.resolve_size(tier_ch, '16:9', '4096'), '4K')
        self.assertEqual(image_provider.resolve_size(tier_ch, '16:9', '2048'), '2K')

        omit_ch = image_provider.parse_channel({
            'name': 'Omit', 'preset': 'compatible', 'protocol': 'images',
            'base_url': 'https://relay.example/v1', 'model': 'm',
            'auth': 'bearer', 'api_key': 'secret', 'size_mode': 'omit',
        })
        self.assertIsNone(image_provider.resolve_size(omit_ch, '16:9', '4096'))

        # Raw prompt_mode must NOT inherit subscription global image_prompt
        opts_raw = {
            'ratio': '16:9', 'size': '4096', 'transparent': False,
            'generation': {
                'image_backend': {'source': 'api'},
                'image_prompt': '{prompt}\nuse gpt-image-2.6-sunburst,质量xhigh',
                'api': {'prompt_mode': 'raw'},
            },
        }
        self.assertEqual(generation_runtime.image_brief(opts_raw, '一只橘猫'), '一只橘猫')
        opts_custom = {
            'ratio': '16:9', 'size': '4096', 'transparent': False,
            'generation': {
                'image_backend': {'source': 'api'},
                'image_prompt': '{prompt}\nsub-only',
                'api': {'prompt_mode': 'custom', 'prompt_template': '[HQ] {prompt}'},
            },
        }
        self.assertEqual(generation_runtime.image_brief(opts_custom, '一只橘猫'), '[HQ] 一只橘猫')

    async def test_chat_image_nanobanana_wire_and_markdown_extraction(self):
        buf = io.BytesIO()
        Image.new('RGB', (64, 64), 'orange').save(buf, format='PNG')
        png = buf.getvalue()
        b64 = base64.b64encode(png).decode()
        seen = []

        def respond(request):
            seen.append(request)
            return httpx.Response(200, json={
                'id': 'chatcmpl-1',
                'model': 'nano-banana-2',
                'choices': [{
                    'message': {
                        'role': 'assistant',
                        'content': f'生成完成：\n![image](data:image/png;base64,{b64})',
                    }
                }],
            })

        async def target(url):
            return httpx.URL(url), {}, {}

        profile = image_provider.parse_channel({
            'name': 'NanoBanana',
            'preset': 'chat_image',
            'protocol': 'chat_image',
            'base_url': 'https://relay.example/v1',
            'model': 'nano-banana-2',
            'auth': 'bearer',
            'api_key': 'nb-secret',
            'size_mode': 'tier',
            'parameters': {'extra_body': {'google': {'response_modalities': ['TEXT', 'IMAGE']}}},
        })
        native = httpx.AsyncClient
        client = lambda **kw: native(transport=httpx.MockTransport(respond), **kw)
        with tempfile.TemporaryDirectory() as directory, patch('image_backend.public_target', target), patch.object(httpx, 'AsyncClient', client):
            folder = Path(directory)
            ref = folder / 'ref.png'
            ref.write_bytes(png)
            result = await Backend(folder, client_factory=client, provider=profile).generate(
                ImageRequest('画一张电影海报', aspect_ratio='16:9', resolution='4096', reference_paths=(ref,), partial_images=0),
                folder / 'out.png',
            )
            self.assertEqual(result.output_path.read_bytes(), png)
        self.assertEqual(seen[0].url.path, '/v1/chat/completions')
        payload = json.loads(seen[0].content)
        self.assertEqual(payload['model'], 'nano-banana-2')
        self.assertEqual(payload['extra_body']['google']['image_config'], {'aspect_ratio': '16:9', 'image_size': '4K'})
        self.assertEqual(payload['extra_body']['google']['response_modalities'], ['TEXT', 'IMAGE'])
        content = payload['messages'][0]['content']
        self.assertEqual(content[0]['type'], 'text')
        self.assertEqual(content[1]['type'], 'image_url')
        self.assertTrue(content[1]['image_url']['url'].startswith('data:image/png;base64,'))

    async def test_images_repeated_field_background_policy_and_error_diagnostics(self):
        from image_backend import BackendError
        buf = io.BytesIO()
        Image.new('RGB', (48, 48), 'navy').save(buf, format='PNG')
        png = buf.getvalue()
        b64 = base64.b64encode(png).decode()
        seen = []

        def respond(request):
            seen.append(request)
            if len(seen) == 3:
                return httpx.Response(
                    400,
                    headers={'x-oneapi-request-id': 'req-oneapi-999'},
                    json={'error': {'message': 'invalid size for key relay-key-leak'}},
                )
            return httpx.Response(200, json={'data': [{'b64_json': b64}]})

        async def target(url):
            return httpx.URL(url), {}, {}

        profile = image_provider.parse_channel({
            'name': '可乐AI',
            'preset': 'compatible',
            'protocol': 'images',
            'base_url': 'https://relay.example/v1',
            'model': 'gpt-image-2.6-sunburst',
            'auth': 'bearer',
            'api_key': 'relay-key-leak',
            'size_mode': 'standard',
            'edit_field': 'image',
            'send_background': 'transparent_only',
            'send_quality': True,
            'send_n': True,
        })
        native = httpx.AsyncClient
        client = lambda **kw: native(transport=httpx.MockTransport(respond), **kw)
        with tempfile.TemporaryDirectory() as directory, patch('image_backend.public_target', target), patch.object(httpx, 'AsyncClient', client):
            folder = Path(directory)
            ref1, ref2 = folder / 'r1.png', folder / 'r2.png'
            ref1.write_bytes(png)
            ref2.write_bytes(png)
            rt = Backend(folder, client_factory=client, provider=profile)
            # 1) Text-to-image: non-transparent must omit background, send standard 3840x2160 and n=1
            await rt.generate(ImageRequest('海浪', aspect_ratio='16:9', resolution='4096', background='auto', quality='xhigh', partial_images=0), folder / 'a.png')
            body1 = json.loads(seen[0].content)
            self.assertEqual(body1['size'], '3840x2160')
            self.assertEqual(body1['n'], 1)
            self.assertEqual(body1['quality'], 'xhigh')
            self.assertNotIn('background', body1)
            # 2) Multi-ref edit: repeated "image" field (not image[]), transparent sends background=transparent
            await rt.generate(ImageRequest('融合两图', aspect_ratio='16:9', resolution='2048', background='transparent', reference_paths=(ref1, ref2), partial_images=0), folder / 'b.png')
            raw2 = seen[1].content.decode('latin1')
            self.assertEqual(raw2.count('name="image"'), 2)
            self.assertNotIn('name="image[]"', raw2)
            self.assertIn('name="background"\r\n\r\ntransparent', raw2)
            # 3) HTTP 400 surfaces status, scrubbed detail & x-oneapi-request-id
            with self.assertRaises(BackendError) as ctx:
                await rt.generate(ImageRequest('触发错误', partial_images=0), folder / 'c.png')
            self.assertEqual(ctx.exception.http_status, 400)
            self.assertEqual(ctx.exception.request_id, 'req-oneapi-999')
            self.assertIn('invalid size', ctx.exception.detail)
            self.assertNotIn('relay-key-leak', ctx.exception.detail)
