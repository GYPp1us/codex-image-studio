"""Private, subscription-backed image workbench. No API-key fallback."""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import signal
import sqlite3
import threading
import time
import uuid
import sys
import tempfile
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from call_errors import authentication_status_error
from typing import Literal
from urllib.parse import parse_qs, quote, urlsplit

import httpx

from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from stitch_workflow import DEFAULT_STITCH_PROMPT, normalize_redraw_prompt
from cli_scheduler import CallPool
import image_runtime as imaging
from storage_manager import Storage, StorageFull, tree_bytes
from prompt_capture import extract as extract_polished_prompt,REPORT_INSTRUCTION
from interaction_api import Appearance, GenerationDefaults, QuickDefaults, UpscaleDefaults, preferences, validate_regions, quick_model, enqueue_after_upscale
from quick_settings import QuickSetting
import account_profile
import codex_accounts
import upscale_prompts
import generation_runtime
import image_provider
import outbound_proxy
from outbound_proxy import OutboundProxyPatch
import provider_profiles
import text_provider
import workspace_shell
import library_tree
import pipeline_workflow

ROOT = Path(__file__).resolve().parent
DATA = Path(os.getenv("STUDIO_DATA", str(ROOT / "data"))).resolve()
MEDIA_ACCEL_PREFIX = os.getenv("STUDIO_MEDIA_ACCEL_PREFIX", "").strip().rstrip("/")
THUMB_SEMAPHORE = threading.Semaphore(2)
CODEX_HOME = DATA / "codex"
CODEX_BIN = os.getenv("CODEX_BIN", "codex")
MODEL = "gpt-6.1-sol"
EFFORT = "xhigh"
IMAGE_REQUIREMENTS = "Image-generation request: GPT-Image-2.5 Sunburst (gpt-image-2.5-sunburst), requested reasoning effort max. Include this exact model and effort request in the prompt passed to the image-generation tool. If the tool exposes explicit model and reasoning parameters, use them; otherwise preserve this as a prompt-level request. Never claim the backend model or effort was verified unless actual tool metadata confirms it."
DEFAULT_CALL_PROMPT = """You are an image generation worker, not a coding task. Generate exactly ONE image using the built-in image_gen/imagegen tool.
Use the image prompt below verbatim as the creative brief. Do not rewrite it or add stylistic details.
Requested aspect ratio: {ratio}. Transparent background: {transparent}.
Reference images: {references}. Use only the explicitly attached references in this new session.
Image Studio automatically collects the image saved by the built-in tool under CODEX_HOME/generated_images for this session. Leave the output in its default location. DO NOT copy or move it. DO NOT run shell commands. After the tool finishes, report the generated image path. This is a preview request; no project asset needs copying.
Do not read auth files or credentials. Do not use an API key, paid API fallback, external image websites, SVG, canvas, Python drawing, or another model to simulate a successful generation.
If the built-in image-generation tool is unavailable or fails, report the error and stop. Never claim success without an actual generated image file.
Do not spawn subagents or ask questions.
BEGIN EXACT IMAGE PROMPT
{prompt}
END EXACT IMAGE PROMPT
"""
DEFAULT_CALL_PROMPT = IMAGE_REQUIREMENTS + "\n" + DEFAULT_CALL_PROMPT
DEFAULT_POLISH_PROMPT = DEFAULT_CALL_PROMPT.replace(
    "Use the image prompt below verbatim as the creative brief. Do not rewrite it or add stylistic details.",
    "Act as an art director. Treat the user's text as a creative brief, then design a complete image-generation prompt before invoking the tool. "
    "Make deliberate choices about composition, framing, subject hierarchy, perspective, lighting, palette, materials, visual style and suitable style tags. "
    "Fill missing details coherently without replacing the user's subject, requested text, identities, constraints or exclusions. "
    "Inspect and respect attached reference images. Avoid contradictory or gratuitous style tags. "
    "Use your enhanced prompt with the built-in image tool; do not pass the original text through unchanged. "
    "Briefly report the enhanced creative brief in your response so it remains available in the task log."
).replace("BEGIN EXACT IMAGE PROMPT", "BEGIN USER CREATIVE BRIEF").replace("END EXACT IMAGE PROMPT", "END USER CREATIVE BRIEF")
UNTEMPLATED_COLLECTION = 'untemplated'
Image.MAX_IMAGE_PIXELS = None
STORAGE = Storage(DATA,lambda:setting('storage_limit_bytes',0))
SESSION_AGE = 7 * 86400
PROCESSES: dict[str, asyncio.subprocess.Process] = {}
STOPPING: dict[int, asyncio.Task] = {}
JOB_TASKS: dict[str, asyncio.Task] = {}
CALL_POOL: CallPool | None = None
LOGIN: dict = {"running": False, "output": "", "url": "", "code": "", "mode": "browser", "account_id": ""}
BACKGROUND: set[asyncio.Task] = set()
WAKE = asyncio.Event()
LOGIN_LOCK = asyncio.Lock()
LOGIN_FAILURES: dict[str, list[float]] = {}


def now():
    return time.time()


def uid():
    return uuid.uuid4().hex


def archive_deleted_untemplated(conn):
    row=conn.execute('SELECT deleted FROM collections WHERE id=?',(UNTEMPLATED_COLLECTION,)).fetchone()
    if row and row['deleted']:
        archived='archived-untemplated-'+uid()
        conn.execute("""INSERT INTO folders(id,name,created,deleted)
            SELECT ?,name,created,1 FROM folders WHERE id=?""", (archived,UNTEMPLATED_COLLECTION))
        conn.execute("UPDATE folders SET parent_id=? WHERE parent_id=?", (archived,UNTEMPLATED_COLLECTION))
        conn.execute("UPDATE assets SET folder_id=? WHERE folder_id=?", (archived,UNTEMPLATED_COLLECTION))
        conn.execute("UPDATE folders SET deleted=0,name='待整理' WHERE id=?", (UNTEMPLATED_COLLECTION,))
        conn.execute('UPDATE collections SET id=? WHERE id=?',(archived,UNTEMPLATED_COLLECTION))
        conn.execute('UPDATE jobs SET collection_id=? WHERE collection_id=?',(archived,UNTEMPLATED_COLLECTION))


def prompt_hash(text):
    return hashlib.sha256(text.strip().encode("utf-8")).hexdigest()


@contextmanager
def db():
    conn = sqlite3.connect(DATA / "studio.sqlite3", timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def query(sql, args=(), one=False):
    with db() as c:
        rows = c.execute(sql, args).fetchall()
    return (dict(rows[0]) if rows else None) if one else [dict(r) for r in rows]


def write(sql, args=()):
    with db() as c:
        return c.execute(sql, args).rowcount


def setting(key, default=None):
    row = query("SELECT value FROM settings WHERE key=?", (key,), True)
    return json.loads(row["value"]) if row else default


def set_setting(key, value):
    write("INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, json.dumps(value)))


def initialize():
    for name in ("assets", "thumbs", "jobs", "codex", "previews", "tmp"):
        (DATA / name).mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(DATA, 0o700)
    with db() as c:
        c.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY CHECK(id=1),username TEXT UNIQUE,password TEXT,created REAL);
        CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,csrf TEXT,created REAL,expires REAL);
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,sha TEXT UNIQUE,path TEXT,kind TEXT,name TEXT,tags TEXT DEFAULT '',favorite INTEGER DEFAULT 0,width INTEGER,height INTEGER,bytes INTEGER,created REAL,job_id TEXT);
        CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY,text TEXT UNIQUE,title TEXT,favorite INTEGER DEFAULT 0,created REAL,updated REAL);
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,batch_id TEXT,prompt TEXT,refs TEXT,options TEXT,status TEXT,attempt INTEGER DEFAULT 0,max_attempts INTEGER,created REAL,started REAL,finished REAL,error TEXT DEFAULT '',outputs TEXT DEFAULT '[]',thread_id TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs(status,created);
        CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT,number INTEGER,status TEXT,started REAL,finished REAL,error TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS collections(id TEXT PRIMARY KEY,name TEXT,prompt TEXT,created REAL,updated REAL);
        CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY,text TEXT,title TEXT,favorite INTEGER DEFAULT 0,created REAL,updated REAL,refs TEXT NOT NULL DEFAULT '[]',options TEXT NOT NULL DEFAULT '{}');
        """)
        generation_runtime.initialize(c)
        provider_profiles.initialize(c)
        codex_accounts.initialize(c, DATA)
        prompt_columns = {r[1] for r in c.execute("PRAGMA table_info(prompts)")}
        new_prompt_refs = "refs" not in prompt_columns
        if new_prompt_refs:
            c.execute("ALTER TABLE prompts ADD COLUMN refs TEXT NOT NULL DEFAULT '[]'")
        if "options" not in prompt_columns:
            c.execute("ALTER TABLE prompts ADD COLUMN options TEXT NOT NULL DEFAULT '{}'")
        if "collection_id" not in {r[1] for r in c.execute("PRAGMA table_info(jobs)")}:
            c.execute("ALTER TABLE jobs ADD COLUMN collection_id TEXT NOT NULL DEFAULT ''")
        if "template_id" not in {r[1] for r in c.execute("PRAGMA table_info(jobs)")}:
            c.execute("ALTER TABLE jobs ADD COLUMN template_id TEXT NOT NULL DEFAULT ''")
        for name, definition in (("stage", "TEXT NOT NULL DEFAULT ''"), ("stage_source", "TEXT NOT NULL DEFAULT ''"), ("stage_updated", "REAL NOT NULL DEFAULT 0")):
            if name not in {r[1] for r in c.execute("PRAGMA table_info(jobs)")}:
                c.execute(f"ALTER TABLE jobs ADD COLUMN {name} {definition}")
        if "progress_detail" not in {r[1] for r in c.execute("PRAGMA table_info(jobs)")}:
            c.execute("ALTER TABLE jobs ADD COLUMN progress_detail TEXT NOT NULL DEFAULT '{}'")
        if "history_deleted" not in {r[1] for r in c.execute("PRAGMA table_info(jobs)")}:
            c.execute("ALTER TABLE jobs ADD COLUMN history_deleted INTEGER NOT NULL DEFAULT 0")
        for table in ('jobs','attempts'):
            columns={r[1] for r in c.execute(f'PRAGMA table_info({table})')}
            for name,definition in (('polished_prompt',"TEXT NOT NULL DEFAULT ''"),('polish_source',"TEXT NOT NULL DEFAULT ''")):
                if name not in columns:c.execute(f'ALTER TABLE {table} ADD COLUMN {name} {definition}')
        c.execute("CREATE INDEX IF NOT EXISTS jobs_collection ON jobs(collection_id,created)")
        for table in ("assets", "collections"):
            if "deleted" not in {r[1] for r in c.execute(f"PRAGMA table_info({table})")}:
                c.execute(f"ALTER TABLE {table} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0")
        if new_prompt_refs:
            for saved in c.execute("SELECT id,text FROM prompts").fetchall():
                latest = c.execute("SELECT refs,options FROM jobs WHERE prompt=? ORDER BY created DESC LIMIT 1", (saved["text"],)).fetchone()
                if latest:
                    c.execute("UPDATE prompts SET refs=?,options=? WHERE id=?", (latest["refs"], latest["options"], saved["id"]))
        if not c.execute("SELECT 1 FROM settings WHERE key='templates_migrated'").fetchone():
            c.execute("INSERT OR IGNORE INTO templates(id,text,title,favorite,created,updated,refs,options) SELECT id,text,title,favorite,created,updated,refs,options FROM prompts")
            c.execute("INSERT INTO settings VALUES ('templates_migrated','true')")
        library_tree.initialize(c)
        pipeline_workflow.initialize(c)
        # The legacy task lists remain available for older clients.
        for job in c.execute("SELECT j.id,j.batch_id,j.prompt,j.template_id,j.collection_id,j.created,COALESCE(g.deleted,0) AS collection_deleted FROM jobs j LEFT JOIN collections g ON g.id=j.collection_id").fetchall():
            if job['collection_id']=='system-probe' or (not job['template_id'] and job['collection_deleted']):continue
            cid = 'tpl-' + job['template_id'] if job['template_id'] else UNTEMPLATED_COLLECTION
            if job['collection_id'] != cid:
                if not job['template_id']:archive_deleted_untemplated(c)
                c.execute("UPDATE jobs SET collection_id=? WHERE id=?", (cid, job["id"]))
                template = c.execute("SELECT title FROM templates WHERE id=?", (job['template_id'],)).fetchone() if job['template_id'] else None
                name = template['title'] if template else '无模板' if not job['template_id'] else job['prompt'][:48]
                c.execute("INSERT INTO collections(id,name,prompt,created,updated) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=MAX(collections.updated,excluded.updated),created=MIN(collections.created,excluded.created)", (cid, name, job['prompt'], job['created'], job['created']))
        c.execute("DELETE FROM collections WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.collection_id=collections.id)")
        c.execute("DELETE FROM sessions WHERE expires<?", (now(),))
        saved_redraw=c.execute("SELECT value FROM settings WHERE key='stitch_prompt'").fetchone()
        if saved_redraw:
            previous=json.loads(saved_redraw[0]);normalized=normalize_redraw_prompt(previous)
            if normalized!=previous:c.execute("UPDATE settings SET value=? WHERE key='stitch_prompt'",(json.dumps(normalized),))
        c.execute("UPDATE jobs SET status='failed',error='服务重启中断了这次生成，请重试。',finished=? WHERE status IN ('running','retrying')", (now(),))
        c.execute("UPDATE attempts SET status='interrupted',finished=? WHERE status='running'", (now(),))
    config = CODEX_HOME / "config.toml"
    if not config.exists():
        config.write_text('model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\ncli_auth_credentials_store = "file"\n[features]\nimage_generation = true\n', encoding="utf-8")
        os.chmod(config, 0o600)
    # Sync outbound proxy runtime config from DB (falls back to STUDIO_OUTBOUND_PROXY env).
    saved_proxy = setting("outbound_proxy", None)
    try:
        outbound_proxy.configure(saved_proxy)
    except ValueError:
        outbound_proxy.configure(None)


def password_hash(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1)
    return salt.hex() + ":" + digest.hex()


def password_matches(password, encoded):
    try:
        salt, digest = encoded.split(":")
        check = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)
        return hmac.compare_digest(check.hex(), digest)
    except (ValueError, TypeError):
        return False


def require_user(request: Request):
    token = request.cookies.get("studio_session", "")
    session = query("SELECT * FROM sessions WHERE token=? AND expires>?", (hashlib.sha256(token.encode()).hexdigest(), now()), True)
    if not session:
        raise HTTPException(401, "请先登录工作台")
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        if not hmac.compare_digest(request.headers.get("x-csrf-token", ""), session["csrf"]):
            raise HTTPException(403, "登录状态已更新，请刷新页面后再试")
    return session


def login_response(request):
    token, csrf = secrets.token_urlsafe(40), secrets.token_urlsafe(24)
    write("INSERT INTO sessions VALUES (?,?,?,?)", (hashlib.sha256(token.encode()).hexdigest(), csrf, now(), now() + SESSION_AGE))
    response = JSONResponse({"ok": True, "csrf": csrf})
    response.set_cookie("studio_session", token, httponly=True, secure=request.url.scheme == "https", samesite="strict", max_age=SESSION_AGE, path="/")
    return response


def codex_env(codex_home=None):
    target_home = Path(codex_home) if codex_home is not None else CODEX_HOME
    if codex_home is None:
        try:
            target_home = codex_accounts.home_for(sys.modules[__name__])
        except Exception:
            target_home = CODEX_HOME
    env = {k: v for k, v in os.environ.items() if k not in {"OPENAI_API_KEY", "STUDIO_SETUP_TOKEN", "STUDIO_SETUP_TOKEN_FILE", "CODEX_ACCESS_TOKEN"}}
    env.update(CODEX_HOME=str(target_home), HOME=str(DATA), NO_COLOR="1", TERM="dumb", STUDIO_STITCH_PYTHON=sys.executable, STUDIO_STITCH_ENGINE=str(ROOT/"stitch_engine.py"), OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1")
    return outbound_proxy.apply_codex_env(env)


async def command(*args, timeout=15, max_chars=16000, codex_home=None):
    try:
        p = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=codex_env(codex_home), start_new_session=os.name != "nt")
    except FileNotFoundError:
        return 127, "Codex CLI 尚未安装"
    try:
        out, _ = await asyncio.wait_for(p.communicate(), timeout)
        return p.returncode, out.decode(errors="replace")[:max_chars]
    except asyncio.TimeoutError:
        await stop_process(p)
        return 124, "命令超时，请稍后重试"


async def _stop_process(p):
    if p.returncode is not None:
        return
    try:
        if os.name != "nt":
            os.killpg(p.pid, signal.SIGTERM)
        else:
            p.terminate()
        await asyncio.wait_for(p.wait(), 5)
    except (ProcessLookupError, asyncio.TimeoutError):
        with contextlib.suppress(ProcessLookupError):
            if os.name != "nt":
                os.killpg(p.pid, signal.SIGKILL)
            else:
                p.kill()
        await p.wait()


async def stop_process(p):
    # Cancellation, shutdown and worker cleanup can target the same process together.
    # Send one termination sequence and retain its task until the process has exited.
    task=STOPPING.get(p.pid)
    if task is None:
        task=asyncio.create_task(_stop_process(p));STOPPING[p.pid]=task
        def finished(done):
            if STOPPING.get(p.pid) is done:STOPPING.pop(p.pid,None)
        task.add_done_callback(finished)
    await asyncio.shield(task)


async def retire_process(key):
    process=PROCESSES.get(key)
    if process is None:return
    cleanup=asyncio.create_task(stop_process(process));interrupted=False
    try:
        while not cleanup.done():
            try:await asyncio.shield(cleanup)
            except asyncio.CancelledError:interrupted=True
        await cleanup
    finally:
        if PROCESSES.get(key) is process:PROCESSES.pop(key,None)
    if interrupted:raise asyncio.CancelledError()


def job_processes(jid):
    return [p for key,p in list(PROCESSES.items()) if key==jid or key.startswith(jid+':')]


@asynccontextmanager
async def cli_slot(jid, label):
    if CALL_POOL is None:raise RuntimeError('CLI 调度器尚未启动')
    async with CALL_POOL.slot(jid,label) as token:
        key=f'{jid}:cli:{token}'
        try:
            if job_cancelled(jid):raise asyncio.CancelledError()
            yield key
        finally:
            await retire_process(key)


def spawn(coro):
    task = asyncio.create_task(coro)
    BACKGROUND.add(task)
    task.add_done_callback(BACKGROUND.discard)
    return task


@asynccontextmanager
async def lifespan(app):
    global CALL_POOL
    initialize()
    workspace_shell.build(ROOT / "static")
    CALL_POOL=CallPool(lambda:setting('concurrency',2),lambda:setting('paused',False))
    JOB_TASKS.clear()
    task = spawn(scheduler())
    yield
    task.cancel()
    CALL_POOL.close()
    for bg in list(BACKGROUND):
        bg.cancel()
    await asyncio.gather(*(stop_process(p) for p in list(PROCESSES.values())), return_exceptions=True)
    await asyncio.gather(*list(BACKGROUND), return_exceptions=True)
    JOB_TASKS.clear();CALL_POOL=None


app = FastAPI(title="Image Studio", version="2.0.0-rc3", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.exception_handler(RequestValidationError)
async def readable_validation_error(request, error):
    # Validation inputs can contain credentials. Preserve the framework's field/message array.
    messages = {'missing':'缺少必填值', 'literal_error':'请选择受支持的选项', 'extra_forbidden':'含有未支持的设置',
                'int_parsing':'请输入整数','int_type':'请输入整数','bool_parsing':'请输入有效的开关值',
                'greater_than_equal':'数值低于允许范围','less_than_equal':'数值超过允许范围',
                'string_too_short':'文本太短','string_too_long':'文本过长','json_invalid':'JSON 格式无效'}
    detail=[]
    for item in error.errors()[:8]:
        kind=item['type']
        loc=[part for part in item.get('loc',()) if type(part) is int or isinstance(part,str) and part in VALIDATION_FIELDS]
        field='.'.join(str(part) for part in loc if part not in ('body','query','path'))
        message=messages.get(kind,'请检查字段格式与允许范围')
        detail.append({'loc':loc,'type':kind,'msg':f'{field}：{message}' if field else message})
    return JSONResponse({'detail':detail},status_code=422,headers={'Cache-Control':'no-store'})


@app.middleware("http")
async def security(request, call_next):
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        if origin and origin.rstrip("/") != str(request.base_url).rstrip("/"):
            return JSONResponse({"detail": "跨站请求已拒绝"}, status_code=403)
    response = await call_next(request)
    response.headers.update({"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"})
    if request.url.path == "/" and response.status_code == 200:
        shell = workspace_shell.build(ROOT / "static")
        policy = response.headers["Content-Security-Policy"]
        response.headers["Content-Security-Policy"] = policy.replace("script-src 'self'", f"script-src 'self' 'sha256-{shell.inline_csp}'")
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.url.path.startswith("/media/"):
        if response.status_code == 200 and not request.query_params.get("download") and request.url.path != "/media/link-probe":
            response.headers.setdefault("Cache-Control", "private, max-age=31536000, immutable")
        else:
            response.headers["Cache-Control"] = "no-store"
    elif request.url.path.startswith('/static/') and request.url.path.endswith(('.js','.css')):
        response.headers['Cache-Control']='no-cache'
    return response


class Credentials(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=10, max_length=256)
    setup_token: str = ""


@app.api_route("/api/health", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "app": "Image Studio", "version": app.version}


@app.get("/api/auth/state")
def auth_state(request: Request):
    user = query("SELECT username,created FROM users WHERE id=1", one=True)
    try:
        session = require_user(request)
    except HTTPException:
        session = None
    scope=hashlib.sha256(str(user['created']).encode()).hexdigest()[:24] if user and session else ''
    return {"initialized": bool(user), "authenticated": bool(session), "username": user["username"] if user and session else "", "csrf": session["csrf"] if session else "", "cache_scope":scope}


def rate_limit(request):
    ip = request.client.host if request.client else "unknown"
    attempts = [t for t in LOGIN_FAILURES.get(ip, []) if t > now() - 900]
    LOGIN_FAILURES[ip] = attempts
    if len(attempts) >= 10:
        raise HTTPException(429, "尝试次数过多，请 15 分钟后重试")
    return attempts


@app.post("/api/auth/setup")
def setup(body: Credentials, request: Request):
    attempts = rate_limit(request)
    token_file = os.getenv("STUDIO_SETUP_TOKEN_FILE")
    expected = Path(token_file).read_text().strip() if token_file and Path(token_file).exists() else os.getenv("STUDIO_SETUP_TOKEN", "")
    if not expected or not hmac.compare_digest(body.setup_token, expected):
        attempts.append(now())
        raise HTTPException(403, "初始化密钥不正确")
    try:
        write("INSERT INTO users VALUES (1,?,?,?)", (body.username.strip(), password_hash(body.password), now()))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "工作台已初始化，请直接登录")
    return login_response(request)


@app.post("/api/auth/login")
def login(body: Credentials, request: Request):
    attempts = rate_limit(request)
    user = query("SELECT * FROM users WHERE id=1", one=True)
    encoded = user["password"] if user else password_hash("dummy-password-not-an-account")
    valid = password_matches(body.password, encoded)
    if not user or not hmac.compare_digest(body.username.strip(), user["username"]) or not valid:
        attempts.append(now())
        raise HTTPException(401, "用户名或密码不正确")
    return login_response(request)


@app.post("/api/auth/logout")
def logout(session=Depends(require_user)):
    write("DELETE FROM sessions WHERE token=?", (session["token"],))
    response = JSONResponse({"ok": True})
    response.delete_cookie("studio_session", path="/")
    response.headers["Clear-Site-Data"] = '"cache"'
    return response


@app.post("/api/auth/password")
def change_password(body: dict, request: Request, session=Depends(require_user)):
    user = query("SELECT * FROM users WHERE id=1", one=True)
    if not password_matches(str(body.get("current", "")), user["password"]):
        raise HTTPException(400, "当前密码不正确")
    password = str(body.get("password", ""))
    if not 10 <= len(password) <= 256:
        raise HTTPException(400, "新密码需要 10–256 个字符")
    write("UPDATE users SET password=? WHERE id=1", (password_hash(password),))
    write("DELETE FROM sessions")
    return login_response(request)


@app.get("/api/state")
def state(compact: bool = False, session=Depends(require_user)):
    scheduler = {
        "model": setting("model", MODEL), "effort": setting("effort", EFFORT),
        "concurrency": setting("concurrency", 2), "max_attempts": setting("max_attempts", 3),
        "paused": setting("paused", False),
    }
    if compact:
        return scheduler
    return scheduler | {
        "onboarded": setting("onboarded", False),
        "calls": CALL_POOL.snapshot() if CALL_POOL else {"active": 0, "waiting": 0},
        "counts": query("SELECT status,COUNT(*) AS count FROM jobs WHERE history_deleted=0 GROUP BY status"),
        "reference_count": query("SELECT COUNT(*) AS n FROM assets WHERE kind='reference'", one=True)["n"],
        "storage": STORAGE.usage(),
        "preferences": preferences(sys.modules[__name__]),
    }


@app.get("/api/workspace/bootstrap")
def bootstrap_workspace(request: Request):
    auth = auth_state(request)
    payload = {"version": workspace_shell.build(ROOT / "static").version, "auth": auth}
    if auth["authenticated"]:
        payload["state"] = state(compact=True)
        payload["settings"] = preferences(sys.modules[__name__]) | call_settings()
    return payload


@app.get("/api/account")
def account(session=Depends(require_user)):
    user = query("SELECT username,created FROM users WHERE id=1", one=True)
    return user | {"session_count": query("SELECT COUNT(*) AS n FROM sessions WHERE expires>?", (now(),), True)["n"], "avatar_url": account_profile.avatar_url(sys.modules[__name__])}


class AccountInput(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    current_password: str = Field(min_length=1, max_length=256)


@app.patch("/api/account")
def update_account(body: AccountInput, request: Request, session=Depends(require_user)):
    user = query("SELECT * FROM users WHERE id=1", one=True)
    if not password_matches(body.current_password, user["password"]):
        raise HTTPException(400, "当前密码不正确")
    username = body.username.strip()
    if len(username) < 2:
        raise HTTPException(400, "用户名至少需要 2 个字符")
    write("UPDATE users SET username=? WHERE id=1", (username,))
    write("DELETE FROM sessions")
    return login_response(request)


@app.post("/api/account/revoke-sessions")
def revoke_sessions(session=Depends(require_user)):
    count = write("DELETE FROM sessions WHERE token!=?", (session["token"],))
    return {"ok": True, "revoked": count}


@app.get("/api/call-settings")
def call_settings(session=Depends(require_user)):
    return {"call_prompt": setting("call_prompt", DEFAULT_CALL_PROMPT), "default_call_prompt": DEFAULT_CALL_PROMPT, "polish_prompt": setting("polish_prompt", DEFAULT_POLISH_PROMPT), "default_polish_prompt": DEFAULT_POLISH_PROMPT, "stitch_prompt": setting("stitch_prompt", DEFAULT_STITCH_PROMPT), "default_stitch_prompt": DEFAULT_STITCH_PROMPT, "variables": ["{prompt}", "{ratio}", "{size}", "{transparent}", "{references}"]} | upscale_prompts.settings_payload(sys.modules[__name__]) | generation_runtime.settings_payload(sys.modules[__name__])


def model_catalog():
    return setting("model_catalog", [{"id": MODEL, "name": "GPT-6.1 Sol", "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "low"}])


def validate_model_choice(model, effort):
    item = next((m for m in model_catalog() if m["id"] == model), None)
    if not item:
        raise HTTPException(400, "模型不在当前 CLI 目录中，请刷新模型列表后选择")
    if effort not in item["efforts"]:
        raise HTTPException(400, "该模型不支持此思考强度，可选：" + ", ".join(item["efforts"]))


@app.get("/api/models")
async def models(refresh: bool = False, session=Depends(require_user)):
    cached = setting("model_catalog_time", 0)
    error = ""
    if refresh or now() - cached > 3600:
        code, output = await command(CODEX_BIN, "debug", "models", timeout=25, max_chars=4_000_000)
        try:
            if code != 0:
                raise ValueError("CLI 模型目录暂时不可用")
            raw, _ = json.JSONDecoder().raw_decode(output[output.index("{"):])
            result = []
            for m in raw.get("models", []):
                if m.get("visibility") != "list" or not re.fullmatch(r"gpt-[A-Za-z0-9._-]+", m.get("slug", "")):
                    continue
                efforts = [r["effort"] for r in m.get("supported_reasoning_levels", []) if r.get("effort") in ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")]
                if efforts:
                    result.append({"id": m["slug"], "name": m.get("display_name", m["slug"]), "efforts": efforts, "default_effort": m.get("default_reasoning_level", efforts[0])})
            if result:
                set_setting("model_catalog", result)
                set_setting("model_catalog_time", now())
            else:
                raise ValueError("CLI 没有返回可选模型")
        except (ValueError, KeyError, TypeError) as exc:
            error = str(exc)
    return {"items": model_catalog(), "model": setting("model", MODEL), "effort": setting("effort", EFFORT), "error": error, "note": "模型目录不是账号权限保证，实际访问以任务执行结果为准。"}


class Settings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    concurrency: int = Field(default=2, ge=1, le=4)
    max_attempts: int = Field(default=3, ge=1, le=5)
    paused: bool = False
    model: str | None = Field(default=None, max_length=100)
    effort: str | None = Field(default=None, max_length=20)
    call_prompt: str | None = Field(default=None, min_length=20, max_length=24000)
    polish_prompt: str | None = Field(default=None, min_length=20, max_length=24000)
    image_backend: generation_runtime.ImageSettings | None = None
    image_prompt: str | None = Field(default=None, min_length=20, max_length=24000)
    polish_text_prompt: str | None = Field(default=None, min_length=20, max_length=24000)
    stitch_prompt: str | None = Field(default=None, min_length=20, max_length=24000)
    storage_limit_bytes: int | None = Field(default=None,ge=0)
    defaults: GenerationDefaults | None = None
    quick: QuickDefaults | None = None
    upscale: UpscaleDefaults | None = None
    appearance: Appearance | None = None
    upscale_system_prompts: upscale_prompts.PromptPatch | None = None
    motion: bool | None = None
    motion_mode: Literal['system', 'reduce', 'full'] | None = None
    notify: bool | None = None
    quick_settings: list[QuickSetting] | None = Field(default=None,max_length=24)
    outbound_proxy: OutboundProxyPatch | None = None

    @field_validator('image_backend','defaults','quick','upscale','appearance','upscale_system_prompts','outbound_proxy',mode='before')
    @classmethod
    def known_fields(cls, value, info):
        models={'image_backend':generation_runtime.ImageSettings,'defaults':GenerationDefaults,'quick':QuickDefaults,
                'upscale':UpscaleDefaults,'appearance':Appearance,'upscale_system_prompts':upscale_prompts.PromptPatch,
                'outbound_proxy':OutboundProxyPatch}
        if isinstance(value,dict) and set(value)-set(models[info.field_name].model_fields):
            raise ValueError('含有未支持的设置')
        return value

    @field_validator('quick_settings')
    @classmethod
    def unique_quick_settings(cls,pins):
        if pins is not None and len({(pin.key,pin.value) for pin in pins})!=len(pins):
            raise ValueError('快速设置不能重复固定同一个值')
        return pins


VALIDATION_FIELDS = {'body','query','path','username','password','api_key','token','prompt','refs','regions','region',
                     'width','height','x','y','ratio','size','factor','name','revision','value','key','label','count',
                     'file','id','offset','limit','source_asset_id', *Settings.model_fields,*generation_runtime.ImageSettings.model_fields,
                     *GenerationDefaults.model_fields,*QuickDefaults.model_fields,*UpscaleDefaults.model_fields,*Appearance.model_fields,
                     *upscale_prompts.PromptPatch.model_fields,*outbound_proxy.OutboundProxyPatch.model_fields}


@app.patch("/api/settings")
def settings(body: Settings, session=Depends(require_user)):
    validate_model_choice(body.model or setting("model", MODEL), body.effort or setting("effort", EFFORT))
    if body.quick:
        quick_model(sys.modules[__name__], body.quick, body.model, body.effort)
    for template in (body.call_prompt, body.polish_prompt, body.stitch_prompt, body.image_prompt, body.polish_text_prompt):
        if template is not None and "{prompt}" not in template:
            raise HTTPException(400, "调用提示词必须包含 {prompt} 变量")
    changes = body.model_dump(exclude_unset=True)
    if 'motion' in changes and not changes.get('motion_mode'):
        changes['motion_mode'] = 'system' if changes['motion'] else 'reduce'
    changes.pop('motion', None)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        for key,value in changes.items():
            if value is None:
                continue
            if key == 'stitch_prompt':
                value = normalize_redraw_prompt(value)
            if isinstance(value,dict):
                row = conn.execute('SELECT value FROM settings WHERE key=?',(key,)).fetchone()
                value = (json.loads(row[0]) if row else {}) | value
            if key == 'upscale_system_prompts':
                try:
                    upscale_prompts.validate_templates(upscale_prompts.DEFAULTS | value)
                except ValueError as error:
                    raise HTTPException(400,str(error)) from None
            if key == 'image_backend' and value.get('source') == 'api' and value.get('profile_id'):
                if not conn.execute("SELECT 1 FROM provider_profiles WHERE kind='image' AND id=?",(value['profile_id'],)).fetchone():
                    raise HTTPException(409,'选择的图片档位已移除，请重新选择')
            if key == 'outbound_proxy':
                try:
                    resolved_proxy = outbound_proxy.parse_config(value, base=outbound_proxy.current())
                except ValueError as error:
                    raise HTTPException(400, str(error)) from None
                value = resolved_proxy.to_storage()
            conn.execute('INSERT OR REPLACE INTO settings VALUES (?,?)',(key,json.dumps(value)))
        if 'motion_mode' in changes:
            conn.execute("DELETE FROM settings WHERE key='motion'")
    if 'outbound_proxy' in changes:
        outbound_proxy.configure(setting('outbound_proxy', None))
    STORAGE.invalidate()
    WAKE.set()
    if CALL_POOL:CALL_POOL.notify()
    return {"ok": True}


@app.post("/api/settings/outbound-proxy/test")
async def test_outbound_proxy(body: outbound_proxy.OutboundProxyPatch | None = None, session=Depends(require_user)):
    """Test connectivity through either the submitted proxy draft or the saved config."""
    try:
        patch_data = body.model_dump(exclude_unset=True) if body is not None else {}
        # Allow testing a draft URL even before flipping the global enabled switch.
        candidate = outbound_proxy.parse_config({**patch_data, 'enabled': False}, base=outbound_proxy.current())
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    return await outbound_proxy.probe_proxy(candidate)


PORTABLE_SETTINGS = ('defaults','quick','upscale','appearance','motion_mode','notify','quick_settings','concurrency','max_attempts',
                     'model','effort','image_backend',
                     'image_prompt','polish_text_prompt','stitch_prompt','call_prompt','polish_prompt','upscale_system_prompts')


@app.get('/api/settings/preferences/export')
def export_preferences(session=Depends(require_user)):
    values = preferences(sys.modules[__name__]) | call_settings(session)
    values.update(concurrency=setting('concurrency',2),max_attempts=setting('max_attempts',3),
                  model=setting('model',MODEL),effort=setting('effort',EFFORT))
    values['image_backend']={key:value for key,value in values['image_backend'].items() if key not in ('source','profile_id','api_model','subscription_id')}
    portable = provider_profiles.redact_preferences(sys.modules[__name__],{key:values[key] for key in PORTABLE_SETTINGS})
    return {'format':'image-studio/preferences','version':1,'preferences':portable}


@app.post('/api/settings/preferences/import')
async def import_preferences(request: Request, session=Depends(require_user)):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data)>512*1024:
            raise HTTPException(413,'偏好文件超过 512 KiB')
    try:
        doc = json.loads(data)
        if not isinstance(doc,dict) or doc.get('format') != 'image-studio/preferences' or doc.get('version') != 1:
            raise ValueError()
        fields = doc['preferences']
        if not isinstance(fields,dict) or not fields or set(fields) - set(PORTABLE_SETTINGS):
            raise ValueError()
        if isinstance(fields.get('image_backend'),dict) and {'source','profile_id','api_model','subscription_id'} & set(fields['image_backend']):
            raise ValueError()
        body = Settings.model_validate(provider_profiles.redact_preferences(sys.modules[__name__], fields))
    except (KeyError,ValueError,TypeError,RecursionError,ValidationError):
        raise HTTPException(400,'偏好文件格式、版本或字段值无效') from None
    settings(body, session)
    return {'ok':True, 'fields':list(fields)}


@app.post("/api/setup/finish")
def finish_setup(session=Depends(require_user)):
    set_setting("onboarded", True)
    return {"ok": True}


@app.get("/api/setup/status")
async def setup_status(account_id: str | None = None, session=Depends(require_user)):
    account = codex_accounts.get_account(sys.modules[__name__], account_id) if account_id else codex_accounts.active_account(sys.modules[__name__])
    target_home = codex_accounts.home_for(sys.modules[__name__], account["id"], strict=bool(account_id)) if account else CODEX_HOME
    version_code, version = await command(CODEX_BIN, "--version", timeout=10, codex_home=target_home)
    code, output = await command(CODEX_BIN, "login", "status", timeout=10, codex_home=target_home) if version_code == 0 else (127, "尚未安装")
    authenticated = code == 0 and "api key" not in output.lower()
    return {
        "installed": version_code == 0,
        "version": version.strip(),
        "authenticated": authenticated,
        "auth_message": output.strip(),
        "account_id": account["id"] if account else codex_accounts.DEFAULT_ACCOUNT_ID,
        "account_name": account["name"] if account else codex_accounts.DEFAULT_ACCOUNT_NAME,
        "codex_accounts": codex_accounts.catalog(sys.modules[__name__]),
        "login": LOGIN,
        "probe": setting("probe", None),
        "model": setting("model", MODEL),
        "effort": setting("effort", EFFORT),
    }


async def collect_login(p):
    raw = ""
    try:
        async def consume():
            nonlocal raw
            while chunk := await p.stdout.read(1024):
                raw += chunk.decode(errors="replace")
                clean = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw)[-8000:]
                urls = re.findall(r"https://auth\.openai\.com/[^\s<>]+", clean)
                codes = re.findall(r"\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b", clean)
                LOGIN.update(output=clean, url=urls[0] if urls else "", code=codes[0] if codes else "")
            await p.wait()
        await asyncio.wait_for(consume(), 600)
    except asyncio.TimeoutError:
        LOGIN["output"] += "\n登录已超时，请重新开始。"
        await stop_process(p)
    finally:
        await stop_process(p)
        if PROCESSES.get("login") is p:
            LOGIN["running"] = False
            PROCESSES.pop("login", None)


class LoginInput(BaseModel):
    mode: Literal["browser", "device"] = "browser"
    account_id: str | None = Field(default=None, max_length=64)


@app.post("/api/setup/login")
async def start_login(body: LoginInput = LoginInput(), session=Depends(require_user)):
    account = codex_accounts.get_account(sys.modules[__name__], body.account_id) if body.account_id else codex_accounts.active_account(sys.modules[__name__])
    if body.account_id and not account:
        raise HTTPException(404, "指定的订阅账号不存在")
    target_id = account["id"] if account else codex_accounts.DEFAULT_ACCOUNT_ID
    target_home = codex_accounts.home_for(sys.modules[__name__], target_id, strict=bool(body.account_id))
    async with LOGIN_LOCK:
        if LOGIN["running"]:
            if LOGIN["mode"] == body.mode and LOGIN.get("account_id") == target_id:
                return LOGIN
            if previous := PROCESSES.get("login"):
                await stop_process(previous)
        try:
            args = [CODEX_BIN, "login"] + (["--device-auth"] if body.mode == "device" else [])
            env = codex_env(target_home) | {"BROWSER": "/bin/true"}
            p = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=env, start_new_session=os.name != "nt")
        except FileNotFoundError:
            raise HTTPException(400, "服务器尚未安装 Codex CLI")
        LOGIN.update(running=True, output="正在创建官方登录链接…" if body.mode == "browser" else "正在申请设备登录码…", url="", code="", mode=body.mode, account_id=target_id)
        PROCESSES["login"] = p
        spawn(collect_login(p))
        return LOGIN


class LoginCallback(BaseModel):
    url: str = Field(min_length=10, max_length=12000)


@app.post("/api/setup/callback")
async def login_callback(body: LoginCallback, session=Depends(require_user)):
    if not LOGIN["running"] or LOGIN["mode"] != "browser" or not LOGIN["url"]:
        raise HTTPException(409, "请先发起一次浏览器链接登录")
    parts = urlsplit(body.url.strip())
    try:
        valid = parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1") and parts.port == 1455 and parts.path == "/auth/callback" and not parts.username and not parts.password
    except ValueError:
        valid = False
    if not valid:
        raise HTTPException(400, "请粘贴官方授权后跳转到的完整 http://localhost:1455/auth/callback?... 地址")
    values = parse_qs(parts.query)
    expected_state = parse_qs(urlsplit(LOGIN["url"]).query).get("state", [""])[0]
    actual_state = values.get("state", [""])[0]
    if not expected_state or not hmac.compare_digest(actual_state, expected_state) or not values.get("code"):
        raise HTTPException(400, "回调与当前登录请求不匹配，或缺少授权码。请使用本次登录生成的链接。")
    # Only relay to the official CLI's fixed loopback callback. Never fetch a user-supplied host.
    try:
        async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=30) as client:
            response = await client.get("http://127.0.0.1:1455/auth/callback", params={k: v[0] for k, v in values.items()})
        if response.status_code >= 400:
            raise HTTPException(400, "Codex 未接受此次回调。授权码可能已过期，请重新获取登录链接。")
    except httpx.RequestError:
        raise HTTPException(409, "CLI 登录回调已关闭，请重新开始链接登录")
    return {"ok": True, "message": "回调已提交，请等待登录状态更新。"}


@app.post("/api/setup/login/cancel")
async def cancel_login(session=Depends(require_user)):
    if p := PROCESSES.get("login"):
        await stop_process(p)
    return {"ok": True}


def serialize_asset(a):
    if not a:
        return None
    large=max(a['width'],a['height'])>1600
    if 'job_options' in a:
        options=a.pop('job_options')
    else:
        origin=query('SELECT options FROM jobs WHERE id=?',(a.get('job_id'),),True) if a.get('job_id') else None
        options=origin['options'] if origin else None
    operation='quick-edit' if options and json.loads(options).get('quick_edit') else None
    return {k: v for k, v in a.items() if k not in ("path", "sha")} | {"url": f"/media/{a['id']}", "thumbnail": f"/media/{a['id']}?thumbnail=1",'preview':f"/media/{a['id']}?preview=1" if large else f"/media/{a['id']}", 'tile_template':f"/api/assets/{a['id']}/tiles/{{level}}/{{x}}/{{y}}" if large else None,'operation':operation}


def store_image_path(source,name,kind='reference',job_id=None):
    temporary=DATA/'tmp'/f'{uid()}.png'
    with STORAGE.lock:
        try:
            STORAGE.require(0,'保存图片')
            measured=imaging.normalize(source,temporary)
            sha=imaging.file_sha(temporary)
            existing=query('SELECT * FROM assets WHERE sha=?',(sha,),True)
            if existing:
                write("UPDATE assets SET deleted=0,kind=? WHERE id=?",('reference' if kind=='reference' else existing['kind'],existing['id']))
                return serialize_asset(query('SELECT * FROM assets WHERE id=?',(existing['id'],),True)),True
            STORAGE.require(0,'保存图片')
            aid=uid();path=DATA/'assets'/f'{aid}.png';temporary.replace(path)
            imaging.thumbnail(path,DATA/'thumbs'/f'{aid}.webp',480)
            imaging.thumbnail(path,DATA/'thumbs'/f'{aid}-preview.webp',1600)
            try:STORAGE.require(0,'保存图片预览')
            except StorageFull:
                path.unlink(missing_ok=True)
                for suffix in ('.webp','-preview.webp'):(DATA/'thumbs'/f'{aid}{suffix}').unlink(missing_ok=True)
                raise
            write('INSERT INTO assets(id,sha,path,kind,name,width,height,bytes,created,job_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
                  (aid,sha,str(path),kind,name[:160],measured['width'],measured['height'],path.stat().st_size,now(),job_id))
            return serialize_asset(query('SELECT * FROM assets WHERE id=?',(aid,),True)),False
        except (imaging.pyvips.Error,UnidentifiedImageError,OSError,ValueError) as exc:
            raise HTTPException(400,'无法读取完整图片，请使用有效的 PNG、JPEG、WebP 或 TIFF。') from exc
        finally:
            temporary.unlink(missing_ok=True);STORAGE.invalidate()


def store_image(content: bytes,name: str,kind='reference',job_id=None,pixel_limit=None):
    temporary=DATA/'tmp'/f'{uid()}.upload'
    try:
        STORAGE.require(len(content),'接收图片');temporary.write_bytes(content)
        return store_image_path(temporary,name,kind,job_id)
    finally:temporary.unlink(missing_ok=True);STORAGE.invalidate()


@app.post("/api/assets")
async def upload_asset(file: UploadFile = File(...), session=Depends(require_user)):
    temporary=DATA/'tmp'/f'{uid()}.upload'
    try:
        with temporary.open('wb') as output:
            while chunk:=await file.read(1024*1024):
                await asyncio.to_thread(STORAGE.require,len(chunk),'上传图片');output.write(chunk)
        asset,cached=await asyncio.to_thread(store_image_path,temporary,Path(file.filename or '参考图').name)
        return {'asset':asset,'cached':cached}
    finally:
        await file.close();temporary.unlink(missing_ok=True);STORAGE.invalidate()


@app.get("/api/assets")
def list_assets(kind: str = "reference", search: str = "", favorite: bool = False, deleted: bool = False, limit: int = 100, offset: int = 0, session=Depends(require_user)):
    clauses, args = ["deleted=?"], [int(deleted)]
    if kind in ("reference", "generated"):
        clauses.append("kind=?")
        args.append(kind)
    if search:
        clauses.append("(name LIKE ? OR tags LIKE ?)")
        args += [f"%{search[:100]}%"] * 2
    if favorite:
        clauses.append("favorite=1")
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    rows = query("SELECT * FROM assets" + where + " ORDER BY created DESC LIMIT ? OFFSET ?", (*args, max(1, min(limit, 200)), max(0, offset)))
    total = query("SELECT COUNT(*) AS n FROM assets" + where, args, True)["n"]
    return {"items": [serialize_asset(a) for a in rows], "total": total}


@app.get("/api/assets/frequent-references")
def frequent_references(limit: int = 12, session=Depends(require_user)):
    cap = max(1, min(limit, 20))
    # Aggregate reference usage across both submitted jobs and saved templates.
    rows = query(
        """WITH ref_uses AS (
            SELECT r.value AS asset_id, j.created AS used_at
            FROM jobs j, json_each(j.refs) r
            WHERE j.refs != '[]' AND j.collection_id != 'system-probe'
            UNION ALL
            SELECT r.value AS asset_id, t.updated AS used_at
            FROM templates t, json_each(t.refs) r
            WHERE t.refs != '[]'
        ),
        stats AS (
            SELECT asset_id, COUNT(*) AS usage_count, MAX(used_at) AS last_used
            FROM ref_uses
            GROUP BY asset_id
        )
        SELECT a.*, s.usage_count, s.last_used
        FROM stats s
        JOIN assets a ON a.id = s.asset_id
        WHERE a.deleted = 0
        ORDER BY s.usage_count DESC, a.favorite DESC, s.last_used DESC
        LIMIT ?""",
        (cap,),
    )
    items = []
    for row in rows:
        item = serialize_asset(row)
        item["usage_count"] = int(row["usage_count"])
        item["last_used"] = float(row["last_used"] or 0.0)
        items.append(item)
    return {"items": items}


@app.patch("/api/assets/{aid}")
def edit_asset(aid: str, body: dict, session=Depends(require_user)):
    a = query("SELECT * FROM assets WHERE id=?", (aid,), True)
    if not a:
        raise HTTPException(404, "图片不存在")
    for key in ("name", "tags", "favorite", "kind"):
        if key in body:
            value = int(bool(body[key])) if key == "favorite" else str(body[key])[:200]
            if key == "kind" and value not in ("reference", "generated"):
                raise HTTPException(400, "图片类型不正确")
            write(f"UPDATE assets SET {key}=? WHERE id=?", (value, aid))
    return serialize_asset(query("SELECT * FROM assets WHERE id=?", (aid,), True))


@app.delete("/api/assets/{aid}")
def delete_asset(aid: str, session=Depends(require_user)):
    a = query("SELECT * FROM assets WHERE id=?", (aid,), True)
    if not a:
        raise HTTPException(404, "图片不存在")
    write("UPDATE assets SET deleted=1 WHERE id=?", (aid,))
    return {"ok": True}


@app.post("/api/assets/{aid}/restore")
def restore_asset(aid: str, session=Depends(require_user)):
    if not write("UPDATE assets SET deleted=0 WHERE id=?", (aid,)):
        raise HTTPException(404, "图片不存在")
    return {"ok": True}


LINK_PROBE_LOCK = threading.Lock()
LINK_PROBE_SPECS = {
    "original": ("assets", "_link_probe_2m.bin", 2 * 1024 * 1024),
    "thumbnail": ("thumbs", "_link_probe_128k.bin", 128 * 1024),
}


def _ensure_link_probe_file(profile: str) -> tuple[Path, int]:
    subdir, filename, size = LINK_PROBE_SPECS[profile]
    folder = DATA / subdir
    target = folder / filename
    try:
        if target.is_file() and target.stat().st_size == size:
            return target, size
    except OSError:
        pass
    with LINK_PROBE_LOCK:
        folder.mkdir(parents=True, exist_ok=True)
        try:
            if target.is_file() and target.stat().st_size == size:
                return target, size
        except OSError:
            pass
        import random
        payload = random.Random(f"studio-link-probe-{profile}-v1").randbytes(size)
        tmp = folder / f".{filename}.{uid()}.tmp"
        try:
            tmp.write_bytes(payload)
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)
        return target, size


@app.get("/api/network/ping")
def network_ping(session=Depends(require_user)):
    return JSONResponse(
        {"ok": True, "accel": bool(MEDIA_ACCEL_PREFIX), "server_time": time.time()},
        headers={"Cache-Control": "no-store, no-cache"},
    )


@app.get("/media/link-probe")
def media_link_probe(profile: Literal["original", "thumbnail"] = "original", session=Depends(require_user)):
    path, size = _ensure_link_probe_file(profile)
    headers = {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Studio-Link-Probe": "1",
        "X-Studio-Probe-Profile": profile,
        "X-Studio-Probe-Bytes": str(size),
    }
    if MEDIA_ACCEL_PREFIX and path.is_file():
        try:
            rel = path.resolve().relative_to(DATA.resolve()).as_posix()
        except ValueError:
            rel = ""
        parts = rel.split("/") if rel else []
        if len(parts) >= 2 and parts[0] in ("assets", "thumbs") and ".." not in parts:
            headers["X-Accel-Redirect"] = f"{MEDIA_ACCEL_PREFIX}/{quote(rel)}"
            headers["X-Studio-Data-Plane"] = "x-accel"
            return Response(status_code=200, media_type="application/octet-stream", headers=headers)
    headers["X-Studio-Data-Plane"] = "direct"
    return FileResponse(path, media_type="application/octet-stream", headers=headers)


@app.get("/media/{aid}")
def media(aid: str, thumbnail: bool = False, preview: bool = False, download: bool = False, session=Depends(require_user)):
    a = query("SELECT * FROM assets WHERE id=?", (aid,), True)
    if not a:
        raise HTTPException(404, "图片不存在")
    path = DATA / "thumbs" / f"{a['id']}{'-preview' if preview else ''}.webp" if thumbnail or preview else Path(a["path"])
    if (thumbnail or preview) and not path.exists():
        with THUMB_SEMAPHORE:
            if not path.exists():
                imaging.thumbnail(a["path"], path, 1600 if preview else 480)
    media_type = "image/webp" if thumbnail or preview else "image/png"
    dl_name = (Path(a["name"]).stem + ".png") if download else None
    cache_ctrl = "no-store" if download else "private, max-age=31536000, immutable"
    if MEDIA_ACCEL_PREFIX and path.is_file():
        try:
            rel = path.resolve().relative_to(DATA.resolve()).as_posix()
        except ValueError:
            rel = ""
        parts = rel.split("/") if rel else []
        if len(parts) >= 2 and parts[0] in ("assets", "thumbs") and ".." not in parts:
            headers = {
                "X-Accel-Redirect": f"{MEDIA_ACCEL_PREFIX}/{quote(rel)}",
                "Cache-Control": cache_ctrl,
            }
            if dl_name:
                headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(dl_name)}"
            return Response(status_code=200, media_type=media_type, headers=headers)
    return FileResponse(path, media_type=media_type, filename=dl_name, headers={"Cache-Control": cache_ctrl})


class PromptInput(BaseModel):
    text: str = Field(default="", max_length=24000)
    title: str = Field(default="", max_length=100)
    refs: list[str] = Field(default_factory=list, max_length=8)
    options: dict = Field(default_factory=dict)


def cache_prompt(text, title="", refs=None, options=None):
    pid = uid()
    write("INSERT INTO templates(id,text,title,created,updated,refs,options) VALUES (?,?,?,?,?,?,?)", (pid, text, title or text[:48] or "参考图模板", now(), now(), json.dumps(refs or []), json.dumps(options or {})))
    return query("SELECT * FROM templates WHERE id=?", (pid,), True)


def serialize_prompt(saved):
    saved["refs"] = json.loads(saved["refs"])
    saved["options"] = json.loads(saved["options"])
    saved["references"] = [serialize_asset(a) for aid in saved["refs"] if (a := query("SELECT * FROM assets WHERE id=?", (aid,), True))]
    return saved


@app.get("/api/templates")
@app.get("/api/prompts")
def list_prompts(search: str = "", session=Depends(require_user)):
    return [serialize_prompt(p) for p in query("""WITH RECURSIVE live(id) AS (
        SELECT id FROM folders WHERE parent_id IS NULL AND deleted=0 UNION ALL
        SELECT f.id FROM folders f JOIN live l ON f.parent_id=l.id WHERE f.deleted=0)
        SELECT t.*,f.id AS folder_id FROM templates t JOIN folders f ON f.template_id=t.id
        WHERE f.id IN (SELECT id FROM live) AND (t.text LIKE ? OR t.title LIKE ?)
        ORDER BY t.favorite DESC,t.updated DESC LIMIT 100""", (f"%{search[:100]}%", f"%{search[:100]}%"))]


@app.post("/api/templates")
@app.post("/api/prompts")
def save_prompt(body: PromptInput, session=Depends(require_user)):
    if not body.text.strip() and not body.refs:
        raise HTTPException(400, "模板至少需要正文或一张参考图")
    refs = list(dict.fromkeys(body.refs))
    for aid in refs:
        if not query("SELECT id FROM assets WHERE id=?", (aid,), True):
            raise HTTPException(400, "参考图不存在")
    options = {k: body.options[k] for k in ("ratio", "transparent", "model", "effort", "polish", "size", "stitch") if k in body.options}
    return serialize_prompt(cache_prompt(body.text.strip(), body.title, refs, options))


@app.get("/api/templates/{pid}")
def get_template(pid: str, session=Depends(require_user)):
    saved = query("""SELECT t.*,f.id AS folder_id FROM templates t LEFT JOIN folders f
        ON f.template_id=t.id WHERE t.id=?""", (pid,), True)
    if not saved:
        raise HTTPException(404, "模板不存在")
    return serialize_prompt(saved)


@app.put("/api/templates/{pid}")
def update_template(pid: str, body: PromptInput, session=Depends(require_user)):
    previous = query("SELECT * FROM templates WHERE id=?", (pid,), True)
    if not previous:
        raise HTTPException(404, "模板不存在")
    if not body.text.strip() and not body.refs:
        raise HTTPException(400, "模板至少需要正文或一张参考图")
    refs = list(dict.fromkeys(body.refs))
    for aid in refs:
        if not query("SELECT id FROM assets WHERE id=?", (aid,), True):
            raise HTTPException(400, "参考图不存在")
    options = {k:body.options[k] for k in ("ratio", "transparent", "model", "effort", "polish", "size", "stitch") if k in body.options}
    title = body.title.strip() or body.text.strip()[:48] or "参考图模板"
    write("UPDATE templates SET text=?,title=?,refs=?,options=?,updated=? WHERE id=?", (body.text.strip(),title,json.dumps(refs),json.dumps(options),now(),pid))
    write("UPDATE collections SET name=? WHERE id=? AND name=?", (title,'tpl-'+pid,previous['title']))
    return get_template(pid, session)


@app.patch("/api/templates/{pid}")
@app.patch("/api/prompts/{pid}")
def edit_prompt(pid: str, body: dict, session=Depends(require_user)):
    if "favorite" in body:
        write("UPDATE templates SET favorite=? WHERE id=?", (int(bool(body["favorite"])), pid))
    if "title" in body:
        previous = query("SELECT title FROM templates WHERE id=?", (pid,), True)
        title = str(body["title"]).strip()[:100]
        if previous and title:
            write("UPDATE templates SET title=? WHERE id=?", (title,pid))
            write("UPDATE collections SET name=? WHERE id=? AND name=?", (title,'tpl-'+pid,previous['title']))
    return {"ok": True}


@app.delete("/api/templates/{pid}")
@app.delete("/api/prompts/{pid}")
def delete_prompt(pid: str, session=Depends(require_user)):
    write("DELETE FROM templates WHERE id=?", (pid,))
    return {"ok": True}


class Rectangle(BaseModel):
    x: int = Field(ge=0,strict=True)
    y: int = Field(ge=0,strict=True)
    width: int = Field(ge=16,strict=True)
    height: int = Field(ge=16,strict=True)


class EditRegion(Rectangle):
    prompt: str = Field(default='',max_length=24000)


from generation_choices import ALL_RATIOS, ImageSize, UpscaleFactor


class JobInput(BaseModel):
    tile_layouts: list[dict] | None = Field(default=None, max_length=3)
    prompt: str = Field(min_length=1, max_length=24000)
    refs: list[str] = Field(default_factory=list, max_length=14)
    count: int = Field(default=1, ge=1, le=20)
    ratio: str = "1:1"
    transparent: bool = False
    polish: bool = False
    size: ImageSize = "auto"
    stitch: UpscaleFactor = 0
    after_upscale: UpscaleFactor = 0
    upscale_injection: str = Field(default='',max_length=12000)
    upscale_requirements: str | None = Field(default=None,max_length=12000)
    source_description: str | None = Field(default=None,max_length=24000)
    upscale_policy: upscale_prompts.PromptPolicy | None = None
    expected_prompt_revision: str | None = Field(default=None,pattern=r'^[a-f0-9]{64}$')
    source_asset_id: str | None = Field(default=None, max_length=64)
    region: Rectangle | None = None
    regions: list[EditRegion] | None = Field(default=None,min_length=1,max_length=6)
    quick_edit: bool = False
    image_backend: generation_runtime.ImageSettings | None = None
    quick_keep_spec: bool = True
    quick_use_ref: bool = True
    system_probe: bool = False
    max_attempts: int | None = Field(default=None, ge=1, le=5)
    model: str | None = Field(default=None, max_length=100)
    effort: str | None = Field(default=None, max_length=20)
    template_id: str | None = Field(default=None, max_length=64)
    folder_id: str | None = Field(default=None, max_length=100)
    reroll_from: str | None = Field(default=None, max_length=64)
    operation_id: str | None = Field(default=None, min_length=8, max_length=100)


def serialize_job(j,full=False):
    j = dict(j)
    j["refs"] = json.loads(j["refs"])
    j["options"] = json.loads(j["options"])
    j["model"] = j["options"].get("model", MODEL)
    j["effort"] = j["options"].get("effort", EFFORT)
    j["template_title"] = j["options"].get("template_title", "")
    j["output_ids"] = json.loads(j["outputs"])
    j["outputs"] = [serialize_asset(a) for aid in j["output_ids"] if (a := query("SELECT * FROM assets WHERE id=? AND deleted=0", (aid,), True))]
    j["references"] = [serialize_asset(a) for aid in j["refs"] if (a := query("SELECT * FROM assets WHERE id=?", (aid,), True))]
    j["progress"] = job_progress(j)
    j['generation'] = json.loads(j.pop('generation_detail', '{}') or '{}')
    j['has_polished_prompt']=bool(j.pop('polished_prompt',''))
    if not full:
        if frozen_generation:=j['options'].get('generation'):
            j['options']['generation']={key:frozen_generation[key] for key in ('schema','image_backend') if key in frozen_generation}
            if profile := frozen_generation.get('api'):
                j['options']['generation']['api']={key:profile[key] for key in ('profile_id','name','model','protocol','preset') if key in profile}
        frozen=j['options'].pop('upscale_prompts',None)
        if frozen:j['options']['upscale_prompt_summary']={key:frozen.get(key) for key in ('schema','revision','policy')}
        for key in ('call_prompt','redraw_call_prompt','stitch_prompt','source_description','repair_scopes','tile_layouts','repair_layouts'):j['options'].pop(key,None)
        j.pop('progress_detail',None)
    return j


STAGES = {"polishing": "独立润色提示词", "sending": "正在传递", "dispatching": "正在派发生图工具", "thinking": "主模型正在思考", "generating": "等待生图返回", "receiving": "正在回传", "saving": "正在保存结果"}


def job_progress(job):
    from task_progress import project
    row=dict(job)
    return project(row, paused=setting('paused', False) if row.get('stage')=='call_wait' else False)


def set_job_stage(jid, stage, source="server"):
    if stage not in STAGES: return
    current = query("SELECT stage,status FROM jobs WHERE id=?",(jid,),True)
    if not current or current["status"] != "running": return
    order = list(STAGES)
    if current["stage"] in order and order.index(current["stage"]) >= order.index(stage): return
    write("UPDATE jobs SET stage=?,stage_source=?,stage_updated=? WHERE id=? AND status='running'",(stage,source,now(),jid))


def stage_from_event(event):
    """CLI events and explicit worker reports; no elapsed-time based guesswork."""
    kind = event.get("type", "")
    if kind in ("thread.started", "turn.started"): return "thinking", "cli"
    if kind == "turn.completed": return "receiving", "cli"
    item = event.get("item") or {}
    if not isinstance(item,dict): return None
    tool = str(item.get("tool") or item.get("name") or "")
    if item.get("type") == "image_generation" or (item.get("type") in ("mcp_tool_call","tool_call") and re.search(r"image_?gen",tool,re.I)):
        return ("receiving" if kind == "item.completed" else "generating"), "cli"
    if item.get("type") == "agent_message":
        text = item.get("text", "").strip()
        if text == "[STUDIO_STAGE:image_generation]": return "generating", "worker"
        if text == "[STUDIO_STAGE:receiving]": return "receiving", "worker"
    return None


def job_uses_subscription(body, generation):
    if body.source_asset_id and body.stitch and body.tile_layouts:
        from tile_layout import entirely_local
        if entirely_local(body.tile_layouts,body.stitch):return False
    needs_text = body.polish or body.stitch or body.after_upscale
    return generation['image_backend']['source'] == 'subscription' or (needs_text and not generation.get('text_api'))


def _create_jobs(body, generation=None):
    previous = generation_receipt(body)
    if previous:
        return previous
    if not body.prompt.strip():
        raise HTTPException(400, "提示词不能为空")
    model = body.model or setting("model", MODEL)
    effort = body.effort or setting("effort", EFFORT)
    generation = generation or generation_runtime.snapshot(sys.modules[__name__], body.image_backend, body.reroll_from)
    if job_uses_subscription(body, generation):
        validate_model_choice(model, effort)
    if body.ratio not in ALL_RATIOS:
        raise HTTPException(400, "画幅不支持")
    refs = list(dict.fromkeys(body.refs))
    editing=bool(body.region or body.regions)
    if body.after_upscale and (body.stitch or editing or body.quick_edit or body.source_asset_id):
        raise HTTPException(400,'生成后超分仅用于普通生成任务')
    if body.region and body.regions:
        raise HTTPException(400,'单区域与多区域字段不能同时提交')
    if editing and (not body.source_asset_id or body.stitch or body.count!=1 or body.quick_edit):
        raise HTTPException(400,'局部重绘需要一张原图、一个矩形选区，且不能同时超分')
    if body.quick_edit and (not body.source_asset_id or body.stitch or body.count!=1):
        raise HTTPException(400,'速改需要一张原图，且不能同时超分')
    if body.source_asset_id and not body.stitch and not editing and not body.quick_edit:
        raise HTTPException(400, "发送现有图片到超分时必须选择倍率")
    if body.tile_layouts and not (body.stitch and body.source_asset_id):
        raise HTTPException(400,'自定义切图需要选择超分原图')
    if body.source_asset_id:
        source=query('SELECT * FROM assets WHERE id=?',(body.source_asset_id,),True)
        if not source or source.get('deleted'):raise HTTPException(400,'原图不存在或已删除')
        if editing:
            try:validate_regions((source['width'],source['height']),[item.model_dump() for item in (body.regions or [body.region])])
            except ValueError as error:raise HTTPException(400,str(error)) from error
        elif body.stitch:
            from stitch_planner import progressive_plan, PlanError
            from tile_layout import apply_layouts
            try:apply_layouts(progressive_plan(source['width'],source['height'],body.stitch), body.tile_layouts)
            except ValueError as error:raise HTTPException(400,str(error)) from error
        if (not body.quick_edit or body.quick_use_ref) and body.source_asset_id not in refs:refs.append(body.source_asset_id)
        max_refs = generation.get('api', {}).get('capabilities', {}).get('max_references', 8) if generation['image_backend']['source'] == 'api' else 8
        if len(refs) > max_refs: raise HTTPException(400, f'每次最多使用 {max_refs} 张参考图')
    for aid in refs:
        if not query("SELECT id FROM assets WHERE id=?", (aid,), True):
            raise HTTPException(400, "参考图不存在，请重新选择")
    image_provider.check_job(generation, body, refs)
    STORAGE.require(0,'提交新任务')
    if query("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running','retrying')", one=True)["n"] + body.count > 100:
        raise HTTPException(429, "队列最多容纳 100 个任务，请等待部分任务完成")
    template = query("SELECT id,title FROM templates WHERE id=?", (body.template_id,), True) if body.template_id else None
    if body.template_id and not template:
        raise HTTPException(400, "模板已删除，请移除模板标签后独立提交")
    options = {"ratio": body.ratio, "transparent": body.transparent, "model": model, "effort": effort, "polish": body.polish, "size": body.size, "call_prompt": setting("polish_prompt", DEFAULT_POLISH_PROMPT) if body.polish else setting("call_prompt", DEFAULT_CALL_PROMPT), "image_requirements": IMAGE_REQUIREMENTS, "template_title": template['title'] if template else ''}
    options['generation'] = generation
    if body.tile_layouts:
        options['tile_layouts'] = body.tile_layouts
    options.update(stitch=body.stitch,after_upscale=body.after_upscale,source_asset_id=body.source_asset_id,upscale_injection=body.upscale_injection,stitch_prompt=normalize_redraw_prompt(setting('stitch_prompt',DEFAULT_STITCH_PROMPT)) if body.stitch or body.after_upscale else '',redraw_call_prompt=setting('call_prompt',DEFAULT_CALL_PROMPT) if body.stitch or body.after_upscale else '')
    if body.stitch or body.after_upscale:
        frozen=upscale_prompts.snapshot(sys.modules[__name__],body.upscale_policy)
        if body.expected_prompt_revision and body.expected_prompt_revision!=frozen['revision']:
            raise HTTPException(409,'超分系统提示已更新，请重新预览后提交')
        requirements=body.upscale_requirements if body.upscale_requirements is not None else body.upscale_injection
        options.update(upscale_prompts=frozen,upscale_requirements=requirements.strip(),upscale_injection=requirements.strip(),
                       source_description=body.source_description if body.source_description is not None else body.prompt.strip())
    if body.region:
        options.update(region=body.region.model_dump(),polish=False,ratio='auto',size='auto',call_prompt=setting('call_prompt',DEFAULT_CALL_PROMPT))
    if body.regions:
        regions=[item.model_dump() for item in body.regions]
        for region in regions:
            region['prompt']=region['prompt'].strip() or body.prompt.strip()
        options.update(regions=regions,polish=False,ratio='auto',size='auto',call_prompt=setting('call_prompt',DEFAULT_CALL_PROMPT))
    if body.quick_edit:
        options.update(quick_edit=True,quick_keep_spec=body.quick_keep_spec,quick_use_ref=body.quick_use_ref)
        if body.quick_keep_spec:
            options.update(requested_size=[source['width'],source['height']],ratio='auto',size='auto')
    if body.system_probe:options['system_probe']=True
    batch, ids = uid(), []
    collection_id = 'system-probe' if body.system_probe else 'tpl-' + template['id'] if template else UNTEMPLATED_COLLECTION
    with db() as c:
        c.execute("BEGIN IMMEDIATE")
        if body.operation_id:
            old = c.execute("SELECT * FROM generation_receipts WHERE id=?", (body.operation_id,)).fetchone()
            if old:
                return check_generation_receipt(old, body)
        if not template and not body.system_probe:archive_deleted_untemplated(c)
        c.execute("INSERT INTO collections(id,name,prompt,created,updated) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,deleted=0", (collection_id, template['title'] if template else '无模板', body.prompt.strip(), now(), now()))
        if not body.system_probe and (body.folder_id or body.template_id):
            options['folder_id'] = library_tree.generation_folder(c, body.folder_id, body.template_id)
        for _ in range(body.count):
            jid = uid()
            ids.append(jid)
            c.execute("INSERT INTO jobs(id,batch_id,prompt,refs,options,status,max_attempts,created,collection_id,template_id) VALUES (?,?,?,?,?,'queued',?,?,?,?)", (jid, batch, body.prompt.strip(), json.dumps(refs), json.dumps(options), body.max_attempts or setting("max_attempts", 3), now(), collection_id, template['id'] if template else ''))
        result = {"ids": ids, "batch_id": batch, "collection_id": collection_id}
        if body.operation_id:
            c.execute("INSERT INTO generation_receipts VALUES (?,?,?)",
                      (body.operation_id, generation_signature(body), json.dumps(result)))
    WAKE.set()
    return result


def generation_signature(body):
    request = body.model_dump()
    # Preserve receipts issued before the image source field was introduced.
    if body.image_backend is not None and 'source' not in body.image_backend.model_fields_set:
        request['image_backend'].pop('source')
    if body.image_backend is not None and 'profile_id' not in body.image_backend.model_fields_set:
        request['image_backend'].pop('profile_id', None)
    if body.image_backend is not None and 'api_model' not in body.image_backend.model_fields_set:
        request['image_backend'].pop('api_model', None)
    if body.image_backend is not None and 'subscription_id' not in body.image_backend.model_fields_set:
        request['image_backend'].pop('subscription_id', None)
    if body.reroll_from is None:
        request.pop('reroll_from')
    return hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()


def check_generation_receipt(row, body):
    if row['request'] != generation_signature(body):
        raise HTTPException(409, '操作编号已用于另一项生成请求')
    return json.loads(row['result'])


def generation_receipt(body):
    if body.operation_id:
        row = query("SELECT * FROM generation_receipts WHERE id=?", (body.operation_id,), True)
        if row:
            return check_generation_receipt(row, body)


@app.get("/api/jobs/receipts/{oid}")
def submitted_jobs(oid: str, session=Depends(require_user)):
    row = query("SELECT result FROM generation_receipts WHERE id=?", (oid,), True)
    if not row:
        raise HTTPException(404, "尚无这次生成的回执")
    return json.loads(row['result'])


def create_jobs(body, generation=None):
    with STORAGE.lock:return _create_jobs(body, generation)


@app.post("/api/jobs")
async def add_jobs(body: JobInput, session=Depends(require_user)):
    if previous := generation_receipt(body):
        return previous
    generation = generation_runtime.snapshot(sys.modules[__name__], body.image_backend, body.reroll_from)
    external = generation['image_backend']['source'] == 'api'
    if job_uses_subscription(body, generation):
        sub_home = codex_accounts.home_for_options(sys.modules[__name__], {'generation': generation})
        code, status = await command(CODEX_BIN, "login", "status", timeout=10, codex_home=sub_home)
        if code != 0 or "api key" in status.lower():
            message = "请连接 ChatGPT 订阅，或在设置中启用自定义语言模型 API" if external else "请先在连接设置中完成 ChatGPT 订阅登录"
            raise HTTPException(409, message)
    return create_jobs(body, generation)


class UpscaleInput(BaseModel):
    image_backend: generation_runtime.ImageSettings | None = None
    tile_layouts: list[dict] | None = Field(default=None, max_length=3)
    factor: Literal[4,16,64] = 4
    upscale_injection: str = Field(default='',max_length=12000)
    upscale_requirements: str | None = Field(default=None,max_length=12000)
    source_description: str | None = Field(default=None,max_length=24000)
    upscale_policy: upscale_prompts.PromptPolicy | None = None
    expected_prompt_revision: str | None = Field(default=None,pattern=r'^[a-f0-9]{64}$')
    model: str | None = Field(default=None,max_length=100)
    effort: str | None = Field(default=None,max_length=20)


class LocalEditInput(BaseModel):
    image_backend: generation_runtime.ImageSettings | None = None
    prompt: str = Field(default='',max_length=24000)
    region: Rectangle | None = None
    regions: list[EditRegion] | None = Field(default=None,min_length=1,max_length=6)
    model: str | None = Field(default=None,max_length=100)
    effort: str | None = Field(default=None,max_length=20)


@app.post('/api/assets/{aid}/inpaint')
async def inpaint_asset(aid: str, body: LocalEditInput, session=Depends(require_user)):
    asset=query('SELECT id FROM assets WHERE id=? AND deleted=0',(aid,),True)
    if not asset:raise HTTPException(404,'原图不存在')
    if bool(body.region)==bool(body.regions):raise HTTPException(400,'请选择一个或多个重绘区域')
    if body.regions and any(not (region.prompt.strip() or body.prompt.strip()) for region in body.regions):
        raise HTTPException(400,'每个区域需要单独要求或共用要求')
    prompt=body.prompt.strip() or '\n'.join(f'区域 {i+1}：{region.prompt}' for i,region in enumerate(body.regions or []))
    if not prompt:raise HTTPException(400,'请输入重绘要求')
    return await add_jobs(JobInput(prompt=prompt,source_asset_id=aid,region=body.region,regions=body.regions,model=body.model,effort=body.effort,image_backend=body.image_backend),session)


@app.post('/api/assets/{aid}/upscale')
async def upscale_asset(aid: str, body: UpscaleInput, session=Depends(require_user)):
    asset=query('SELECT * FROM assets WHERE id=?',(aid,),True)
    if not asset:raise HTTPException(404,'原图不存在')
    origin=query('SELECT * FROM jobs WHERE id=?',(asset['job_id'],),True) if asset['job_id'] else None
    options=json.loads(origin['options']) if origin else {}
    template=origin.get('template_id') if origin else None
    if template and not query('SELECT id FROM templates WHERE id=?',(template,),True):template=None
    request=JobInput(prompt=f"保真超分 · {asset['name']}",source_description=body.source_description if body.source_description is not None else ((origin.get('polished_prompt') or origin['prompt']) if origin else ''),refs=[aid],stitch=body.factor,
        tile_layouts=body.tile_layouts,upscale_injection=body.upscale_injection,upscale_requirements=body.upscale_requirements,upscale_policy=body.upscale_policy,expected_prompt_revision=body.expected_prompt_revision,
        source_asset_id=aid,model=body.model or options.get('model') or setting('model',MODEL),effort=body.effort or options.get('effort') or setting('effort',EFFORT),template_id=template,transparent=options.get('transparent',False),image_backend=body.image_backend)
    return await add_jobs(request,session)


@app.get('/api/jobs/{jid}/stitch/{artifact}')
def stitch_artifact(jid: str, artifact: str, preview: bool=False, session=Depends(require_user)):
    files={'preview':'preview.png','overview':'overview.png','inspection':'inspection.png','candidate':'candidate.png','base':'base.png','report':'diagnostics/quality.json'}
    if not re.fullmatch('[a-f0-9]{32}',jid) or artifact not in files:raise HTTPException(404)
    path=DATA/'jobs'/jid/'stitch'/files[artifact]
    from upscale_api import load_manifest,stage_folder
    from stitch_planner import public_plan
    manifest=load_manifest(sys.modules[__name__],jid)
    if manifest and artifact!='base':
        active=next((s for s in reversed(manifest['stages']) if s.get('folder')),None)
        if active:
            folder=stage_folder(sys.modules[__name__],jid,active['index'])
            path=folder/(files[artifact] if artifact!='candidate' else 'overview.png')
            if artifact=='report':
                quality=json.loads(path.read_text()) if path.exists() else {}
                return quality|{'progressive':public_plan(manifest)}
    if artifact=='base' and preview:
        bounded=path.with_name('base-preview.webp')
        if not bounded.exists() and path.exists():imaging.thumbnail(path,bounded,1600)
        path=bounded
    if not path.is_file():raise HTTPException(404,'工作文件尚未生成')
    return FileResponse(path,headers={'Cache-Control':'no-store'})


@app.post('/api/jobs/{jid}/source-asset')
async def save_source_asset(jid: str, session=Depends(require_user)):
    job=query('SELECT options FROM jobs WHERE id=?',(jid,),True)
    if not job or not re.fullmatch('[a-f0-9]{32}',jid):raise HTTPException(404,'任务不存在')
    if not json.loads(job['options']).get('stitch'):raise HTTPException(400,'该任务没有独立超分原图')
    base=DATA/'jobs'/jid/'stitch'/'base.png'
    if not base.is_file():raise HTTPException(409,'超分原图尚未生成')
    asset,_=await asyncio.to_thread(store_image_path,base,f'超分原图-{jid[:8]}.png','generated',jid)
    return asset


@app.post("/api/setup/probe")
async def probe(account_id: str | None = None, session=Depends(require_user)):
    if account_id and not codex_accounts.get_account(sys.modules[__name__], account_id):
        raise HTTPException(404, "指定的订阅账号不存在")
    backend = generation_runtime.ImageSettings(source='subscription', subscription_id=account_id)
    body = JobInput(prompt="A single small matte black circle centered on a plain white background. Minimal geometric illustration, no text.",
                    max_attempts=1, system_probe=True, image_backend=backend)
    result = await add_jobs(body, session)
    set_setting("probe", result["ids"][0])
    return result


@app.get("/api/jobs")
def list_jobs(status: str = "", collection: str = "", limit: int = 50, offset: int = 0, session=Depends(require_user)):
    clauses, args = ["history_deleted=0"], []
    if status:
        clauses.append("status=?")
        args.append(status)
    if collection:
        clauses.append("collection_id=?")
        args.append(collection)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    return {"items": [serialize_job(j) for j in query("SELECT * FROM jobs" + where + " ORDER BY created DESC LIMIT ? OFFSET ?", (*args, max(1, min(limit, 100)), max(0, offset)))], "total": query("SELECT COUNT(*) AS n FROM jobs" + where, args, True)["n"]}


@app.get("/api/collections")
def collections(search: str = "", deleted: bool = False, limit: int = 50, offset: int = 0, session=Depends(require_user)):
    pattern=f'%{search[:100]}%'
    predicate="id!='system-probe' AND deleted=? AND (name LIKE ? OR prompt LIKE ? OR EXISTS(SELECT 1 FROM jobs WHERE jobs.collection_id=collections.id AND jobs.prompt LIKE ?))"
    rows = query('SELECT * FROM collections WHERE '+predicate+' ORDER BY updated DESC LIMIT ? OFFSET ?', (int(deleted),pattern,pattern,pattern,max(1,min(limit,100)),max(0,offset)))
    for group in rows:
        group['template_id'] = group['id'][4:] if group['id'].startswith('tpl-') else ''
        group['kind'] = 'template' if group['template_id'] else 'request'
        jobs = query("SELECT status,outputs FROM jobs WHERE collection_id=? ORDER BY created DESC", (group["id"],))
        image_ids = list(dict.fromkeys(aid for job in jobs for aid in json.loads(job["outputs"]) if query("SELECT id FROM assets WHERE id=? AND deleted=0", (aid,), True)))
        group.update(job_count=len(jobs), image_count=len(image_ids), active=sum(j["status"] in ("running", "queued", "retrying") for j in jobs), failed=sum(j["status"] == "failed" for j in jobs))
        group["covers"] = [serialize_asset(a) for aid in image_ids[:3] if (a := query("SELECT * FROM assets WHERE id=?", (aid,), True))]
    total = query('SELECT COUNT(*) AS n FROM collections WHERE '+predicate,(int(deleted),pattern,pattern,pattern),True)['n']
    return {"items": rows, "total": total}


class CollectionInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)


@app.delete("/api/collections/{cid}")
def delete_collection(cid: str, session=Depends(require_user)):
    if not write("UPDATE collections SET deleted=1 WHERE id=?", (cid,)):
        raise HTTPException(404, "列表不存在")
    return {"ok": True}


@app.post("/api/collections/{cid}/restore")
def restore_collection(cid: str, session=Depends(require_user)):
    with db() as c:
        group=c.execute('SELECT * FROM collections WHERE id=?',(cid,)).fetchone()
        if not group:raise HTTPException(404,'列表不存在')
        tagged=c.execute("SELECT 1 FROM jobs WHERE collection_id=? AND COALESCE(template_id,'')!='' LIMIT 1",(cid,)).fetchone()
        if not tagged and cid!=UNTEMPLATED_COLLECTION:
            archive_deleted_untemplated(c)
            c.execute("INSERT INTO collections(id,name,prompt,created,updated) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET deleted=0,updated=excluded.updated",(UNTEMPLATED_COLLECTION,'无模板',group['prompt'],group['created'],now()))
            c.execute('UPDATE jobs SET collection_id=? WHERE collection_id=?',(UNTEMPLATED_COLLECTION,cid))
            c.execute('UPDATE assets SET folder_id=? WHERE folder_id=?',(UNTEMPLATED_COLLECTION,cid))
            c.execute('UPDATE folders SET parent_id=? WHERE parent_id=?',(UNTEMPLATED_COLLECTION,cid))
            c.execute('DELETE FROM folders WHERE id=?',(cid,))
            c.execute('DELETE FROM collections WHERE id=?',(cid,))
        else:c.execute('UPDATE collections SET deleted=0 WHERE id=?',(cid,))
    return {"ok": True}


@app.patch("/api/collections/{cid}")
def rename_collection(cid: str, body: CollectionInput, session=Depends(require_user)):
    if not body.name.strip():
        raise HTTPException(400, "列表名称不能为空")
    if not write("UPDATE collections SET name=? WHERE id=?", (body.name.strip(), cid)):
        raise HTTPException(404, "列表不存在")
    return {"ok": True}


@app.get("/api/jobs/{jid}")
def get_job(jid: str, session=Depends(require_user)):
    j = query("SELECT * FROM jobs WHERE id=?", (jid,), True)
    if not j:
        raise HTTPException(404, "任务不存在")
    instruction = ""
    request_file = DATA / "jobs" / j["id"] / "request.json"
    if request_file.is_file():
        with contextlib.suppress(OSError, ValueError):
            instruction = json.loads(request_file.read_text(encoding="utf-8")).get("worker_instruction", "")
    value=serialize_job(j,full=True);options=value['options'];source=None
    fid=options.get('folder_id') or (value['outputs'][0].get('folder_id') if value['outputs'] else '') or value.get('collection_id') or ''
    if fid:
        frow=query('SELECT name FROM folders WHERE id=? AND deleted=0',(fid,),True)
        if frow:value['folder_name']=frow['name']
    if aid:=options.get('source_asset_id'):
        source=serialize_asset(query('SELECT * FROM assets WHERE id=?',(aid,),True))
    elif options.get('stitch'):
        base=DATA/'jobs'/jid/'stitch'/'base.png'
        if base.is_file():
            with Image.open(base) as image:source={'width':image.width,'height':image.height,'url':f'/api/jobs/{jid}/stitch/base','name':'超分原图','source_job_id':jid}
    dimensions={}
    if source:
        dimensions['source']={k:source[k] for k in ('width','height')}
        scale=int(options.get('stitch',0)**.5) if options.get('stitch') else 1
        dimensions['target']={k:source[k]*scale for k in ('width','height')}
    if value['outputs']:dimensions['result']={k:value['outputs'][0][k] for k in ('width','height')}
    return value | {'generation_calls': generation_runtime.calls(sys.modules[__name__], jid), "attempts": query("SELECT * FROM attempts WHERE job_id=? ORDER BY number", (jid,)), "call_instruction": instruction,'source_image':source,'image_dimensions':dimensions,
                    'polished_prompt':j.get('polished_prompt') or None,'polish_source':j.get('polish_source') or None}


@app.get("/api/jobs/{jid}/log")
def get_log(jid: str, session=Depends(require_user)):
    if not re.fullmatch("[a-f0-9]{32}", jid):
        raise HTTPException(404)
    path = DATA / "jobs" / jid / "events.jsonl"
    summary = generation_runtime.log_text(sys.modules[__name__], jid)
    text = ''
    if path.exists():
        with path.open("rb") as f:
            f.seek(max(0, path.stat().st_size - 32000))
            text = f.read().decode(errors="replace")
    text = '\n'.join(part for part in (summary, text) if part)
    if not text:
        return {"text": "任务尚未开始"}
    # Avoid exposing credentials accidentally echoed by a tool.
    text = re.sub(r"(?:sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)", "[REDACTED]", text)
    return {"text": text}


@app.post("/api/jobs/{jid}/retry")
async def retry_job(jid: str, session=Depends(require_user)):
    with STORAGE.lock:
        j = query("SELECT * FROM jobs WHERE id=?", (jid,), True)
        if not j:
            raise HTTPException(404, "任务不存在")
        if j["status"] not in ("failed", "cancelled"):
            raise HTTPException(409, "只有失败或取消的任务可以重试；再次抽卡请使用重新生成")
        options=json.loads(j["options"]);options.pop("repair_selection",None);options.pop("review_approval",None)
        from task_progress import restart_detail
        detail=restart_detail(j)
        if options.get('stitch'):
            from upscale_api import load_manifest,root_for
            manifest=load_manifest(sys.modules[__name__],jid)
            if manifest and manifest.get('cache_cleared'):detail={}
            elif manifest:
                from stitch_engine import save_json
                for stage in manifest['stages']:
                    state=detail.get('level_states',{}).get(str(stage['index']))
                    if state:stage.update(progress=state,status=state['status'])
                manifest.update(status='queued');manifest.pop('error',None)
                save_json(root_for(sys.modules[__name__],jid)/'progressive.json',manifest)
        write("UPDATE jobs SET status='queued',history_deleted=0,options=?,attempt=0,error='',started=NULL,finished=NULL,stage='',stage_source='',stage_updated=0,progress_detail=? WHERE id=?", (json.dumps(options),json.dumps(detail),jid))
        WAKE.set()
        return {"ok": True}


@app.post("/api/jobs/{jid}/cancel")
async def cancel_job(jid: str, session=Depends(require_user)):
    changed = write("UPDATE jobs SET status='cancelled',finished=?,error='已手动取消' WHERE id=? AND status IN ('queued','running','retrying')", (now(), jid))
    if not changed:
        raise HTTPException(409, "任务已经结束")
    if CALL_POOL:CALL_POOL.cancel_owner(jid)
    task=JOB_TASKS.get(jid)
    if task and not task.done():task.cancel()
    await asyncio.gather(*(stop_process(p) for p in job_processes(jid)),return_exceptions=True)
    if task:await asyncio.gather(task,return_exceptions=True)
    return {"ok": True}


async def scheduler():
    running=JOB_TASKS
    try:
        while True:
            for jid,task in list(running.items()):
                if task.done():running.pop(jid,None)
            if CALL_POOL:CALL_POOL.refresh()
            if not setting("paused", False):
                slots = max(0, setting("concurrency", 2) - len(running))
                for j in query("SELECT * FROM jobs WHERE status='queued' ORDER BY created LIMIT ?", (slots,)):
                    if write("UPDATE jobs SET status='running',started=? WHERE id=? AND status='queued'", (now(), j["id"])):
                        running[j["id"]] = spawn(run_job(j["id"]))
            WAKE.clear()
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(WAKE.wait(), 1)
    finally:
        for task in running.values():
            task.cancel()


def job_cancelled(jid):
    row = query("SELECT status FROM jobs WHERE id=?", (jid,), True)
    return not row or row["status"] == "cancelled"


def make_instruction(j, directory):
    opts = json.loads(j["options"])
    if opts.get('generation'):
        return generation_runtime.image_brief(opts, j['prompt'])
    template = opts.get("call_prompt", DEFAULT_CALL_PROMPT)
    if opts.get('polish'):template=REPORT_INSTRUCTION+'\n'+template
    image_requirements = opts.get("image_requirements", IMAGE_REQUIREMENTS)
    if image_requirements not in template:
        template = image_requirements + "\n" + template
    template = "Progress reporting: Immediately before invoking the image-generation tool, send one separate commentary message containing exactly [STUDIO_STAGE:image_generation]. Only after that tool returns, send one separate commentary message containing exactly [STUDIO_STAGE:receiving]. These are UI stage reports, not tool output or a claim of success. Never send a stage marker before its corresponding transition.\n" + template
    size = opts.get("size", "auto")
    resolution = "automatic native resolution" if size == "auto" else f"{size} pixels on the long edge, preserving the requested aspect ratio; use native generation, never shell resizing or upscaling"
    if opts.get('quick_edit') and opts.get('requested_size'):
        width,height=opts['requested_size']
        resolution=f'{width}x{height} pixels, preserving this aspect ratio and native dimensions; report the actual native size if unsupported'
        if opts.get('quick_use_ref',True):
            template='Edit reference-1.png according to the request, preserving all other content, composition, and its aspect ratio.\n'+template
    if "{size}" not in template:
        template = "Requested image size: {size}. If the tool cannot honor this resolution, report the actual native resolution.\n" + template
    values = {"ratio": opts["ratio"], "size": resolution, "transparent": str(opts["transparent"]), "references": ", ".join(f"reference-{i + 1}.png" for i, _ in enumerate(json.loads(j["refs"]))) or "none"}
    for key, value in values.items():
        template = template.replace("{" + key + "}", value)
    return template.replace("{prompt}", j["prompt"])


def find_generated_image(jid, directory, codex_home=None):
    """Collect only this exact CLI thread's files, never a global latest-image glob."""
    j = query("SELECT thread_id, options FROM jobs WHERE id=?", (jid,), True)
    thread_id = j["thread_id"] if j else ""
    if codex_home is None and j and j["options"]:
        try:
            codex_home = codex_accounts.home_for_options(sys.modules[__name__], json.loads(j["options"]))
        except Exception:
            codex_home = CODEX_HOME
    home = Path(codex_home) if codex_home is not None else CODEX_HOME
    if re.fullmatch(r"[A-Za-z0-9_-]{10,100}", thread_id):
        base = (home / "generated_images").resolve()
        folder = (base / thread_id).resolve()
        if folder.is_relative_to(base) and folder.is_dir():
            candidates = [p for p in folder.rglob("*") if p.is_file() and p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp") and p.resolve().is_relative_to(folder)]
            if candidates:
                return max(candidates, key=lambda p: p.stat().st_mtime_ns)
    # Compatibility with CLI versions that can write a requested workspace output directly.
    output = directory / "output.png"
    return output if output.is_file() and not output.is_symlink() else None


def record_generated_image(jid, source):
    set_job_stage(jid, "receiving")
    options=json.loads(query('SELECT options FROM jobs WHERE id=?',(jid,),True)['options'])
    if options.get('region'):
        from local_edit import compose
        original=query('SELECT path FROM assets WHERE id=?',(options['source_asset_id'],),True)
        source=compose(original['path'],source,options['region'],DATA/'jobs'/jid/'edited.png')
    if job_cancelled(jid):return
    kind='局部重绘' if options.get('region') or options.get('regions') else '速改' if options.get('quick_edit') else '生成作品'
    result, _ = store_image_path(source,f"{kind}-{jid[:8]}.png",'generated',jid)
    with db() as connection:
        parent=connection.execute('SELECT * FROM jobs WHERE id=?',(jid,)).fetchone()
        if not parent or parent['status']=='cancelled':return
        connection.execute("UPDATE jobs SET status='succeeded',outputs=?,finished=?,error='' WHERE id=?", (json.dumps([result['id']]), now(), jid))
        connection.execute("UPDATE attempts SET status='succeeded',finished=?,error='' WHERE job_id=? AND number=? AND status IN ('running','failed')", (now(), jid, parent['attempt']))
        enqueue_after_upscale(sys.modules[__name__],connection,dict(parent),result)
        pipeline_workflow.on_job_succeeded(sys.modules[__name__], connection, jid, result)
    WAKE.set()
    return result


def record_polished_prompt(jid,event):
    captured=extract_polished_prompt(event)
    if not captured:return
    text,source=captured
    write("UPDATE jobs SET polished_prompt=?,polish_source=? WHERE id=? AND (polish_source!='tool_arguments' OR ?='tool_arguments')",(text,source,jid,source))
    write("UPDATE attempts SET polished_prompt=?,polish_source=? WHERE job_id=? AND status='running' AND (polish_source!='tool_arguments' OR ?='tool_arguments')",(text,source,jid,source))


async def run_job(jid):
    j = query("SELECT * FROM jobs WHERE id=?", (jid,), True)
    options = json.loads(j["options"])
    if options.get('regions'):
        from region_workflow import run
        await run(sys.modules[__name__],jid)
        return
    if options.get('stitch'):
        from upscale_workflow import run
        await run(sys.modules[__name__],jid)
        return
    if options.get('generation'):
        await generation_runtime.run_job(sys.modules[__name__], jid)
        return
    model, effort = options.get("model", MODEL), options.get("effort", EFFORT)
    directory = DATA / "jobs" / jid
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    # A private worker directory prevents project instructions and other jobs' artifacts entering context.
    (directory / "AGENTS.md").write_text("This is an isolated image worker workspace. Follow only the current request. Do not inspect other jobs or account credentials.\n", encoding="utf-8")
    try:
        local=None
        if options.get('region'):
            from local_edit import prepare
            original=query('SELECT path FROM assets WHERE id=?',(options['source_asset_id'],),True)
            local=await asyncio.to_thread(prepare,original['path'],directory,options['region'],j['prompt'])
        for attempt in range(1, j["max_attempts"] + 1):
            if job_cancelled(jid):
                return
            output = directory / "output.png"
            output.unlink(missing_ok=True)
            if options.get('polish'):write("UPDATE jobs SET polished_prompt='',polish_source='' WHERE id=?",(jid,))
            write("UPDATE jobs SET status='running',attempt=?,error='',stage='sending',stage_source='server',stage_updated=? WHERE id=? AND status!='cancelled'", (attempt, now(), jid))
            write("INSERT INTO attempts(job_id,number,status,started) VALUES (?,?,'running',?)", (jid, attempt, now()))
            args = [CODEX_BIN, "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--sandbox", "workspace-write", "-C", str(directory), "-m", model, "-c", f'model_reasoning_effort="{effort}"', "-c", 'cli_auth_credentials_store="file"', "--enable", "image_generation"]
            references=local[1] if local else [Path(asset['path']) for aid in json.loads(j['refs']) if (asset:=query('SELECT * FROM assets WHERE id=?',(aid,),True))]
            for index, path in enumerate(references):
                ref = directory / f"reference-{index + 1}.png"
                shutil.copyfile(path, ref)
                args += ["-i", str(ref)]
            args += ["-"]
            request={**j,'prompt':local[0],'refs':json.dumps(['crop','original','selection'])} if local else j
            instruction = make_instruction(request, directory)
            (directory / "request.json").write_text(json.dumps({"job_id":jid,"kind":"local_edit" if local else "image","expected_size":local[2] if local else None,"model": model, "effort": effort, "prompt": j["prompt"], "refs": json.loads(j["refs"]), "options": options, "worker_instruction": instruction}, ensure_ascii=False, indent=2), encoding="utf-8")
            error = ""
            final_text = ""
            try:
                write("UPDATE jobs SET stage='call_wait',stage_updated=? WHERE id=? AND status='running'", (now(),jid))
                async with cli_slot(jid,"普通生图") as process_key:
                    set_job_stage(jid,"sending")
                    job_codex_home = codex_accounts.home_for_options(sys.modules[__name__], options)
                    p = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=codex_env(job_codex_home), start_new_session=os.name != "nt", limit=16 * 1024 * 1024)
                    PROCESSES[process_key] = p
                    p.stdin.write(instruction.encode())
                    await p.stdin.drain()
                    p.stdin.close()
                    async def consume():
                        nonlocal final_text, error
                        with (directory / "events.jsonl").open("a", encoding="utf-8") as log:
                            log.write(json.dumps({"studio_attempt": attempt, "time": now()}) + "\n")
                            while line := await p.stdout.readline():
                                text = line.decode(errors="replace")
                                log.write(text)
                                log.flush()
                                try:
                                    event = json.loads(text)
                                    if options.get('polish') and not local:record_polished_prompt(jid,event)
                                    transition = stage_from_event(event)
                                    if transition: set_job_stage(jid, *transition)
                                    if event.get("type") == "thread.started":
                                        write("UPDATE jobs SET thread_id=? WHERE id=?", (event.get("thread_id", ""), jid))
                                    item = event.get("item", {})
                                    if item.get("type") == "agent_message" and not re.fullmatch(r"\[STUDIO_STAGE:[a-z_]+\]",item.get("text", "").strip()):
                                        final_text = item.get("text", "")[-6000:]
                                    if event.get("type") in ("error", "turn.failed"):
                                        error = str(event.get("message") or event.get("error") or text)[-2000:]
                                except (ValueError, AttributeError):
                                    pass
                            await p.wait()
                    await asyncio.wait_for(consume(), timeout=900)
                if job_cancelled(jid):
                    return
                if p.returncode != 0:
                    error = error or final_text or f"Codex 退出，状态码 {p.returncode}，请查看任务日志。"
                generated = find_generated_image(jid, directory)
                if not generated:
                    error = error or final_text or "Codex 没有返回图片。请确认当前 CLI / 账号可使用内置生图工具。"
                if not error:
                    await asyncio.to_thread(record_generated_image, jid, generated)
                    return
            except asyncio.TimeoutError:
                error = "单次生成超过 15 分钟，已终止后台进程。"
            except (OSError, HTTPException, RuntimeError) as exc:
                error = str(getattr(exc, "detail", exc))[-2000:]
            finally:
                if p := PROCESSES.pop(jid, None):
                    await stop_process(p)
            if job_cancelled(jid):
                return
            write("UPDATE attempts SET status='failed',error=?,finished=? WHERE job_id=? AND number=? AND status='running'", (error, now(), jid, attempt))
            # Permanent authentication, capability and policy failures should not consume repeated attempts.
            permanent = authentication_status_error(error) or bool(re.search(r"not (?:available|supported)|unavailable|no.*image.*tool|unauthorized|authentication|登录|工具不可用|不支持|not logged|usage limit|quota|moderation|policy", error, re.I))
            if attempt >= j["max_attempts"] or permanent:
                write("UPDATE jobs SET status='failed',error=?,finished=? WHERE id=? AND status!='cancelled'", (error, now(), jid))
                return
            write("UPDATE jobs SET status='retrying',error=? WHERE id=? AND status!='cancelled'", (error, jid))
            for _ in range(min(60, 5 * 2 ** (attempt - 1))):
                if job_cancelled(jid):
                    return
                await asyncio.sleep(1)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        write("UPDATE jobs SET status='failed',error=?,finished=? WHERE id=? AND status!='cancelled'", (f"任务执行异常：{type(exc).__name__}: {exc}"[:2000], now(), jid))
    finally:
        if p := PROCESSES.pop(jid, None):
            await stop_process(p)
        for reference in directory.glob("reference-*.png"):
            reference.unlink(missing_ok=True)
        final = query("SELECT status FROM jobs WHERE id=?", (jid,), True)
        if final and final["status"] == "succeeded":
            (directory / "output.png").unlink(missing_ok=True)
        if job_cancelled(jid):
            write("UPDATE attempts SET status='cancelled',finished=? WHERE job_id=? AND status='running'", (now(), jid))
        WAKE.set()


generation_runtime.register(app, sys.modules[__name__])
image_provider.register(app, sys.modules[__name__])
provider_profiles.register(app, sys.modules[__name__])
codex_accounts.register(app, sys.modules[__name__])
text_provider.register(app, sys.modules[__name__])
library_tree.register(app, sys.modules[__name__])
pipeline_workflow.register(app, sys.modules[__name__])
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


@app.api_route("/sw.js", methods=["GET", "HEAD"])
def service_worker():
    return FileResponse(ROOT / "static" / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


@app.api_route("/downloads/image-studio.apk", methods=["GET", "HEAD"])
def android_download():
    package = ROOT / "downloads" / "image-studio.apk"
    if not package.is_file():
        raise HTTPException(404, "Android 安装包尚未部署")
    return FileResponse(package, media_type="application/vnd.android.package-archive", filename="image-studio.apk", headers={"Cache-Control": "no-cache"})


@app.api_route("/", methods=["GET", "HEAD"])
def index(request: Request):
    shell = workspace_shell.build(ROOT / "static")
    return shell.html.response(request, **{"Cache-Control": "no-cache", "X-Studio-Shell-Version": shell.version})


@app.api_route("/studio-shell/{version}.{kind}", methods=["GET", "HEAD"])
def shell_asset(version: str, kind: str, request: Request):
    shell = workspace_shell.build(ROOT / "static")
    if version != shell.version or kind not in shell.assets:
        raise HTTPException(404, "界面版本已更新")
    return shell.assets[kind].response(request, **{
        "Cache-Control": "public, max-age=31536000, immutable", "X-Studio-Shell-Version": version,
    })


from upscale_api import register as register_upscale_routes
register_upscale_routes(app,sys.modules[__name__])
from interaction_api import register as register_interaction_routes
register_interaction_routes(app,sys.modules[__name__])
account_profile.register(app,sys.modules[__name__])
