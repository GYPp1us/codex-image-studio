"""Named provider configurations. Credentials are read only for the selected destination."""
import json
import re
import uuid
from dataclasses import asdict
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse

import image_provider
import text_provider


def initialize(conn):
    if not conn.in_transaction:
        conn.execute('BEGIN IMMEDIATE')
    conn.execute('''CREATE TABLE IF NOT EXISTS provider_profiles (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
        config TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 0)''')
    conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS provider_active ON provider_profiles(kind) WHERE active=1')
    for kind in ('image', 'text'):
        key = kind + '_api'
        row = conn.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
        if row:
            if json.loads(row[0]):
                conn.execute('INSERT INTO provider_profiles(id,kind,name,config,active) VALUES(?,?,?,?,1)',
                             ('legacy-' + kind, kind, '原有图片 API' if kind == 'image' else '原有语言模型', row[0]))
            conn.execute('DELETE FROM settings WHERE key=?', (key,))


def profile(studio, kind, ident=None, *, destination=None):
    if not hasattr(studio, 'provider_profiles'):
        data = studio.setting(kind + '_api', None)
        return build(kind, data) if data else None
    if ident:
        rows = studio.query('SELECT * FROM provider_profiles WHERE kind=? AND id=?', (kind, ident))
    elif destination:
        rows = studio.query('SELECT * FROM provider_profiles WHERE kind=? ORDER BY (id=?) DESC,active DESC,id',
                            (kind, 'legacy-' + kind))
    else:
        rows = studio.query('SELECT * FROM provider_profiles WHERE kind=? AND active=1', (kind,))
    for row in rows:
        value = build(kind, json.loads(row['config']), row['id'], row['name'])
        if not destination or value.destination == destination:
            return value
    return None


def _inherited_key(studio, body):
    source_id = body.get('inherit_from')
    if not isinstance(source_id, str) or not source_id.strip():
        return None
    if not hasattr(studio, 'provider_profiles'):
        return None
    row = studio.query('SELECT config FROM provider_profiles WHERE id=?', (source_id.strip(),), True)
    if not row:
        raise HTTPException(400, '用于复用密钥的源渠道不存在')
    source_cfg = json.loads(row['config'])
    source_host = (urlsplit(source_cfg.get('base_url', '')).hostname or '').lower()
    target_host = (urlsplit((body.get('base_url') or '').strip()).hostname or '').lower()
    if not source_host or source_host != target_host:
        raise HTTPException(400, '复用密钥仅限同一域名下的渠道；更换域名请重新填写 API 密钥')
    return source_cfg.get('api_key') or None


def build(kind, config, ident='', name=''):
    cls = image_provider.Channel if kind == 'image' else text_provider.TextProvider
    allowed = {f.name for f in cls.__dataclass_fields__.values()} - {'profile_id', 'name'}
    filtered = {k: v for k, v in (config or {}).items() if k in allowed}
    return cls(**filtered, profile_id=ident, name=name)


def visible(row):
    data = json.loads(row['config'])
    data.pop('api_key', None)
    if row['kind'] == 'image':
        channel = build('image', {**data, 'api_key': ''}, row['id'], row['name'])
        data.update(channel.options())
    return dict(id=row['id'], kind=row['kind'], name=row['name'], active=bool(row['active']),
                revision=row['revision'], configured=True, **data)


def catalog(studio):
    if not hasattr(studio, 'provider_profiles'):
        return []
    return [visible(row) for row in studio.query('SELECT * FROM provider_profiles ORDER BY rowid')]


def redact_preferences(studio, preferences):
    """Scrub credentials accidentally pasted into user-authored prompt text."""
    keys = {json.loads(row['config']).get('api_key') for row in studio.query('SELECT config FROM provider_profiles')}
    keys.discard(None)
    keys.discard('')

    def scrub(value):
        if isinstance(value, dict):
            return {k: scrub(v) for k, v in value.items()}
        if isinstance(value, list):
            return [scrub(v) for v in value]
        if isinstance(value, str):
            for key in keys:
                if len(key) >= 8:
                    value = value.replace(key, '[已脱敏]')
                elif value == key:
                    value = '[已脱敏]'
            value = re.sub(r'(?<![\w-])(?:sk-(?:proj-)?[a-zA-Z0-9_-]{24,}|AIza[\w-]{35})(?![\w-])', '[已脱敏]', value)
        return value

    return scrub(preferences)


def validate(kind, body, current, *, inherited_key=None):
    if kind not in ('image', 'text'):
        raise HTTPException(404, '渠道类型不存在')
    name = body.get('name', '')
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
        raise HTTPException(400, '请填写 1 至 60 字符的档位名称')
    try:
        value = (
            image_provider.parse_channel(body, current, inherited_key=inherited_key)
            if kind == 'image'
            else text_provider.parse(body, current, inherited_key=inherited_key)
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    return name.strip(), value


def save(studio, kind, ident, name, value, revision=None):
    config = asdict(value)
    for key in ('profile_id', 'name'):
        config.pop(key, None)
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if ident is None:
            ident = uuid.uuid4().hex
            active = not conn.execute('SELECT 1 FROM provider_profiles WHERE kind=? AND active=1', (kind,)).fetchone()
            conn.execute('INSERT INTO provider_profiles(id,kind,name,config,active) VALUES(?,?,?,?,?)',
                         (ident, kind, name, json.dumps(config), active))
        else:
            row = conn.execute('SELECT revision FROM provider_profiles WHERE kind=? AND id=?', (kind, ident)).fetchone()
            if not row:
                raise HTTPException(404, '档位已移除，请刷新')
            if revision is not None and revision != row[0]:
                raise HTTPException(409, '档位已在其他窗口更改，请重新打开后编辑')
            conn.execute('UPDATE provider_profiles SET name=?,config=?,revision=revision+1 WHERE id=?',
                         (name, json.dumps(config), ident))
        if kind == 'text' and config.get('enabled', True):
            srow = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
            if srow:
                backend = json.loads(srow[0])
                if backend.get('transport') == 'cli':
                    backend['transport'] = 'images'
                    conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend',?)", (json.dumps(backend),))
        return visible(conn.execute('SELECT * FROM provider_profiles WHERE id=?', (ident,)).fetchone())


def remove(studio, kind, ident):
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        previous = conn.execute('SELECT active FROM provider_profiles WHERE id=? AND kind=?', (ident, kind)).fetchone()
        if not previous:
            raise HTTPException(404, '档位已移除')
        conn.execute('DELETE FROM provider_profiles WHERE id=?', (ident,))
        if kind == 'image':
            row = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
            backend = json.loads(row[0]) if row else {}
            if backend.get('profile_id') == ident or (previous[0] and not backend.get('profile_id')):
                backend.update(source='subscription', profile_id=None, api_model=None)
                conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend',?)", (json.dumps(backend),))


async def test_profile(studio, kind, body):
    current = profile(studio, kind, body['id']) if isinstance(body.get('id'), str) and body['id'] else None
    inherited = _inherited_key(studio, body) if not (body.get('api_key') or '').strip() else None
    _, value = validate(kind, body, current, inherited_key=inherited)
    if kind == 'image':
        return await (image_provider.sample(value) if body.get('sample') is True else image_provider.probe(value))
    return await text_provider.probe(value)


def register(app, studio):
    base = '/api/settings/providers'

    def reply(value):
        return JSONResponse(value, headers={'Cache-Control': 'no-store'})

    @app.get(base)
    def listing(session=Depends(studio.require_user)):
        return reply({'items': catalog(studio)})

    @app.post(base + '/{kind}')
    async def create(kind: str, request: Request, session=Depends(studio.require_user)):
        body = await image_provider.read_config(request)
        inherited = _inherited_key(studio, body) if not (body.get('api_key') or '').strip() else None
        name, value = validate(kind, body, None, inherited_key=inherited)
        return reply(save(studio, kind, None, name, value))

    @app.put(base + '/{kind}/{ident}')
    async def edit(kind: str, ident: str, request: Request, session=Depends(studio.require_user)):
        body = await image_provider.read_config(request)
        inherited = _inherited_key(studio, body) if not (body.get('api_key') or '').strip() else None
        name, value = validate(kind, body, profile(studio, kind, ident), inherited_key=inherited)
        return reply(save(studio, kind, ident, name, value, body.get('revision')))

    @app.post(base + '/{kind}/test')
    async def test(kind: str, request: Request, session=Depends(studio.require_user)):
        body = await image_provider.read_config(request)
        return reply(await test_profile(studio, kind, body))

    @app.post(base + '/{kind}/{ident}/select')
    def select(kind: str, ident: str, session=Depends(studio.require_user)):
        with studio.db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute('SELECT config FROM provider_profiles WHERE kind=? AND id=?', (kind, ident)).fetchone()
            if not row:
                raise HTTPException(404, '档位已移除，请刷新')
            conn.execute('UPDATE provider_profiles SET active=0 WHERE kind=? AND active=1', (kind,))
            conn.execute('UPDATE provider_profiles SET active=1 WHERE id=?', (ident,))
            if kind == 'image':
                cfg = json.loads(row[0])
                srow = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
                backend = json.loads(srow[0]) if srow else {}
                backend.update(source='api', profile_id=ident, api_model=cfg.get('model'))
                if backend.get('transport') == 'cli':
                    backend['transport'] = 'images'
                conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend',?)", (json.dumps(backend),))
            elif kind == 'text':
                cfg = json.loads(row[0])
                if cfg.get('enabled', True):
                    srow = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
                    if srow:
                        backend = json.loads(srow[0])
                        if backend.get('transport') == 'cli':
                            backend['transport'] = 'images'
                            conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend',?)", (json.dumps(backend),))
        return reply({'ok': True})

    @app.delete(base + '/{kind}/{ident}')
    def delete(kind: str, ident: str, session=Depends(studio.require_user)):
        remove(studio, kind, ident)
        return reply({'ok': True})
