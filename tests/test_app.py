"""Application contract tests; fake CLI outputs are never production proof."""
import importlib
import asyncio
import io
import json
import os
import sys
import tempfile
import time
import unittest
from unittest import mock
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

def runtime_image_prompt():
    from generation_runtime import DEFAULT_IMAGE_PROMPT
    return DEFAULT_IMAGE_PROMPT


class StudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        os.environ["STUDIO_DATA"] = cls.temp.name
        os.environ["STUDIO_SETUP_TOKEN"] = "test-setup-secret"
        os.environ["STUDIO_TEST_EVENTS"] = str(Path(cls.temp.name)/'cli-events')
        os.environ.pop("STUDIO_SETUP_TOKEN_FILE", None)
        import app
        cls.appmod = importlib.reload(app)
        fake = Path(cls.temp.name) / "fake-codex"
        fake.write_text(f"#!{sys.executable}\n" + '''
import sys, time, json, os, re, signal, atexit
from pathlib import Path
from PIL import Image

def runtime_image_prompt():
    from generation_runtime import DEFAULT_IMAGE_PROMPT
    return DEFAULT_IMAGE_PROMPT
if '--version' in sys.argv:
    print('codex-cli test-fake')
elif 'login' in sys.argv:
    print('Logged in using ChatGPT (test double)')
elif 'exec' in sys.argv:
    directory = Path(sys.argv[sys.argv.index('-C')+1])
    prompt = sys.stdin.read()
    metadata=json.loads((directory/'request.json').read_text(encoding='utf-8'))
    def event(action):
        if path:=os.environ.get('STUDIO_TEST_EVENTS'):
            record={'event':action,'time':time.time(),'pid':os.getpid(),'job':metadata.get('job_id',directory.name),'kind':metadata.get('kind','image'),'call':directory.name}
            folder=Path(path);folder.mkdir(exist_ok=True)
            name=f'{time.time_ns()}-{os.getpid()}-{action}'
            temporary=folder/(name+'.tmp');temporary.write_text(json.dumps(record),encoding='utf-8')
            temporary.replace(folder/(name+'.json'))
    atexit.register(event,'end')
    signal.signal(signal.SIGTERM,lambda *_:sys.exit(143))
    event('start')
    print(json.dumps({'type':'thread.started','thread_id':'test-'+metadata.get('job_id',directory.name)+'-'+directory.name}), flush=True)
    if metadata.get('kind')=='polish' and '--disable' in sys.argv:
        brief=prompt.split('Original brief:\\n',1)[-1].strip()
        print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':'Polished test brief: '+brief}}),flush=True)
        sys.exit(0)
    if 'STUDIO_STITCH_REVIEW' in prompt:
        print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':json.dumps({'pass':True,'issues':[]})}}),flush=True)
        sys.exit(0)
    if metadata.get('kind')=='local_edit':
        time.sleep(30 if 'TEST_SLOW' in prompt else .3)
        Image.new('RGB',tuple(metadata['expected_size']),(12,24,230)).save(directory/'output.png')
        sys.exit(0)
    if metadata.get('kind')=='redraw':
        slow_marker=directory.parent.parent/'.test-slow-once'
        slow='TEST_SLOW' in prompt and not slow_marker.exists()
        if slow:slow_marker.touch()
        time.sleep(30 if slow or 'TEST_PARALLEL_SLOW' in prompt else 2 if 'TEST_CONCURRENCY' in prompt else 0.2)
        reference=Path(sys.argv[sys.argv.index('-i')+1])
        size=metadata['expected_size']
        with Image.open(reference) as image:image.resize(tuple(size),Image.Resampling.BICUBIC).save(directory/'output.png')
        print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':'Synthetic test-only refinement fixture'}}),flush=True)
        sys.exit(0)
    if 'TEST_PERMANENT_FAILURE' in prompt:
        print(json.dumps({'type':'error','message':'image generation tool unavailable'}), flush=True)
        sys.exit(1)
    if 'TEST_TRANSIENT_FAILURE' in prompt and not (directory/'retried').exists():
        (directory/'retried').touch()
        print(json.dumps({'type':'error','message':'temporary upstream connection reset'}), flush=True)
        sys.exit(1)
    time.sleep(30 if 'TEST_SLOW' in prompt else 3 if 'TEST_CONCURRENCY' in prompt else 0.5)
    if metadata.get('options',{}).get('polish'):
        polished='Polished test brief: '+metadata['prompt']
        print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':'<STUDIO_POLISHED_PROMPT>'+polished+'</STUDIO_POLISHED_PROMPT>'}}),flush=True)
    Image.new('RGB',(96,96),(len(prompt)%255,20,30)).save(directory/'output.png')
    print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':'Test image contract completed'}}),flush=True)
''', encoding="utf-8")
        fake.chmod(0o700)
        cls.appmod.CODEX_BIN = str(fake)
        # Windows cannot execute a POSIX shebang directly. Keep the same fake
        # CLI and inherited pipes, but launch it through this interpreter.
        cls.subprocess_patch = None
        if os.name == 'nt':
            spawn = asyncio.create_subprocess_exec
            async def spawn_fake(program, *args, **kwargs):
                if str(program) == str(fake):
                    return await spawn(sys.executable, str(fake), *args, **kwargs)
                return await spawn(program, *args, **kwargs)
            cls.subprocess_patch = mock.patch('asyncio.create_subprocess_exec', side_effect=spawn_fake)
            cls.subprocess_patch.start()
        cls.client = TestClient(cls.appmod.app, base_url="https://image.example.com")
        cls.client.__enter__()
        r = cls.client.post("/api/auth/setup", json={"username":"admin","password":"test-password-long","setup_token":"test-setup-secret"})
        assert r.status_code == 200, r.text
        assert "HttpOnly" in r.headers["set-cookie"] and "Secure" in r.headers["set-cookie"]
        cls.headers = {"X-CSRF-Token": r.json()["csrf"], "Origin":"https://image.example.com"}
        # Contract suite drives the local fake-codex CLI double under dual subscription.
        cli_opt = cls.client.patch("/api/settings", json={"image_backend": {"transport": "cli"}}, headers=cls.headers)
        assert cli_opt.status_code == 200, cli_opt.text

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)
        if cls.subprocess_patch:
            cls.subprocess_patch.stop()
        cls.temp.cleanup()

    def post(self, path, body=None):
        return self.client.post(path, json=body or {}, headers=self.headers)

    def wait_job(self, jid, statuses=("succeeded","failed","cancelled"), timeout=12):
        deadline = time.time() + timeout
        while time.time() < deadline:
            job = self.client.get("/api/jobs/"+jid).json()
            if job["status"] in statuses:
                return job
            time.sleep(.1)
        self.fail("Job did not reach expected state: "+str(job))

    def cli_events(self,jobs):
        path=Path(self.temp.name)/'cli-events'
        records=[json.loads(p.read_text(encoding='utf-8')) for p in path.glob('*.json')] if path.exists() else []
        records.sort(key=lambda record: record['time'])
        return [r for r in records if r['job'] in jobs]

    def assert_process_exited(self, pid):
        if os.name != 'nt':
            with self.assertRaises(ProcessLookupError): os.kill(pid, 0)
            return
        # On Windows os.kill(pid, 0) can terminate a live process. Query it.
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            self.assertEqual(ctypes.get_last_error(), 87)
            return
        try:
            code = wintypes.DWORD()
            self.assertTrue(kernel.GetExitCodeProcess(handle, ctypes.byref(code)))
            self.assertNotEqual(code.value, 259, f'process {pid} is still active')
        finally:
            kernel.CloseHandle(handle)

    def stitch_folder(self,jid):
        root=self.appmod.DATA/'jobs'/jid/'stitch'
        manifest=json.loads((root/'progressive.json').read_text(encoding='utf-8'))
        return root/manifest['stages'][-1]['folder']

    def parallel_upscale_asset(self):
        import cv2
        from test_stitch_engine import texture
        fixture=io.BytesIO();Image.fromarray(cv2.cvtColor(texture(960,768),cv2.COLOR_BGR2RGB)).save(fixture,'PNG')
        return self.client.post('/api/assets',files={'file':('parallel-stitch.png',fixture.getvalue(),'image/png')},headers=self.headers).json()['asset']

    def peak_calls(self,records,kind=None):
        active=set();peak=0
        for record in records:
            if kind and record['kind']!=kind:continue
            if record['event']=='start':active.add(record['pid']);peak=max(peak,len(active))
            else:active.discard(record['pid'])
        self.assertFalse(active,'CLI processes did not all exit')
        return peak

    def test_01_auth_boundaries(self):
        anonymous = TestClient(self.appmod.app, base_url="https://image.example.com")
        self.assertEqual(anonymous.get("/api/state").status_code,401)
        self.assertEqual(anonymous.get("/media/unknown").status_code,401)
        anonymous.close()
        self.assertEqual(self.client.post("/api/jobs",json={"prompt":"x"}).status_code,403)
        self.assertEqual(self.client.post("/api/settings",json={},headers={**self.headers,"Origin":"https://evil.test"}).status_code,403)
        self.assertEqual(self.post("/api/auth/setup",{"username":"x2","password":"test-password-long","setup_token":"test-setup-secret"}).status_code,409)

    def test_02_asset_validation_cache_and_privacy(self):
        data = io.BytesIO()
        Image.new("RGB",(32,48),"red").save(data,"PNG")
        first=self.client.post("/api/assets",files={"file":("sample.png",data.getvalue(),"image/png")},headers=self.headers)
        self.assertEqual(first.status_code,200,first.text)
        second=self.client.post("/api/assets",files={"file":("different-name.png",data.getvalue(),"image/png")},headers=self.headers)
        self.assertTrue(second.json()["cached"])
        self.assertEqual(first.json()["asset"]["id"],second.json()["asset"]["id"])
        self.assertNotIn("path",first.json()["asset"])
        self.assertEqual(self.client.post("/api/assets",files={"file":("bad.png",b"not an image","image/png")},headers=self.headers).status_code,400)
        self.assertEqual(self.client.get(first.json()["asset"]["url"]).headers["content-type"],"image/png")

    def test_03_queue_reference_snapshot_and_prompt_cache(self):
        refs=self.client.get("/api/assets").json()["items"]
        r=self.post("/api/jobs",{"prompt":"A test image contract","refs":[refs[0]["id"]],"count":2,"ratio":"3:2"})
        self.assertEqual(r.status_code,200,r.text)
        jobs=[self.wait_job(j) for j in r.json()["ids"]]
        self.assertTrue(all(j["status"]=="succeeded" for j in jobs))
        self.assertNotEqual(jobs[0]["thread_id"],jobs[1]["thread_id"])
        self.assertEqual(jobs[0]["refs"],[refs[0]["id"]])
        self.assertEqual(len(jobs[0]["outputs"]),1)
        self.assertEqual(self.client.delete("/api/assets/"+refs[0]["id"],headers=self.headers).status_code,200)
        self.assertEqual(self.client.get('/media/'+refs[0]['id']).status_code,200)
        self.assertEqual(self.post('/api/assets/'+refs[0]['id']+'/restore').status_code,200)
        prompts=self.client.get("/api/prompts").json()
        self.assertEqual(sum(p["text"]=="A test image contract" for p in prompts),0)
        self.assertEqual(self.post("/api/jobs",{"prompt":"x","refs":["missing"]}).status_code,400)

    def test_04_permanent_failure_does_not_repeat(self):
        jid=self.post("/api/jobs",{"prompt":"TEST_PERMANENT_FAILURE","max_attempts":3}).json()["ids"][0]
        job=self.wait_job(jid)
        self.assertEqual(job["status"],"failed")
        self.assertEqual(job["attempt"],1)
        self.assertEqual(job["outputs"],[])
        self.assertIn("unavailable",job["error"])

    def test_05_retry_and_cancellation(self):
        self.client.patch('/api/settings',json={'paused':True},headers=self.headers)
        jid=self.post("/api/jobs",{"prompt":"TEST_TRANSIENT_FAILURE","max_attempts":2}).json()["ids"][0]
        row=self.appmod.query('SELECT options FROM jobs WHERE id=?',(jid,),True)
        options=json.loads(row['options']);options.pop('generation')
        self.appmod.write('UPDATE jobs SET options=? WHERE id=?',(json.dumps(options),jid))
        self.client.patch('/api/settings',json={'paused':False},headers=self.headers)
        job=self.wait_job(jid,timeout=15)
        self.assertEqual(job["status"],"succeeded",job)
        self.assertEqual(job["attempt"],2)
        jid=self.post("/api/jobs",{"prompt":"TEST_SLOW","max_attempts":1}).json()["ids"][0]
        self.wait_job(jid,("running",))
        time.sleep(.3)
        self.assertEqual(self.post(f"/api/jobs/{jid}/cancel").status_code,200)
        self.assertEqual(self.wait_job(jid)["status"],"cancelled")
        time.sleep(.3)
        self.assertNotIn(jid,self.appmod.PROCESSES)

    def test_06_pause_and_concurrency(self):
        def config(paused):
            return self.client.patch("/api/settings",json={"paused":paused,"concurrency":1,"max_attempts":1},headers=self.headers)
        self.assertEqual(config(True).status_code,200)
        ids=self.post("/api/jobs",{"prompt":"TEST_SLOW concurrency","count":2}).json()["ids"]
        time.sleep(1.2)
        self.assertTrue(all(self.client.get("/api/jobs/"+j).json()["status"]=="queued" for j in ids))
        config(False)
        time.sleep(1.5)
        states=[self.client.get("/api/jobs/"+j).json()["status"] for j in ids]
        self.assertEqual(states.count("running"),1)
        self.assertEqual(states.count("queued"),1)
        for jid in ids:
            self.post(f"/api/jobs/{jid}/cancel")

    def test_07_path_traversal_and_settings_limits(self):
        self.assertEqual(self.client.get("/api/jobs/not-a-uuid/log").status_code,404)
        self.assertEqual(self.client.patch("/api/settings",json={"concurrency":50},headers=self.headers).status_code,422)
        r=self.client.get("/")
        self.assertEqual(r.status_code,200)
        self.assertIn("frame-ancestors 'none'",r.headers["content-security-policy"])

    def test_08_browser_callback_is_pinned_and_checks_state(self):
        previous = dict(self.appmod.LOGIN)
        self.appmod.LOGIN.update(running=True, mode="browser", url="https://auth.openai.com/oauth/authorize?state=expected")
        try:
            for url in ("http://evil.test:1455/auth/callback?code=x&state=expected", "http://localhost:1455/auth/callback?code=x&state=wrong", "http://localhost:8788/auth/callback?code=x&state=expected", "http://localhost:1455/auth/callback?state=expected"):
                self.assertEqual(self.post("/api/setup/callback", {"url":url}).status_code, 400)
        finally:
            self.appmod.LOGIN.clear()
            self.appmod.LOGIN.update(previous)

    def test_09_model_effort_are_validated_and_snapshotted(self):
        previous = self.appmod.model_catalog()
        self.appmod.set_setting("model_catalog", previous + [{"id":"gpt-6-luna","name":"Luna","efforts":["low","high"],"default_effort":"low"}])
        try:
            settings = {"paused":True,"concurrency":1,"max_attempts":1,"model":"gpt-6-luna","effort":"high"}
            self.assertEqual(self.client.patch("/api/settings",json=settings,headers=self.headers).status_code,200)
            jid=self.post("/api/jobs",{"prompt":"Model snapshot test"}).json()["ids"][0]
            settings.update(model="gpt-6.1-sol",effort="low")
            self.assertEqual(self.client.patch("/api/settings",json=settings,headers=self.headers).status_code,200)
            job=self.client.get("/api/jobs/"+jid).json()
            self.assertEqual((job["model"],job["effort"]),("gpt-6-luna","high"))
            self.assertEqual(self.post("/api/jobs",{"prompt":"Invalid effort","model":"gpt-6-luna","effort":"ultra"}).status_code,400)
            self.post("/api/jobs/"+jid+"/cancel")
        finally:
            self.appmod.set_setting("model_catalog",previous)
            self.client.patch("/api/settings",json={"paused":False,"concurrency":2,"max_attempts":3,"model":"gpt-6.1-sol","effort":"xhigh"},headers=self.headers)

    def test_10_generated_images_are_collected_by_exact_thread(self):
        self.client.patch("/api/settings",json={"paused":True},headers=self.headers)
        jid=self.post("/api/jobs",{"prompt":"Thread-specific collection test"}).json()["ids"][0]
        self.appmod.write("UPDATE jobs SET thread_id=? WHERE id=?",("thread-right-1234567890",jid))
        base=self.appmod.CODEX_HOME/"generated_images"
        wrong=base/"thread-wrong-1234567890"
        right=base/"thread-right-1234567890"
        wrong.mkdir(parents=True)
        right.mkdir(parents=True)
        Image.new("RGB",(10,10),"red").save(wrong/"wrong.png")
        directory=self.appmod.DATA/"jobs"/jid
        self.assertIsNone(self.appmod.find_generated_image(jid,directory))
        Image.new("RGB",(10,10),"blue").save(right/"correct.png")
        self.assertEqual(self.appmod.find_generated_image(jid,directory),right/"correct.png")
        self.post("/api/jobs/"+jid+"/cancel")
        self.client.patch("/api/settings",json={"paused":False},headers=self.headers)

    def test_11_presets_save_references_and_protect_their_files(self):
        image = io.BytesIO()
        Image.new("RGB", (23, 31), "purple").save(image, "PNG")
        asset = self.client.post("/api/assets",files={"file":("preset-reference.png",image.getvalue(),"image/png")},headers=self.headers).json()["asset"]
        saved = self.post("/api/prompts", {"text":"A saved prompt with references", "refs":[asset["id"]], "options":{"ratio":"16:9","transparent":True,"model":"gpt-6.1-sol","effort":"xhigh"}})
        self.assertEqual(saved.status_code,200,saved.text)
        preset = saved.json()
        self.assertEqual(preset["refs"], [asset["id"]])
        self.assertEqual(preset["references"][0]["id"], asset["id"])
        listed = next(p for p in self.client.get("/api/prompts").json() if p["id"]==preset["id"])
        self.assertEqual(listed["options"]["ratio"],"16:9")
        self.assertEqual(self.client.delete("/api/assets/"+asset["id"],headers=self.headers).status_code,200)
        self.assertEqual(self.client.get('/media/'+asset['id']).status_code,200)
        self.assertEqual(self.post('/api/assets/'+asset['id']+'/restore').status_code,200)

    def test_12_collections_use_template_identity_and_keep_custom_names(self):
        self.client.patch("/api/settings",json={"paused":True},headers=self.headers)
        ids=[]
        try:
            template=self.post("/api/templates",{"text":"A reusable base","title":"我的模板"}).json()
            for prompt in ("A reusable base with a red object","A reusable base with a blue object"):
                ids.extend(self.post("/api/jobs",{"prompt":prompt,"template_id":template['id']}).json()["ids"])
            jobs=[self.client.get("/api/jobs/"+jid).json() for jid in ids]
            self.assertEqual(jobs[0]["collection_id"],jobs[1]["collection_id"])
            digest='tpl-'+template['id']
            self.assertEqual(jobs[0]["collection_id"],digest)
            self.assertEqual(self.client.patch("/api/collections/"+digest,json={"name":"我的图集"},headers=self.headers).status_code,200)
            ids.extend(self.post("/api/jobs",{"prompt":"Yet another creative suffix","template_id":template['id']}).json()["ids"])
            group=next(g for g in self.client.get("/api/collections").json()["items"] if g["id"]==digest)
            self.assertEqual((group["name"],group["job_count"]),("我的图集",3))
            self.assertEqual(self.client.get("/api/jobs?collection="+digest).json()["total"],3)
        finally:
            for jid in ids:self.post("/api/jobs/"+jid+"/cancel")
            self.client.patch("/api/settings",json={"paused":False},headers=self.headers)

    def test_13_call_prompt_is_validated_snapshotted_and_not_recursively_expanded(self):
        self.client.patch("/api/settings",json={"paused":True},headers=self.headers)
        jid=None
        try:
            template="Generate a real image. Ratio: {ratio}. References: {references}. Prompt: {prompt}"
            self.assertEqual(self.client.patch("/api/settings",json={"paused":True,"call_prompt":template,"image_prompt":template},headers=self.headers).status_code,200)
            jid=self.post("/api/jobs",{"prompt":"Literal {ratio} inside creative text"}).json()["ids"][0]
            self.client.patch("/api/settings",json={"paused":True,"call_prompt":"Another worker request with {prompt}","image_prompt":"Another image request with {prompt}"},headers=self.headers)
            job=self.client.get("/api/jobs/"+jid).json()
            self.assertEqual(job["options"]["call_prompt"],template)
            raw=self.appmod.query("SELECT * FROM jobs WHERE id=?",(jid,),True)
            rendered=self.appmod.make_instruction(raw,self.appmod.DATA/"jobs"/jid)
            self.assertIn("Ratio: 1:1",rendered)
            self.assertIn("Literal {ratio} inside creative text",rendered)
            self.assertEqual(self.client.patch("/api/settings",json={"call_prompt":"A template without the required variable"},headers=self.headers).status_code,400)
        finally:
            if jid:self.post("/api/jobs/"+jid+"/cancel")
            self.client.patch("/api/settings",json={"paused":False,"call_prompt":self.appmod.DEFAULT_CALL_PROMPT,"image_prompt":runtime_image_prompt()},headers=self.headers)

    def test_14_migration_consolidates_live_untagged_batches(self):
        self.client.patch("/api/settings",json={"paused":True},headers=self.headers)
        jid=self.post("/api/jobs",{"prompt":"Legacy grouping migration"}).json()["ids"][0]
        job=self.client.get("/api/jobs/"+jid).json()
        digest='request-'+job['batch_id']
        self.appmod.write('INSERT INTO collections(id,name,prompt,created,updated) VALUES(?,?,?,?,?)',(digest,'Legacy request','Legacy grouping migration',time.time(),time.time()))
        self.appmod.write("UPDATE jobs SET collection_id=? WHERE id=?",(digest,jid))
        self.appmod.initialize()
        self.assertEqual(self.client.get("/api/jobs/"+jid).json()["collection_id"],'untemplated')
        self.post("/api/jobs/"+jid+"/cancel")
        self.client.patch("/api/settings",json={"paused":False},headers=self.headers)

    def test_15_account_and_other_session_controls(self):
        account=self.client.get("/api/account").json()
        self.assertEqual(account["username"],"admin")
        self.assertEqual(self.client.patch("/api/account",json={"username":"changed","current_password":"wrong-password"},headers=self.headers).status_code,400)
        other=TestClient(self.appmod.app,base_url="https://image.example.com")
        self.assertEqual(other.post("/api/auth/login",json={"username":"admin","password":"test-password-long"}).status_code,200)
        self.assertEqual(self.post("/api/account/revoke-sessions").status_code,200)
        self.assertEqual(other.get("/api/state").status_code,401)
        self.assertEqual(self.client.get("/api/state").status_code,200)
        other.close()

    def test_16_detached_templates_are_independent_and_edits_keep_identity(self):
        self.client.patch("/api/settings",json={"paused":True},headers=self.headers)
        ids=[]
        try:
            before=self.client.get('/api/jobs?collection=untemplated').json()['total']
            first=self.post("/api/templates",{"text":"A shared base","title":"Base A"}).json()
            second=self.post("/api/templates",{"text":"A shared base","title":"Base B"}).json()
            self.assertNotEqual(first['id'],second['id'])
            one=self.post("/api/jobs",{"prompt":"Identical final text","template_id":first['id']}).json()
            two=self.post("/api/jobs",{"prompt":"Identical final text","template_id":second['id']}).json()
            detached=self.post("/api/jobs",{"prompt":"Identical final text","template_id":None,"count":2}).json()
            independent=self.post("/api/jobs",{"prompt":"Identical final text"}).json()
            ids=one['ids']+two['ids']+detached['ids']+independent['ids']
            self.assertEqual(len({one['collection_id'],two['collection_id'],detached['collection_id'],independent['collection_id']}),3)
            self.assertEqual(detached['collection_id'],independent['collection_id'])
            self.assertEqual(detached['collection_id'],'untemplated')
            self.assertEqual(self.client.get('/api/jobs?collection=untemplated').json()['total'],before+3)
            changed=self.client.put('/api/templates/'+first['id'],json={"text":"Shorter base","title":"Edited base","refs":[]},headers=self.headers)
            self.assertEqual(changed.status_code,200,changed.text)
            self.assertEqual(changed.json()['id'],first['id'])
            self.assertEqual(self.client.get('/api/jobs/'+one['ids'][0]).json()['prompt'],'Identical final text')
            self.assertEqual(self.post('/api/jobs',{"prompt":"x","template_id":"does-not-exist"}).status_code,400)
        finally:
            for jid in ids:self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch("/api/settings",json={"paused":False},headers=self.headers)

    def test_17_reference_only_templates_and_subset_edits(self):
        assets=self.client.get('/api/assets').json()['items']
        saved=self.post('/api/templates',{"title":"Reference only","text":"","refs":[a['id'] for a in assets[:2]]})
        self.assertEqual(saved.status_code,200,saved.text)
        template=saved.json()
        changed=self.client.put('/api/templates/'+template['id'],json={"title":"Partial template","text":"Only the reusable part","refs":template['refs'][:1]},headers=self.headers)
        self.assertEqual(changed.status_code,200,changed.text)
        self.assertEqual(len(changed.json()['refs']),1)
        for aid in template['refs']:
            self.assertEqual(self.client.get('/media/'+aid).status_code,200)


    def test_18_polish_size_and_template_snapshots(self):
        self.client.patch('/api/settings',json={'paused':True},headers=self.headers)
        ids=[]
        try:
            original="Keep the user's brief verbatim: {prompt}. Ratio {ratio}."
            enhanced='Act as an art director and design composition, light and style. Brief: {prompt}. Size: {size}.'
            r=self.client.patch('/api/settings',json={'paused':True,'call_prompt':original,'polish_prompt':enhanced},headers=self.headers)
            self.assertEqual(r.status_code,200,r.text)
            saved=self.post('/api/templates',{'text':'A moonlit scene','options':{'polish':True,'size':'2048'}}).json()
            self.assertEqual(saved['options'],{'polish':True,'size':'2048'})
            for polish in (False,True):
                result=self.post('/api/jobs',{'prompt':'Keep literal {size} and {ratio}','polish':polish,'size':'2048'})
                self.assertEqual(result.status_code,200,result.text)
                jid=result.json()['ids'][0];ids.append(jid)
                job=self.client.get('/api/jobs/'+jid).json()
                self.assertEqual(job['options']['call_prompt'],enhanced if polish else original)
                self.assertEqual(job['options']['polish'],polish)
                raw=self.appmod.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
                instruction=self.appmod.make_instruction(raw,self.appmod.DATA/'jobs'/jid)
                self.assertIn('2048x2048',instruction)
                self.assertIn('Keep literal {size} and {ratio}',instruction)
            self.client.patch('/api/settings',json={'paused':True,'polish_prompt':'A changed art director instruction: {prompt}'},headers=self.headers)
            self.assertEqual(self.client.get('/api/jobs/'+ids[1]).json()['options']['call_prompt'],enhanced)
            self.assertEqual(self.post('/api/jobs',{'prompt':'x','size':'99999'}).status_code,422)
            self.assertEqual(job['options']['generation']['image_backend']['image_model'], 'gpt-image-2.5-sunburst')
            self.assertIn('gpt-image-2.5-sunburst',job['options']['image_requirements'])
            self.assertEqual(self.client.patch('/api/settings',json={'polish_prompt':'No creative variable included here'},headers=self.headers).status_code,400)
        finally:
            for jid in ids:self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False,'call_prompt':self.appmod.DEFAULT_CALL_PROMPT,'polish_prompt':self.appmod.DEFAULT_POLISH_PROMPT},headers=self.headers)

    def test_19_deleted_images_and_collections_are_recoverable(self):
        job=next(j for j in self.client.get('/api/jobs').json()['items'] if j['outputs'])
        asset=job['outputs'][0];cid=job['collection_id']
        job_count=self.client.get('/api/jobs?collection='+cid).json()['total']
        self.assertEqual(self.client.delete('/api/assets/'+asset['id'],headers=self.headers).status_code,200)
        self.assertNotIn(asset['id'],[a['id'] for a in self.client.get('/api/assets?kind=all').json()['items']])
        self.assertIn(asset['id'],[a['id'] for a in self.client.get('/api/assets?kind=all&deleted=true').json()['items']])
        self.assertEqual(self.client.get(asset['url']).status_code,200)
        self.assertEqual(self.post('/api/assets/'+asset['id']+'/restore').status_code,200)
        self.assertIn(asset['id'],[a['id'] for a in self.client.get('/api/jobs/'+job['id']).json()['outputs']])
        self.assertEqual(self.client.delete('/api/collections/'+cid,headers=self.headers).status_code,200)
        self.assertNotIn(cid,[g['id'] for g in self.client.get('/api/collections').json()['items']])
        self.assertIn(cid,[g['id'] for g in self.client.get('/api/collections?deleted=true').json()['items']])
        self.assertEqual(self.client.get('/api/jobs?collection='+cid).json()['total'],job_count)
        self.assertEqual(self.post('/api/collections/'+cid+'/restore').status_code,200)
        self.assertIn(cid,[g['id'] for g in self.client.get('/api/collections').json()['items']])

    def test_20_installable_app_files_and_private_cache_boundaries(self):
        anonymous=TestClient(self.appmod.app,base_url='https://image.example.com')
        manifest=anonymous.get('/static/manifest.webmanifest')
        self.assertEqual(manifest.status_code,200)
        self.assertEqual(manifest.json()['display'],'standalone')
        self.assertEqual(manifest.json()['orientation'],'portrait-primary')
        for icon in manifest.json()['icons']:
            self.assertEqual(anonymous.get(icon['src']).status_code,200)
        worker=anonymous.get('/sw.js')
        self.assertEqual(worker.headers['service-worker-allowed'],'/')
        self.assertEqual(worker.headers['cache-control'],'no-cache')
        self.assertIn("'/api/auth/state'",worker.text)
        self.assertIn('IMAGE_CACHE_CLEAR',worker.text)
        self.assertIn('MAX_BYTES=192*1024*1024',worker.text)
        self.assertEqual(anonymous.get('/api/assets?deleted=true').status_code,401)
        self.assertEqual(anonymous.post('/api/assets/unknown/restore').status_code,401)
        anonymous.close()


    def test_21_progress_uses_cli_events_and_explicit_worker_reports(self):
        stage=self.appmod.stage_from_event
        self.assertEqual(stage({'type':'thread.started'}),('thinking','cli'))
        self.assertEqual(stage({'type':'item.completed','item':{'type':'agent_message','text':'[STUDIO_STAGE:image_generation]'}}),('generating','worker'))
        self.assertEqual(stage({'type':'item.completed','item':{'type':'agent_message','text':'[STUDIO_STAGE:receiving]'}}),('receiving','worker'))
        self.assertEqual(stage({'type':'turn.completed'}),('receiving','cli'))
        self.assertIsNone(stage({'type':'item.completed','item':{'type':'agent_message','text':'I might generate something later'}}))
        self.assertIsNone(stage({'type':'item.started','item':{'type':'mcp_tool_call','tool':'unrelated_tool'}}))
        self.assertEqual(stage({'type':'item.started','item':{'type':'image_generation'}}),('generating','cli'))
        self.assertEqual(stage({'type':'item.completed','item':{'type':'image_generation'}}),('receiving','cli'))
        p=self.appmod.job_progress({'status':'running','stage':'generating','stage_source':'worker','stage_updated':100})
        self.assertEqual((p['label'],p['step'],p['indeterminate']),('等待生图返回',3,True))
        self.assertIsNone(p.get('percent'))
        self.assertEqual(self.appmod.job_progress({'status':'succeeded'})['indeterminate'],False)
        self.client.patch('/api/settings',json={'paused':True},headers=self.headers)
        jid=self.post('/api/jobs',{'prompt':'Progress regression'}).json()['ids'][0]
        try:
            self.appmod.write("UPDATE jobs SET status='running',stage='sending' WHERE id=?",(jid,))
            self.appmod.set_job_stage(jid,'generating','worker')
            self.appmod.set_job_stage(jid,'thinking','cli')
            self.assertEqual(self.client.get('/api/jobs/'+jid).json()['progress']['stage'],'generating')
            self.post('/api/jobs/'+jid+'/cancel')
            self.appmod.set_job_stage(jid,'receiving')
            self.assertEqual(self.client.get('/api/jobs/'+jid).json()['progress']['stage'],'cancelled')
        finally:
            self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False},headers=self.headers)


    def test_22_stitch_pipeline_and_asset_send_to_upscale(self):
        import cv2
        from test_stitch_engine import texture
        fixture=io.BytesIO();Image.fromarray(cv2.cvtColor(texture(320,256),cv2.COLOR_BGR2RGB)).save(fixture,'PNG')
        asset=self.client.post('/api/assets',files={'file':('stitch-fixture.png',fixture.getvalue(),'image/png')},headers=self.headers).json()['asset']
        self.assertEqual(self.post('/api/assets/'+asset['id']+'/upscale',{'factor':5}).status_code,422)
        request=self.post('/api/assets/'+asset['id']+'/upscale',{'factor':4})
        self.assertEqual(request.status_code,200,request.text)
        jid=request.json()['ids'][0]
        job=self.wait_job(jid,timeout=75)
        self.assertEqual(job['status'],'succeeded',job['error'])
        self.assertEqual((job['outputs'][0]['width'],job['outputs'][0]['height']),(640,512))
        self.assertEqual(job['progress']['percent'],100)
        self.assertEqual(job['options']['source_asset_id'],asset['id'])
        report=self.client.get('/api/jobs/'+jid+'/stitch/report').json()
        self.assertEqual(report['uncovered_pixels'],0)
        self.assertEqual(report['bands'],7)
        self.assertTrue(report['visual_review']['pass'])
        self.assertEqual(self.client.get('/api/jobs/'+jid+'/stitch/inspection').status_code,200)
        self.assertEqual(self.client.get('/api/jobs/'+jid+'/stitch/not-allowed').status_code,404)
        anonymous=TestClient(self.appmod.app,base_url='https://image.example.com')
        self.assertEqual(anonymous.get('/api/jobs/'+jid+'/stitch/preview').status_code,401)
        anonymous.close()
        saved=self.post('/api/templates',{'text':'stitch preset','options':{'stitch':16}}).json()
        self.assertEqual(saved['options']['stitch'],16)

    def test_23_stitch_cancellation_preserves_checkpoints(self):
        import cv2
        from test_stitch_engine import texture
        fixture=io.BytesIO();Image.fromarray(cv2.cvtColor(texture(320,256),cv2.COLOR_BGR2RGB)).save(fixture,'PNG')
        asset=self.client.post('/api/assets',files={'file':('TEST_SLOW-stitch.png',fixture.getvalue(),'image/png')},headers=self.headers).json()['asset']
        # Duplicate normalized pixels reuse the prior asset, so put the trigger in this job's brief.
        r=self.post('/api/jobs',{'prompt':'TEST_SLOW checkpoint cancellation','refs':[asset['id']],'source_asset_id':asset['id'],'stitch':4})
        self.assertEqual(r.status_code,200,r.text);jid=r.json()['ids'][0]
        deadline=time.time()+15
        while time.time()<deadline:
            job=self.client.get('/api/jobs/'+jid).json()
            if job['progress']['stage']=='redraw':break
            time.sleep(.2)
        self.assertEqual(self.post('/api/jobs/'+jid+'/cancel').status_code,200)
        cancelled=self.wait_job(jid)
        self.assertEqual(cancelled['status'],'cancelled')
        self.assertFalse(cancelled['progress']['indeterminate'])
        time.sleep(.5)
        self.assertNotIn(jid,self.appmod.PROCESSES)
        self.assertTrue((self.appmod.DATA/'jobs'/jid/'stitch'/'base.png').exists())
        base=self.appmod.DATA/'jobs'/jid/'stitch'/'base.png';stamp=base.stat().st_mtime_ns
        self.assertEqual(self.post('/api/jobs/'+jid+'/retry').status_code,200)
        resumed=self.wait_job(jid,timeout=75)
        self.assertEqual(resumed['status'],'succeeded',resumed['error'])
        self.assertEqual(base.stat().st_mtime_ns,stamp)

    def test_24_four_redraw_children_share_four_slots_and_use_verbatim_calls(self):
        asset=self.parallel_upscale_asset()
        legacy='STUDIO_TILE_REFINEMENT\n完整流程由工作台执行：SIFT、Graph Cut；后端已经预装依赖。{prompt}'
        self.client.patch('/api/settings',json={'paused':True,'concurrency':4,'max_attempts':1,'stitch_prompt':legacy},headers=self.headers)
        jid=None
        try:
            jid=self.post('/api/jobs',{'prompt':'TEST_CONCURRENCY four children','source_asset_id':asset['id'],'stitch':4,'polish':True}).json()['ids'][0]
            self.client.patch('/api/settings',json={'paused':False,'concurrency':4,'max_attempts':1},headers=self.headers)
            job=self.wait_job(jid,timeout=75)
            self.assertEqual(job['status'],'succeeded',job['error'])
            events=self.cli_events({jid})
            self.assertEqual(self.peak_calls(events,'redraw'),4)
            self.assertLessEqual(self.peak_calls(events),4)
            requests=[json.loads(p.read_text(encoding='utf-8')) for p in self.stitch_folder(jid).joinpath('calls').glob('*/request.json')]
            redraw=[r for r in requests if r['kind']=='redraw']
            self.assertEqual(len(redraw),4)
            import upscale_prompts
            snapshot=job['options']['upscale_prompts']
            for request in redraw:
                text=request['worker_instruction']
                metadata=request['prompt_metadata'];values=metadata['variables']
                self.assertTrue(text.endswith(upscale_prompts.render(snapshot['templates']['image_call'],values)))
                self.assertIn('built-in image-generation tool',text)
                tile=next(part for part in metadata['components'] if part['key']=='tile')
                self.assertTrue(tile['enabled'])
                self.assertEqual(tile['text'],upscale_prompts.render(snapshot['templates']['tile'],values))
                self.assertIn(tile['text'],text)
                self.assertNotIn('TEST_CONCURRENCY four children',text)
                self.assertNotIn('Act as an art director',text)
                for forbidden in ('SIFT','Graph Cut','NumPy','拉普拉斯','完整流程','细化后的'):
                    self.assertNotIn(forbidden,text)
        finally:
            if jid and self.client.get('/api/jobs/'+jid).json()['status']=='running':self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False,'concurrency':2,'max_attempts':3,'stitch_prompt':self.appmod.DEFAULT_STITCH_PROMPT},headers=self.headers)

    def test_25_normal_generation_and_redraw_children_obey_one_global_limit(self):
        asset=self.parallel_upscale_asset()
        self.client.patch('/api/settings',json={'paused':True,'concurrency':2,'max_attempts':1},headers=self.headers)
        ids=[]
        try:
            ids+=self.post('/api/jobs',{'prompt':'TEST_CONCURRENCY mixed tiles','upscale_requirements':'TEST_CONCURRENCY','source_asset_id':asset['id'],'stitch':4}).json()['ids']
            ids+=self.post('/api/jobs',{'prompt':'TEST_CONCURRENCY ordinary image'}).json()['ids']
            self.client.patch('/api/settings',json={'paused':False,'concurrency':2,'max_attempts':1},headers=self.headers)
            for jid in ids:
                job=self.wait_job(jid,timeout=75);self.assertEqual(job['status'],'succeeded',job['error'])
            events=self.cli_events(set(ids));self.assertEqual(self.peak_calls(events),2)
            self.assertTrue(any(r['kind']=='redraw' for r in events))
            self.assertTrue(any(r['kind']=='image' for r in events))
        finally:
            for jid in ids:
                if self.client.get('/api/jobs/'+jid).json()['status']=='running':self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False,'concurrency':2,'max_attempts':3},headers=self.headers)

    def test_26_cancel_stops_all_four_children_and_releases_their_permits(self):
        asset=self.parallel_upscale_asset()
        self.client.patch('/api/settings',json={'paused':False,'concurrency':4,'max_attempts':1},headers=self.headers)
        jid=None
        try:
            jid=self.post('/api/jobs',{'prompt':'TEST_PARALLEL_SLOW cancellation','upscale_requirements':'TEST_PARALLEL_SLOW','source_asset_id':asset['id'],'stitch':4}).json()['ids'][0]
            deadline=time.time()+20
            while time.time()<deadline:
                started=[r for r in self.cli_events({jid}) if r['event']=='start' and r['kind']=='redraw']
                if len(started)==4:break
                time.sleep(.1)
            self.assertEqual(len(started),4)
            current=self.client.get('/api/jobs/'+jid).json()
            self.assertEqual(current['progress']['active'],4)
            self.assertEqual(self.post('/api/jobs/'+jid+'/cancel').status_code,200)
            self.assertEqual(self.client.get('/api/jobs/'+jid).json()['status'],'cancelled')
            self.assertEqual(self.appmod.job_processes(jid),[])
            for record in started:self.assert_process_exited(record['pid'])
            # Windows force-terminates processes without running Python atexit.
            if os.name != 'nt':self.assertEqual(self.peak_calls(self.cli_events({jid}),'redraw'),4)
            snapshot=self.client.get('/api/state').json()['calls']
            self.assertEqual((snapshot['active'],snapshot['waiting']),(0,0))
            probe=self.post('/api/jobs',{'prompt':'Capacity is reusable after cancelling all children'}).json()['ids'][0]
            self.assertEqual(self.wait_job(probe)['status'],'succeeded')
        finally:
            if jid and self.client.get('/api/jobs/'+jid).json()['status']=='running':self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False,'concurrency':2,'max_attempts':3},headers=self.headers)


    def test_27_local_edit_validates_region_and_requires_login(self):
        asset=self.client.get('/api/assets?kind=reference').json()['items'][0]
        payload={'prompt':'Change only the selected flower','region':{'x':40,'y':40,'width':80,'height':80}}
        anonymous=TestClient(self.appmod.app,base_url='https://image.example.com')
        self.assertEqual(anonymous.post('/api/assets/'+asset['id']+'/inpaint',json=payload).status_code,401);anonymous.close()
        self.assertEqual(self.post('/api/assets/missing/inpaint',payload).status_code,404)
        for region,status in (({'x':-1,'y':0,'width':40,'height':40},422),({'x':0,'y':0,'width':8,'height':40},422),({'x':asset['width']-10,'y':0,'width':40,'height':40},400)):
            self.assertEqual(self.post('/api/assets/'+asset['id']+'/inpaint',{**payload,'region':region}).status_code,status)
        self.assertEqual(self.post('/api/jobs',{'prompt':'Invalid combined request','source_asset_id':asset['id'],'stitch':4,'region':payload['region']}).status_code,400)

    def test_28_local_edit_publishes_full_image_and_preserves_every_outside_pixel(self):
        import numpy as np
        fixture=io.BytesIO();Image.new('RGB',(240,200),'white').save(fixture,'PNG')
        asset=self.client.post('/api/assets',files={'file':('local-fixture.png',fixture.getvalue(),'image/png')},headers=self.headers).json()['asset']
        region={'x':60,'y':50,'width':120,'height':100}
        source=np.array(Image.open(io.BytesIO(self.client.get(asset['url']).content)).convert('RGB'))
        result=self.post('/api/assets/'+asset['id']+'/inpaint',{'prompt':'Replace the selected detail with blue','region':region})
        self.assertEqual(result.status_code,200,result.text);jid=result.json()['ids'][0]
        job=self.wait_job(jid);self.assertEqual(job['status'],'succeeded',job['error'])
        edited=np.array(Image.open(io.BytesIO(self.client.get(job['outputs'][0]['url']).content)).convert('RGB'))
        self.assertEqual(edited.shape,source.shape)
        mask=np.ones(source.shape[:2],dtype=bool);mask[50:150,60:180]=False
        np.testing.assert_array_equal(edited[mask],source[mask]);self.assertFalse(np.array_equal(edited[~mask],source[~mask]))
        self.assertEqual(job['image_dimensions']['source'],job['image_dimensions']['result'])
        self.assertEqual(job['source_image']['id'],asset['id'])
        self.assertIn('reference-3.png',job['call_instruction']);self.assertNotIn('Act as an art director',job['call_instruction'])
        np.testing.assert_array_equal(np.array(Image.open(io.BytesIO(self.client.get(asset['url']).content)).convert('RGB')),source)

    def test_29_job_dimensions_distinguish_upscale_source_target_and_actual_output(self):
        jobs=self.client.get('/api/jobs?limit=100').json()['items']
        job=next(j for j in jobs if j['status']=='succeeded' and j['options'].get('stitch')==4)
        detail=self.client.get('/api/jobs/'+job['id']).json();sizes=detail['image_dimensions']
        self.assertEqual(sizes['target'],sizes['result'])
        self.assertEqual(sizes['source']['width']*2,sizes['result']['width'])
        ordinary=next(j for j in jobs if j['status']=='succeeded' and not j['options'].get('stitch') and not j['options'].get('region'))
        actual=self.client.get('/api/jobs/'+ordinary['id']).json()['image_dimensions']['result']
        self.assertEqual(actual,{'width':96,'height':96})

    def test_30_cancel_local_edit_does_not_publish_or_modify_source(self):
        asset=self.client.get('/api/assets?kind=reference').json()['items'][0]
        before=self.client.get(asset['url']).content
        jid=self.post('/api/assets/'+asset['id']+'/inpaint',{'prompt':'TEST_SLOW local cancellation','region':{'x':20,'y':30,'width':80,'height':80}}).json()['ids'][0]
        deadline=time.time()+10
        while time.time()<deadline:
            if self.appmod.job_processes(jid):break
            time.sleep(.05)
        self.assertTrue(self.appmod.job_processes(jid))
        self.assertEqual(self.post('/api/jobs/'+jid+'/cancel').status_code,200)
        self.assertEqual(self.client.get('/api/jobs/'+jid).json()['outputs'],[])
        self.assertEqual(self.appmod.job_processes(jid),[])
        self.assertEqual(self.client.get(asset['url']).content,before)


    def test_31_new_upscale_base_can_be_saved_and_used_for_a_local_edit(self):
        source=self.client.get('/api/assets?kind=reference').json()['items'][0]
        self.client.patch('/api/settings',json={'paused':True},headers=self.headers)
        jid=None
        try:
            jid=self.post('/api/jobs',{'prompt':'New creation upscale base fixture','stitch':4}).json()['ids'][0]
            base=self.appmod.DATA/'jobs'/jid/'stitch'/'base.png';base.parent.mkdir(parents=True,exist_ok=True);base.write_bytes(self.client.get(source['url']).content)
            detail=self.client.get('/api/jobs/'+jid).json()
            self.assertEqual(detail['source_image']['source_job_id'],jid)
            self.assertEqual(detail['image_dimensions']['target']['width'],source['width']*2)
            saved=self.post('/api/jobs/'+jid+'/source-asset');self.assertEqual(saved.status_code,200,saved.text)
            self.assertEqual(self.client.get(saved.json()['url']).content,base.read_bytes())
            anonymous=TestClient(self.appmod.app,base_url='https://image.example.com')
            self.assertEqual(anonymous.post('/api/jobs/'+jid+'/source-asset').status_code,401);anonymous.close()
        finally:
            if jid:self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False},headers=self.headers)


    def test_32_retry_upgrades_legacy_masks_without_regenerating_cached_tiles(self):
        from stitch_engine import REGISTRATION_VERSION
        source=self.parallel_upscale_asset()
        jid=self.post('/api/jobs',{'prompt':'Legacy affine mask migration','source_asset_id':source['id'],'stitch':4,'upscale_policy':{'include_source_context':True}}).json()['ids'][0]
        job=self.wait_job(jid,timeout=75);self.assertEqual(job['status'],'succeeded',job['error'])
        folder=self.stitch_folder(jid);plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'))
        checkpoints={p:p.stat().st_mtime_ns for p in (folder/'redraw').glob('*.png')}
        for tile in plan['tiles']:
            path=folder/'diagnostics'/f"alignment-{tile['index']}.json";data=json.loads(path.read_text(encoding='utf-8'));data['registration_version']=2;path.write_text(json.dumps(data))
            Image.new('L',tuple(tile['size']),0).save(folder/'masks'/f"valid-{tile['index']}.png")
        Image.new('RGB',tuple(plan['output_size']),'magenta').save(folder/'candidate.png')
        self.appmod.write("UPDATE jobs SET status='failed',outputs='[]',error='Legacy mask fixture' WHERE id=?",(jid,))
        self.assertEqual(self.post('/api/jobs/'+jid+'/retry').status_code,200)
        resumed=self.wait_job(jid,timeout=75);self.assertEqual(resumed['status'],'succeeded',resumed['error'])
        self.assertTrue(all(p.stat().st_mtime_ns==stamp for p,stamp in checkpoints.items()))
        events=self.cli_events({jid})
        self.assertEqual(sum(e['event']=='start' and e['kind']=='redraw' for e in events),len(plan['tiles']))
        self.assertEqual(sum(e['event']=='start' and e['kind']=='inspection' for e in events),2)
        inspection=max((folder/'calls').glob('inspection-*/request.json'),key=lambda p:p.stat().st_mtime_ns)
        review_request=json.loads(inspection.read_text(encoding='utf-8'))['worker_instruction']
        self.assertIn('Legacy affine mask migration',review_request)
        self.assertIn('历史背景不自动产生新的编辑目标',review_request)
        self.assertIn('归一化坐标',review_request)
        quality=json.loads((folder/'diagnostics/quality.json').read_text(encoding='utf-8'))
        self.assertTrue(all(a['registration_version']==REGISTRATION_VERSION for a in quality['alignments']))
        self.assertEqual(quality['uncovered_pixels'],0)
        with Image.open(folder/'candidate.png') as image:self.assertNotEqual(image.getpixel((image.width//2,image.height//2)),(255,0,255))


    def test_33_rectangular_tile_repair_keeps_other_pixels_and_the_accepted_affine(self):
        import numpy as np
        source=self.parallel_upscale_asset()
        jid=self.post('/api/jobs',{'prompt':'Bounded tile content repair fixture','source_asset_id':source['id'],'stitch':4}).json()['ids'][0]
        job=self.wait_job(jid,timeout=75);self.assertEqual(job['status'],'succeeded',job['error'])
        folder=self.stitch_folder(jid);before=np.array(Image.open(folder/'redraw/0.png'))
        matrix=json.loads((folder/'diagnostics/alignment-0.json').read_text(encoding='utf-8'))['target_matrix']
        retained={p.name:p.read_bytes() for p in (folder/'redraw').glob('*.png') if p.name!='0.png'}
        region={'x':0,'y':20,'width':48,'height':48}
        (folder/'diagnostics/local-repairs.json').write_text(json.dumps([{'tile':0,'region':region,'prompt':'Replace the selected mark with blue'}]))
        self.appmod.write("UPDATE jobs SET status='failed',outputs='[]',error='Local content repair fixture' WHERE id=?",(jid,))
        self.assertEqual(self.post('/api/jobs/'+jid+'/retry').status_code,200)
        resumed=self.wait_job(jid,timeout=75);self.assertEqual(resumed['status'],'succeeded',resumed['error'])
        after=np.array(Image.open(folder/'redraw/0.png'));outside=np.ones(before.shape[:2],bool);outside[20:68,0:48]=False
        np.testing.assert_array_equal(before[outside],after[outside]);self.assertFalse(np.array_equal(before[~outside],after[~outside]))
        self.assertTrue(all((folder/'redraw'/name).read_bytes()==data for name,data in retained.items()))
        self.assertEqual(json.loads((folder/'diagnostics/alignment-0.json').read_text(encoding='utf-8'))['target_matrix'],matrix)
        events=self.cli_events({jid});self.assertEqual(sum(e['event']=='start' and e['kind']=='redraw' for e in events),4)
        self.assertEqual(sum(e['event']=='start' and e['kind']=='image' for e in events),1)
        self.assertTrue(json.loads((folder/'diagnostics/local-repairs.json').read_text(encoding='utf-8'))[0]['completed'])


    def test_35_polished_prompt_is_saved_without_backfilling_old_jobs(self):
        jid=self.post('/api/jobs',{'prompt':'A garden with literal {braces}','polish':True}).json()['ids'][0]
        job=self.wait_job(jid);self.assertEqual(job['status'],'succeeded',job['error'])
        detail=self.client.get('/api/jobs/'+jid).json()
        self.assertEqual(detail['polished_prompt'],'Polished test brief: A garden with literal {braces}')
        self.assertEqual(detail['polish_source'],'dedicated_cli')
        self.assertTrue(detail['has_polished_prompt'])
        self.assertEqual(detail['attempts'][-1]['polished_prompt'],detail['polished_prompt'])
        old_id=self.post('/api/jobs',{'prompt':'Ordinary job without polishing'}).json()['ids'][0]
        self.wait_job(old_id)
        self.assertIsNone(self.client.get('/api/jobs/'+old_id).json()['polished_prompt'])
        self.appmod.record_polished_prompt(jid,{'item':{'type':'tool_call','tool':'image_gen.imagegen','arguments':{'prompt':'Exact tool prompt'}}})
        self.appmod.record_polished_prompt(jid,{'item':{'type':'agent_message','text':'<STUDIO_POLISHED_PROMPT>Later summary</STUDIO_POLISHED_PROMPT>'}})
        self.assertEqual(self.client.get('/api/jobs/'+jid).json()['polished_prompt'],'Exact tool prompt')

    def test_34_untemplated_bucket_merges_history_without_resurrecting_deleted_groups(self):
        self.client.patch('/api/settings',json={'paused':True},headers=self.headers);ids=[]
        try:
            one=self.post('/api/jobs',{'prompt':'Untagged first request'}).json();ids+=one['ids']
            two=self.post('/api/jobs',{'prompt':'Untagged second request'}).json();ids+=two['ids']
            self.assertEqual(one['collection_id'],two['collection_id']);self.assertEqual(one['collection_id'],'untemplated')
            matches=self.client.get('/api/collections',params={'search':'Untagged first request'}).json()['items']
            self.assertEqual([g['id'] for g in matches],['untemplated'])
            self.assertEqual(self.client.delete('/api/collections/untemplated',headers=self.headers).status_code,200)
            three=self.post('/api/jobs',{'prompt':'Untagged request after deleting bucket'}).json();ids+=three['ids']
            archived=self.client.get('/api/jobs/'+one['ids'][0]).json()['collection_id']
            self.assertTrue(archived.startswith('archived-untemplated-'))
            self.appmod.initialize()
            self.assertEqual(self.client.get('/api/jobs/'+one['ids'][0]).json()['collection_id'],archived)
            self.assertEqual(self.client.get('/api/jobs/'+three['ids'][0]).json()['collection_id'],'untemplated')
            self.assertEqual(self.post('/api/collections/'+archived+'/restore').status_code,200)
            self.assertEqual(self.client.get('/api/jobs/'+one['ids'][0]).json()['collection_id'],'untemplated')
            self.assertEqual(self.client.get('/api/jobs/'+two['ids'][0]).json()['collection_id'],'untemplated')
        finally:
            for jid in ids:self.post('/api/jobs/'+jid+'/cancel')
            self.client.patch('/api/settings',json={'paused':False},headers=self.headers)


    def test_35_quick_settings_persist_and_job_backend_is_frozen(self):
        before=self.client.get('/api/settings').json()
        paused=self.client.get('/api/state').json()['paused']
        pins=[{'key':'image_model','value':'gpt-image-2.6-sunburst','label':'太阳'},
              {'key':'image_model','value':'gpt-image-2.6-flare','label':'焰'},
              {'key':'ratio','value':'3:2','label':''}]
        job_id=None
        try:
            response=self.client.patch('/api/settings',json={'paused':True,'quick_settings':pins},headers=self.headers)
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(self.client.get('/api/settings').json()['quick_settings'],pins)
            for invalid in ([{'key':'count','value':True}], [{'key':'image_model','value':'unknown'}], pins*9):
                self.assertEqual(self.client.patch('/api/settings',json={'quick_settings':invalid},headers=self.headers).status_code,422)
            backend={**before['image_backend'],'image_model':'gpt-image-2.6-flare'}
            created=self.post('/api/jobs',{'prompt':'Snapshot quick model','image_backend':backend})
            self.assertEqual(created.status_code,200,created.text)
            job_id=created.json()['ids'][0]
            self.assertEqual(
                self.client.get('/api/jobs/'+job_id).json()['options']['generation']['image_backend'],
                {**backend, 'subscription_id': backend.get('subscription_id') or 'default'},
            )
            self.assertEqual(self.client.get('/api/settings').json()['image_backend'],before['image_backend'])
        finally:
            if job_id:self.post('/api/jobs/'+job_id+'/cancel')
            self.client.patch('/api/settings',json={'paused':paused,'quick_settings':before.get('quick_settings',[])},headers=self.headers)

    def test_36_cli_transport_requires_dual_subscription_and_drops_fallback(self):
        before = self.client.get('/api/settings').json()
        provider_id = None
        try:
            # Legacy fallback field in PATCH /api/settings is safely ignored and stripped
            legacy = self.client.patch('/api/settings', json={'image_backend': {'source': 'subscription', 'transport': 'images', 'fallback': True}}, headers=self.headers)
            self.assertEqual(legacy.status_code, 200, legacy.text)
            self.assertNotIn('fallback', self.client.get('/api/settings').json()['image_backend'])
            # Quick settings no longer accept obsolete 'fallback' key
            self.assertEqual(self.client.patch('/api/settings', json={'quick_settings': [{'key': 'fallback', 'value': False}]}, headers=self.headers).status_code, 422)
            # Dual subscription allows explicit CLI opt-in
            dual_cli = self.client.patch('/api/settings', json={'image_backend': {'source': 'subscription', 'transport': 'cli'}}, headers=self.headers)
            self.assertEqual(dual_cli.status_code, 200, dual_cli.text)
            self.assertEqual(self.client.get('/api/settings').json()['image_backend']['transport'], 'cli')
            # Third-party image source cannot use CLI transport
            self.assertEqual(self.client.patch('/api/settings', json={'image_backend': {'source': 'api', 'transport': 'cli'}}, headers=self.headers).status_code, 400)
            # Enabling a third-party text provider automatically resets CLI transport to images and blocks re-enabling CLI
            created = self.client.post('/api/settings/providers/text', json={
                'name': 'ExtText',
                'base_url': 'https://api.example.com/v1',
                'api_key': 'sk-test-1234',
                'model': 'gpt-4o-mini',
                'models': ['gpt-4o-mini'],
                'enabled': True,
            }, headers=self.headers)
            self.assertEqual(created.status_code, 200, created.text)
            provider_id = created.json()['id']
            selected = self.client.post(f'/api/settings/providers/text/{provider_id}/select', json={}, headers=self.headers)
            self.assertEqual(selected.status_code, 200, selected.text)
            self.assertEqual(self.client.get('/api/settings').json()['image_backend']['transport'], 'images')
            blocked = self.client.patch('/api/settings', json={'image_backend': {'source': 'subscription', 'transport': 'cli'}}, headers=self.headers)
            self.assertEqual(blocked.status_code, 400, blocked.text)
        finally:
            if provider_id:
                self.client.delete(f'/api/settings/providers/text/{provider_id}', headers=self.headers)
            self.client.patch('/api/settings', json={'image_backend': before['image_backend']}, headers=self.headers)

if __name__=="__main__":
    unittest.main()
