"""Multi-account Codex CLI subscription storage with zero-disruption legacy adoption.

Guarantees:
- The existing `$STUDIO_DATA/codex` directory is NEVER moved, copied or modified on upgrade.
  It is adopted in-place as the built-in `default` subscription account (`home_rel = 'codex'`).
- Additional Codex subscription accounts live in isolated `$STUDIO_DATA/codex-accounts/<id>`
  directories (mode 0700), each with its own `config.toml`, `auth.json` and `generated_images/`.
- Every submitted subscription job freezes its `subscription_id` in `options.generation.image_backend`
  so concurrent tasks and rerolls always run against the exact account chosen at submission time.
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import time
import uuid
from pathlib import Path

from fastapi import Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

DEFAULT_ACCOUNT_ID = 'default'
DEFAULT_ACCOUNT_NAME = 'ChatGPT 订阅（默认）'
DEFAULT_CONFIG_TOML = (
    'model = "gpt-6.1-sol"\n'
    'model_reasoning_effort = "xhigh"\n'
    'cli_auth_credentials_store = "file"\n'
    '[features]\n'
    'image_generation = true\n'
)


def _ensure_home_dir(path: Path) -> Path:
    """Create a private CODEX_HOME directory with a baseline config.toml if absent."""
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    config = path / 'config.toml'
    if not config.exists():
        config.write_text(DEFAULT_CONFIG_TOML, encoding='utf-8')
        try:
            os.chmod(config, 0o600)
        except OSError:
            pass
    return path


def _safe_home_path(data_dir: Path, home_rel: str) -> Path:
    """Resolve `home_rel` safely within `data_dir` (prevents path traversal)."""
    root = Path(data_dir).resolve()
    candidate = (root / home_rel).resolve()
    if candidate != root and not candidate.is_relative_to(root):
        raise ValueError('无效的订阅账号目录')
    return candidate


def _decode_jwt_claims(token: str) -> dict:
    """Best-effort decode of JWT payload claims for non-sensitive display metadata only."""
    try:
        parts = token.split('.')
        if len(parts) < 2:
            return {}
        payload = parts[1] + '=' * (-len(parts[1]) % 4)
        data = json.loads(base64.urlsafe_b64decode(payload))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _mask_email(email: str) -> str:
    email = email.strip()
    if '@' not in email:
        return ''
    local, domain = email.split('@', 1)
    if len(local) <= 2:
        masked = local[:1] + '***'
    else:
        masked = local[:2] + '***' + local[-1:]
    return f'{masked}@{domain}'


def inspect_auth(codex_home: Path) -> dict:
    """Inspect `auth.json` inside `codex_home` without exposing any secret tokens."""
    auth_file = codex_home / 'auth.json'
    if not auth_file.is_file():
        return {'authenticated': False, 'expired': False, 'account_hint': '', 'auth_updated': None}
    try:
        stat = auth_file.stat()
        raw = json.loads(auth_file.read_text(encoding='utf-8'))
        tokens = raw.get('tokens') if isinstance(raw, dict) else None
        if not isinstance(tokens, dict):
            return {'authenticated': False, 'expired': False, 'account_hint': '', 'auth_updated': stat.st_mtime}
        access = tokens.get('access_token') or ''
        refresh = tokens.get('refresh_token') or ''
        id_token = tokens.get('id_token') or ''
        account_id = str(tokens.get('account_id') or '')
        if not (isinstance(access, str) and access.strip()):
            return {'authenticated': False, 'expired': False, 'account_hint': '', 'auth_updated': stat.st_mtime}
        claims = _decode_jwt_claims(access)
        id_claims = _decode_jwt_claims(id_token) if isinstance(id_token, str) and id_token else {}
        exp = claims.get('exp')
        expired = isinstance(exp, (int, float)) and exp < time.time() - 30 and not bool(refresh)
        profile_claims = claims.get('https://api.openai.com/profile') or {}
        auth_claims = claims.get('https://api.openai.com/auth') or {}
        email = (
            (profile_claims.get('email') if isinstance(profile_claims, dict) else None)
            or id_claims.get('email')
            or claims.get('email')
            or ''
        )
        plan = (auth_claims.get('chatgpt_plan_type') if isinstance(auth_claims, dict) else '') or ''
        bits = []
        if isinstance(email, str) and email:
            bits.append(_mask_email(email))
        elif account_id:
            bits.append('账号 …' + account_id[-6:])
        if isinstance(plan, str) and plan:
            bits.append(plan.capitalize())
        return {
            'authenticated': not expired,
            'expired': bool(expired),
            'account_hint': ' · '.join(bits),
            'auth_updated': stat.st_mtime,
        }
    except (OSError, ValueError, TypeError):
        return {'authenticated': False, 'expired': False, 'account_hint': '', 'auth_updated': None}


def initialize(conn, data_dir: Path):
    """Create `codex_accounts` table and adopt existing `$STUDIO_DATA/codex` in place."""
    conn.execute('''CREATE TABLE IF NOT EXISTS codex_accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        home_rel TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 0,
        created REAL NOT NULL,
        updated REAL NOT NULL
    )''')
    conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS codex_accounts_active ON codex_accounts(active) WHERE active=1')
    now = time.time()
    has_active = conn.execute('SELECT 1 FROM codex_accounts WHERE active=1').fetchone()
    conn.execute(
        '''INSERT OR IGNORE INTO codex_accounts(id, name, home_rel, active, created, updated)
           VALUES (?, ?, 'codex', ?, ?, ?)''',
        (DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_NAME, 0 if has_active else 1, now, now),
    )
    if not conn.execute('SELECT 1 FROM codex_accounts WHERE active=1').fetchone():
        conn.execute('UPDATE codex_accounts SET active=1 WHERE id=?', (DEFAULT_ACCOUNT_ID,))
    # Touch default home directory only to ensure config.toml exists (never overwrites existing files).
    _ensure_home_dir(Path(data_dir) / 'codex')


def _serialize(studio, row) -> dict:
    home = _safe_home_path(studio.DATA, row['home_rel'])
    auth = inspect_auth(home)
    return {
        'id': row['id'],
        'name': row['name'],
        'is_default_home': row['id'] == DEFAULT_ACCOUNT_ID,
        'active': bool(row['active']),
        'created': row['created'],
        'updated': row['updated'],
        **auth,
    }


def catalog(studio) -> list[dict]:
    """Return all configured Codex subscription accounts with live redacted auth status."""
    rows = studio.query('SELECT * FROM codex_accounts ORDER BY (id=?) DESC, created ASC, id ASC', (DEFAULT_ACCOUNT_ID,))
    return [_serialize(studio, row) for row in rows]


def active_account(studio) -> dict:
    """Return the active Codex account row (falls back to `default`)."""
    row = studio.query('SELECT * FROM codex_accounts WHERE active=1', one=True)
    if not row:
        row = studio.query('SELECT * FROM codex_accounts WHERE id=?', (DEFAULT_ACCOUNT_ID,), one=True)
    if not row:
        return {'id': DEFAULT_ACCOUNT_ID, 'name': DEFAULT_ACCOUNT_NAME, 'home_rel': 'codex', 'active': 1}
    return row


def get_account(studio, account_id: str | None = None) -> dict | None:
    if not account_id:
        return active_account(studio)
    return studio.query('SELECT * FROM codex_accounts WHERE id=?', (account_id,), one=True)


def home_for(studio, account_id: str | None = None, *, strict: bool = False) -> Path:
    """Resolve the filesystem CODEX_HOME for `account_id` (or the active account)."""
    row = get_account(studio, account_id)
    if not row:
        if strict:
            raise HTTPException(404, '所选订阅账号不存在')
        return Path(studio.CODEX_HOME)
    if row['id'] == DEFAULT_ACCOUNT_ID:
        # Honor `studio.CODEX_HOME` directly so tests overriding it keep working.
        return Path(studio.CODEX_HOME)
    path = _safe_home_path(studio.DATA, row['home_rel'])
    return _ensure_home_dir(path)


def home_for_options(studio, options: dict | None) -> Path:
    """Resolve the frozen CODEX_HOME for a job's options dict (safe fallback for legacy jobs)."""
    sub_id = None
    if isinstance(options, dict):
        gen = options.get('generation')
        if isinstance(gen, dict):
            backend = gen.get('image_backend')
            if isinstance(backend, dict) and isinstance(backend.get('subscription_id'), str):
                sub_id = backend['subscription_id']
    if not sub_id:
        # Legacy jobs created before multi-account support always ran on the original CODEX_HOME.
        return Path(studio.CODEX_HOME)
    return home_for(studio, sub_id, strict=False)


def all_homes(studio) -> list[Path]:
    """Return all known CODEX_HOME directories (used for storage accounting and cleanup)."""
    homes = [Path(studio.CODEX_HOME)]
    seen = {homes[0].resolve()}
    try:
        rows = studio.query('SELECT id, home_rel FROM codex_accounts')
    except Exception:
        rows = []
    for row in rows:
        try:
            path = Path(studio.CODEX_HOME) if row['id'] == DEFAULT_ACCOUNT_ID else _safe_home_path(studio.DATA, row['home_rel'])
            resolved = path.resolve()
            if resolved not in seen:
                seen.add(resolved)
                homes.append(path)
        except ValueError:
            continue
    return homes


def _clean_name(raw: str) -> str:
    name = raw.strip() if isinstance(raw, str) else ''
    if not 1 <= len(name) <= 60:
        raise HTTPException(400, '请填写 1 至 60 字符的订阅账号名称')
    return name


class AccountCreateInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)


class AccountPatchInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)


def create_account(studio, name: str) -> dict:
    label = _clean_name(name)
    ident = 'sub-' + uuid.uuid4().hex[:12]
    home_rel = f'codex-accounts/{ident}'
    _ensure_home_dir(_safe_home_path(studio.DATA, home_rel))
    now = time.time()
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        conn.execute(
            'INSERT INTO codex_accounts(id, name, home_rel, active, created, updated) VALUES (?, ?, ?, 0, ?, ?)',
            (ident, label, home_rel, now, now),
        )
        row = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
    return _serialize(studio, dict(row))


def rename_account(studio, ident: str, name: str) -> dict:
    label = _clean_name(name)
    now = time.time()
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
        if not row:
            raise HTTPException(404, '订阅账号不存在')
        conn.execute('UPDATE codex_accounts SET name=?, updated=? WHERE id=?', (label, now, ident))
        updated = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
    return _serialize(studio, dict(updated))


def select_account(studio, ident: str) -> dict:
    """Activate `ident` and switch the default image source to this Codex subscription."""
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
        if not row:
            raise HTTPException(404, '订阅账号不存在')
        conn.execute('UPDATE codex_accounts SET active=0 WHERE active=1')
        conn.execute('UPDATE codex_accounts SET active=1, updated=? WHERE id=?', (time.time(), ident))
        # Also switch global image_backend to this subscription account.
        srow = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
        backend = json.loads(srow[0]) if srow else {}
        backend.update(source='subscription', subscription_id=ident, profile_id=None, api_model=None)
        conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend', ?)", (json.dumps(backend),))
        updated = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
    return _serialize(studio, dict(updated))


def logout_account(studio, ident: str) -> dict:
    """Clear auth credentials for a single Codex subscription account."""
    row = get_account(studio, ident)
    if not row:
        raise HTTPException(404, '订阅账号不存在')
    home = home_for(studio, ident, strict=True)
    auth_file = home / 'auth.json'
    auth_file.unlink(missing_ok=True)
    return _serialize(studio, row)


def delete_account(studio, ident: str):
    """Remove an added Codex subscription account and its isolated directory."""
    if ident == DEFAULT_ACCOUNT_ID:
        raise HTTPException(400, '内置默认订阅账号不可移除，如需切换登录请使用「登出」或「重新授权」')
    with studio.db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM codex_accounts WHERE id=?', (ident,)).fetchone()
        if not row:
            raise HTTPException(404, '订阅账号不存在')
        was_active = bool(row['active'])
        home_rel = row['home_rel']
        conn.execute('DELETE FROM codex_accounts WHERE id=?', (ident,))
        if was_active:
            conn.execute('UPDATE codex_accounts SET active=1, updated=? WHERE id=?', (time.time(), DEFAULT_ACCOUNT_ID))
        srow = conn.execute("SELECT value FROM settings WHERE key='image_backend'").fetchone()
        if srow:
            backend = json.loads(srow[0])
            if backend.get('subscription_id') == ident:
                backend['subscription_id'] = DEFAULT_ACCOUNT_ID
                conn.execute("INSERT OR REPLACE INTO settings VALUES ('image_backend', ?)", (json.dumps(backend),))
    # Clean up the isolated directory outside the DB lock (never touches `codex`).
    if re.fullmatch(r'codex-accounts/sub-[a-f0-9]{12}', home_rel):
        target = _safe_home_path(studio.DATA, home_rel)
        shutil.rmtree(target, ignore_errors=True)
        studio.STORAGE.invalidate()


def register(app, studio):
    """Register REST endpoints for managing multiple Codex subscription accounts."""
    base = '/api/settings/codex-accounts'

    def reply(value):
        return JSONResponse(value, headers={'Cache-Control': 'no-store'})

    @app.get(base)
    def list_accounts(session=Depends(studio.require_user)):
        return reply({'items': catalog(studio)})

    @app.post(base)
    def add_account(body: AccountCreateInput, session=Depends(studio.require_user)):
        return reply(create_account(studio, body.name))

    @app.patch(base + '/{ident}')
    def edit_account(ident: str, body: AccountPatchInput, session=Depends(studio.require_user)):
        return reply(rename_account(studio, ident, body.name))

    @app.post(base + '/{ident}/select')
    def activate_account(ident: str, session=Depends(studio.require_user)):
        return reply(select_account(studio, ident))

    @app.post(base + '/{ident}/logout')
    def sign_out_account(ident: str, session=Depends(studio.require_user)):
        return reply(logout_account(studio, ident))

    @app.delete(base + '/{ident}')
    def remove_account(ident: str, session=Depends(studio.require_user)):
        delete_account(studio, ident)
        return reply({'ok': True})
