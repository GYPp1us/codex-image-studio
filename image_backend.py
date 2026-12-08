from __future__ import annotations

import asyncio
import base64
import binascii
import inspect
import io
import json
import math
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import httpx
from PIL import Image, UnidentifiedImageError
from image_provider import Channel, authorization, public_target
import outbound_proxy

BASE = 'https://chatgpt.com/backend-api/codex/'
MAX_IMAGE = 64 * 1024 * 1024
MAX_RESPONSE = 96 * 1024 * 1024
MAX_EVENT = 90 * 1024 * 1024
MAX_REFERENCE_COUNT = 5
MAX_REFERENCE_BYTES = 64 * 1024 * 1024
MAX_PIXELS = 40_000_000
MAX_DIMENSION = 16384

DATA_URL_RE = re.compile(r'data:image/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)')
MD_IMAGE_URL_RE = re.compile(r'!\[[^\]]*\]\((https://[^)\s]+)\)')


class BackendError(Exception):
    def __init__(
        self,
        code: str,
        *,
        safe_fallback: bool = False,
        ambiguous: bool = False,
        retryable: bool = False,
        detail: str = '',
        http_status: int | None = None,
        request_id: str = '',
    ):
        super().__init__(code)
        self.code = code
        self.safe_fallback = safe_fallback
        self.ambiguous = ambiguous
        self.retryable = retryable
        self.detail = detail
        self.http_status = http_status
        self.request_id = request_id


@dataclass(frozen=True)
class ImageRequest:
    prompt: str
    image_model: str = 'gpt-image-2'
    size: str | None = 'auto'
    quality: str | None = 'auto'
    background: str | None = 'auto'
    reference_paths: tuple = ()
    transport: str = 'images'
    response_model: str | None = None
    effort: str | None = None
    partial_images: int = 2
    aspect_ratio: str = 'auto'
    resolution: str = 'auto'


@dataclass
class BackendResult:
    output_path: Path
    requested: dict = field(default_factory=dict)
    provider_reported: dict = field(default_factory=dict)
    actual_image: dict = field(default_factory=dict)
    usage: dict = field(default_factory=dict)
    ids: dict = field(default_factory=dict)
    revised_prompt: str | None = None


@dataclass
class PolishResult:
    text: str
    requested: dict = field(default_factory=dict)
    provider_reported: dict = field(default_factory=dict)
    usage: dict = field(default_factory=dict)
    ids: dict = field(default_factory=dict)


def _error(code, **kwargs):
    return BackendError(code, **kwargs)


def _deep_merge(target: dict, extra: dict) -> dict:
    merged = dict(target)
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = _deep_merge(merged[k], v)
        else:
            merged[k] = v
    return merged


def _image(raw: bytes):
    if not raw or len(raw) > MAX_IMAGE:
        raise _error('invalid_image', ambiguous=True)
    try:
        with Image.open(io.BytesIO(raw)) as im:
            fmt, width, height = im.format, im.width, im.height
            if fmt not in ('PNG', 'JPEG', 'WEBP') or min(width, height) < 1 or max(width, height) > MAX_DIMENSION or width * height > MAX_PIXELS:
                raise ValueError()
            im.verify()
        with Image.open(io.BytesIO(raw)) as im:
            im.load()
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError, SyntaxError):
        raise _error('invalid_image', ambiguous=True) from None
    return {'width': width, 'height': height, 'format': fmt.lower(), 'bytes': len(raw)}


def _decode(value):
    if not isinstance(value, str):
        raise _error('invalid_image', ambiguous=True)
    cleaned = re.sub(r'\s+', '', value)
    if len(cleaned) > (MAX_IMAGE * 4 // 3 + 8):
        raise _error('invalid_image', ambiguous=True)
    try:
        raw = base64.b64decode(cleaned, validate=True)
    except (ValueError, binascii.Error):
        raise _error('invalid_image', ambiguous=True) from None
    return raw, _image(raw)


def _reference_files(paths, max_count=MAX_REFERENCE_COUNT):
    if len(paths) > max_count:
        raise _error('too_many_references', safe_fallback=True)
    result, total = [], 0
    for path in paths:
        try:
            with open(path, 'rb') as f:
                raw = f.read(MAX_REFERENCE_BYTES + 1)
        except (OSError, ValueError):
            raise _error('reference_unreadable', safe_fallback=True) from None
        total += len(raw)
        if total > MAX_REFERENCE_BYTES:
            raise _error('references_too_large', safe_fallback=True)
        try:
            meta = _image(raw)
        except BackendError:
            raise _error('invalid_reference', safe_fallback=True) from None
        mime = {'png': 'image/png', 'jpeg': 'image/jpeg', 'webp': 'image/webp'}[meta['format']]
        result.append((raw, mime, meta['format']))
    return result


def _refs(paths, max_count=MAX_REFERENCE_COUNT):
    return ['data:' + mime + ';base64,' + base64.b64encode(raw).decode('ascii')
            for raw, mime, _ in _reference_files(paths, max_count=max_count)]


def _auth(home):
    try:
        path = Path(home) / 'auth.json'
        with path.open('rb') as f:
            content = f.read(1024 * 1024 + 1)
        if len(content) > 1024 * 1024:
            raise ValueError()
        data = json.loads(content)
        tokens = data['tokens']
        token = tokens['access_token']
        account = tokens.get('account_id')
        if not isinstance(token, str) or not token or len(token) > 32768 or any(ord(c) < 33 or ord(c) > 126 for c in token):
            raise ValueError()
        parts = token.split('.')
        if len(parts) != 3:
            raise ValueError()
        payload = json.loads(base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4)))
        if not isinstance(payload, dict):
            raise ValueError()
        exp = payload.get('exp')
        if not isinstance(exp, (int, float)) or isinstance(exp, bool) or not math.isfinite(exp) or exp <= time.time():
            raise ValueError()
        claims = payload.get('https://api.openai.com/auth', {})
        account = account or (claims.get('chatgpt_account_id') if isinstance(claims, dict) else None)
        if not isinstance(account, str) or not account or len(account) > 256 or any(ord(c) < 33 or ord(c) > 126 for c in account):
            raise ValueError()
        return token, account
    except (OSError, ValueError, TypeError, KeyError, OverflowError, binascii.Error, UnicodeDecodeError, json.JSONDecodeError):
        raise _error('auth_unavailable', safe_fallback=True) from None


async def _emit(callback, event):
    if callback:
        value = callback(event)
        if inspect.isawaitable(value):
            await value


def _clean_fields(source, keys):
    if not isinstance(source, dict):
        return {}
    return {
        k: source[k]
        for k in keys
        if isinstance(source.get(k), (str, int, float)) and not isinstance(source.get(k), bool) and len(str(source[k])) <= 256
    }


def _scrub(value, token, account):
    if isinstance(value, str):
        for secret in (token, account):
            if secret:
                value = value.replace(secret, '[redacted]')
        return value
    if isinstance(value, dict):
        return {k: _scrub(v, token, account) for k, v in value.items()}
    return value


def _scrub_event(value, token, account, key=None):
    if key in ('b64_json', 'partial_image_b64', 'result') or (key == 'data' and isinstance(value, str)):
        return value
    if isinstance(value, dict):
        return {k: _scrub_event(v, token, account, k) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub_event(v, token, account) for v in value]
    return _scrub(value, token, account)


def _extract_error_detail(raw: bytes, token: str, account: str) -> tuple[str, dict | None]:
    if not raw:
        return '', None
    text = raw.decode('utf-8', errors='replace').strip()
    obj = None
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            obj = parsed
    except (ValueError, RecursionError):
        pass
    msg = ''
    if isinstance(obj, dict):
        err = obj.get('error')
        if isinstance(err, dict):
            parts = []
            if isinstance(err.get('message'), str) and err['message'].strip():
                parts.append(err['message'].strip())
            if isinstance(err.get('code'), str) and err['code'].strip() and err['code'].strip() not in (parts[0] if parts else ''):
                parts.append(f"[{err['code'].strip()}]")
            msg = ' '.join(parts)
        elif isinstance(err, str) and err.strip():
            msg = err.strip()
        elif isinstance(obj.get('message'), str) and obj['message'].strip():
            msg = obj['message'].strip()
    if not msg and text and not text.lstrip().startswith('<'):
        msg = re.sub(r'\s+', ' ', text)
    msg = _scrub(msg, token, account)
    return msg[:360], obj


def _request_id(headers) -> str:
    for key in ('x-oneapi-request-id', 'x-request-id', 'request-id', 'x-codex-imagegen-request-id'):
        val = headers.get(key)
        if isinstance(val, str) and val.strip():
            cleaned = val.strip()[:120]
            if re.fullmatch(r'[A-Za-z0-9._:/-]+', cleaned):
                return cleaned
    return ''


def _status(status, *, detail='', request_id=''):
    if status == 401:
        return _error('auth_rejected', safe_fallback=True, detail=detail, http_status=status, request_id=request_id)
    if status in (404, 405, 415, 501):
        return _error('unsupported', safe_fallback=True, detail=detail, http_status=status, request_id=request_id)
    if status == 429:
        return _error('quota_or_rate_limit', detail=detail, http_status=status, request_id=request_id)
    return _error('http_error', ambiguous=status >= 500, detail=detail, http_status=status, request_id=request_id)


async def _prefixed(first, remaining):
    yield first
    async for chunk in remaining:
        yield chunk


async def _sse(chunks):
    buf = bytearray()
    data = []
    event_size = 0
    total = 0
    async for chunk in chunks:
        total += len(chunk)
        if total > MAX_RESPONSE:
            raise _error('response_too_large', ambiguous=True)
        buf.extend(chunk)
        while True:
            n = buf.find(b'\n')
            if n < 0:
                if len(buf) + event_size > MAX_EVENT:
                    raise _error('event_too_large', ambiguous=True)
                break
            line = bytes(buf[:n]).rstrip(b'\r')
            del buf[:n + 1]
            event_size += len(line) + 1
            if event_size > MAX_EVENT:
                raise _error('event_too_large', ambiguous=True)
            if not line:
                if data:
                    yield b'\n'.join(data)
                data, event_size = [], 0
            elif line.startswith(b'data:'):
                val = line[5:]
                data.append(val[1:] if val.startswith(b' ') else val)
                if len(data) > 16384:
                    raise _error('event_too_large', ambiguous=True)
    if buf or data:
        raise _error('incomplete_stream', ambiguous=True)


def _extract_chat_image(event: dict) -> tuple[str | None, str | None, str | None]:
    """Extract (b64_data, https_url, text_note) from OpenAI chat/completions image response."""
    final_b64, final_url, text_parts = None, None, []
    for choice in event.get('choices') or []:
        if not isinstance(choice, dict):
            continue
        msg = choice.get('message') or choice.get('delta') or {}
        if not isinstance(msg, dict):
            continue
        # Some gateways attach message.images = [{"image_url": {"url": "data:..."}}] or [{"b64_json": ...}]
        for img in msg.get('images') or []:
            if not isinstance(img, dict):
                continue
            if isinstance(img.get('b64_json'), str):
                final_b64 = img['b64_json']
            url_val = img.get('url') or (img.get('image_url') or {}).get('url') if isinstance(img.get('image_url'), dict) else img.get('image_url')
            if isinstance(url_val, str):
                if m := DATA_URL_RE.search(url_val):
                    final_b64 = m.group(1)
                elif url_val.startswith('https://'):
                    final_url = url_val
        content = msg.get('content')
        if isinstance(content, str):
            if m := DATA_URL_RE.search(content):
                final_b64 = m.group(1)
            elif m := MD_IMAGE_URL_RE.search(content):
                final_url = m.group(1)
            else:
                cleaned = content.strip()
                if cleaned:
                    text_parts.append(cleaned)
        elif isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                if isinstance(part.get('inlineData'), dict) and isinstance(part['inlineData'].get('data'), str):
                    final_b64 = part['inlineData']['data']
                elif isinstance(part.get('inline_data'), dict) and isinstance(part['inline_data'].get('data'), str):
                    final_b64 = part['inline_data']['data']
                elif part.get('type') in ('image_url', 'output_image', 'image'):
                    img_obj = part.get('image_url')
                    url_val = img_obj.get('url') if isinstance(img_obj, dict) else (img_obj if isinstance(img_obj, str) else part.get('url'))
                    if isinstance(url_val, str):
                        if m := DATA_URL_RE.search(url_val):
                            final_b64 = m.group(1)
                        elif url_val.startswith('https://'):
                            final_url = url_val
                elif isinstance(part.get('text'), str):
                    t = part['text']
                    if m := DATA_URL_RE.search(t):
                        final_b64 = m.group(1)
                    elif m := MD_IMAGE_URL_RE.search(t):
                        final_url = m.group(1)
                    elif t.strip():
                        text_parts.append(t.strip())
    note = ' '.join(text_parts)[:240] if text_parts else None
    return final_b64, final_url, note


class Backend:
    def __init__(self, codex_home, client_factory=None, deadline=900, provider=None):
        self.codex_home = Path(codex_home)
        self._custom_client_factory = client_factory is not None
        self.client_factory = client_factory or (
            lambda: httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15), follow_redirects=False, trust_env=False)
        )
        self.deadline = deadline
        self.provider = provider

    def _resolve_proxy(self, category, target_url):
        """Return the effective proxy URL for this request, or None for direct connection."""
        if self._custom_client_factory:
            # Preserve test-injected client factories verbatim.
            return None
        override = getattr(self.provider, 'proxy_mode', 'inherit') if category == 'third_party' and self.provider else 'inherit'
        return outbound_proxy.proxy_for(category, target_url, override=override)

    def _open_client(self, proxy_url):
        """Create an httpx.AsyncClient honoring the resolved outbound proxy."""
        if self._custom_client_factory or not proxy_url:
            return self.client_factory()
        return httpx.AsyncClient(
            timeout=httpx.Timeout(60, connect=15),
            follow_redirects=False,
            trust_env=False,
            proxy=proxy_url,
        )

    async def _call(self, endpoint, payload, callback, mode, *, files=None, model=None):
        if self.provider:
            token, account = self.provider.api_key, ''
            try:
                route = self.provider.route(endpoint, model=model) if isinstance(self.provider, Channel) else endpoint
                target_url = self.provider.base_url + '/' + route
                proxy_url = self._resolve_proxy('third_party', target_url)
                url, headers, extensions = await (
                    public_target(target_url, via_proxy=True) if proxy_url else public_target(target_url)
                )
                headers.update(authorization(self.provider))
            except ValueError:
                raise _error('api_address_rejected') from None
            except httpx.ConnectError:
                raise _error('connection_failed', retryable=True) from None
        else:
            token, account = _auth(self.codex_home)
            turn = str(uuid.uuid4())
            url = BASE + endpoint
            proxy_url = self._resolve_proxy('first_party', url)
            headers = {
                'Authorization': 'Bearer ' + token,
                'ChatGPT-Account-Id': account,
                'session_id': turn,
                'x-client-request-id': turn,
                'x-codex-image-turn-id': str(uuid.uuid4()),
                'originator': 'codex-image-studio',
                'OpenAI-Beta': 'responses=experimental',
            }
            extensions = {}
        headers.update(Accept='text/event-stream, application/json')
        body = {'data': payload, 'files': files} if files else {'json': payload}
        await _emit(callback, {'type': 'stage', 'stage': 'polishing' if mode == 'polish' else 'sending'})
        try:
            async with asyncio.timeout(self.deadline):
                async with self._open_client(proxy_url) as client:
                    async with client.stream(
                        'POST',
                        url,
                        headers=headers,
                        extensions=extensions,
                        **body,
                        follow_redirects=False,
                        timeout=httpx.Timeout(connect=15, read=self.deadline, write=60, pool=15),
                    ) as response:
                        req_id = _request_id(response.headers)
                        if response.status_code < 200 or response.status_code >= 300:
                            err_raw = bytearray()
                            async for chunk in response.aiter_bytes():
                                err_raw.extend(chunk)
                                if len(err_raw) > 65536:
                                    break
                            detail, obj = _extract_error_detail(bytes(err_raw[:16384]), token, account)
                            if response.status_code == 400 and isinstance(obj, dict):
                                error = obj.get('error', {})
                                if (isinstance(error, dict) and error.get('code') in ('unsupported_parameter', 'unknown_parameter')
                                        and error.get('type') in (None, 'invalid_request_error')
                                        and set(obj) <= {'error', 'request_id'}):
                                    raise _error(
                                        'unsupported_parameter',
                                        safe_fallback=True,
                                        detail=detail,
                                        http_status=400,
                                        request_id=req_id,
                                    )
                            if self.provider:
                                if response.status_code in (400, 422):
                                    raise _error('api_parameters', detail=detail, http_status=response.status_code, request_id=req_id)
                                if response.status_code == 403:
                                    raise _error('auth_rejected', detail=detail, http_status=403, request_id=req_id)
                                if response.status_code == 524:
                                    raise _error('gateway_timeout', ambiguous=True, detail=detail, http_status=524, request_id=req_id)
                                if 300 <= response.status_code < 400:
                                    raise _error('api_redirect', detail=detail, http_status=response.status_code, request_id=req_id)
                            raise _status(response.status_code, detail=detail, request_id=req_id)
                        if mode == 'image':
                            await _emit(callback, {'type': 'stage', 'stage': 'dispatching' if endpoint == 'responses' else 'generating'})
                        chunks = response.aiter_bytes().__aiter__()
                        prefix = bytearray()
                        while not prefix.lstrip():
                            try:
                                part = await chunks.__anext__()
                            except StopAsyncIteration:
                                raise _error('invalid_response', ambiguous=True, request_id=req_id) from None
                            prefix.extend(part)
                            if len(prefix) > MAX_RESPONSE or (not prefix.lstrip() and len(prefix) > 8192):
                                raise _error('response_too_large', ambiguous=True, request_id=req_id)
                        is_sse = prefix.lstrip()[:1] not in (b'{', b'[')
                        if is_sse:
                            events = []
                            seen_partials = set()
                            event_count = 0
                            responses_generating = False
                            async for item in _sse(_prefixed(bytes(prefix).lstrip(), chunks)):
                                if item == b'[DONE]':
                                    continue
                                try:
                                    obj = json.loads(item)
                                except (ValueError, UnicodeDecodeError):
                                    raise _error('invalid_response', ambiguous=True, request_id=req_id) from None
                                if not isinstance(obj, dict):
                                    raise _error('invalid_response', ambiguous=True, request_id=req_id)
                                event_count += 1
                                if event_count > 4096:
                                    raise _error('response_too_large', ambiguous=True, request_id=req_id)
                                obj = _scrub_event(obj, token, account)
                                if req_id and '_request_id' not in obj:
                                    obj['_request_id'] = req_id
                                typ = obj.get('type')
                                if mode == 'image':
                                    if endpoint == 'responses' and not responses_generating and typ in (
                                        'response.image_generation_call.in_progress',
                                        'response.image_generation_call.partial_image',
                                    ):
                                        await _emit(callback, {'type': 'stage', 'stage': 'generating'})
                                        responses_generating = True
                                    if typ in (
                                        'image_generation.partial_image',
                                        'image_edit.partial_image',
                                        'response.image_generation_call.partial_image',
                                    ):
                                        await self._partial(obj, callback, seen_partials)
                                        continue
                                events.append(obj)
                            return events
                        raw_body = bytearray(prefix)
                        async for chunk in chunks:
                            raw_body.extend(chunk)
                            if len(raw_body) > MAX_RESPONSE:
                                raise _error('response_too_large', ambiguous=True, request_id=req_id)
                        try:
                            obj = json.loads(raw_body)
                        except (ValueError, UnicodeDecodeError):
                            raise _error('invalid_response', ambiguous=True, request_id=req_id) from None
                        if not isinstance(obj, dict):
                            raise _error('invalid_response', ambiguous=True, request_id=req_id)
                        obj = _scrub_event(obj, token, account)
                        if req_id:
                            obj['_request_id'] = req_id
                        return [obj]
        except httpx.ConnectError:
            raise _error('connection_failed', safe_fallback=True, retryable=True) from None
        except (httpx.TimeoutException, httpx.NetworkError, httpx.ProtocolError, TimeoutError):
            raise _error('transport_interrupted', ambiguous=True) from None

    async def _partial(self, obj, callback, seen):
        typ = obj.get('type')
        if typ not in ('image_generation.partial_image', 'image_edit.partial_image', 'response.image_generation_call.partial_image'):
            return
        index = obj.get('partial_image_index', 0)
        if not isinstance(index, int) or isinstance(index, bool) or index < 0:
            raise _error('invalid_response', ambiguous=True)
        if index in seen:
            return
        if len(seen) >= 3:
            raise _error('too_many_partial_images', ambiguous=True)
        b64_val = obj.get('partial_image_b64') if typ.startswith('response.') else obj.get('b64_json')
        if self.provider and (not isinstance(b64_val, str) or not b64_val.strip()):
            return
        raw, _ = _decode(b64_val)
        seen.add(index)
        await _emit(callback, {'type': 'partial', 'data': raw, 'index': index})

    async def generate(self, request: ImageRequest, output_path, on_event=None):
        try:
            async with asyncio.timeout(self.deadline):
                return await self._generate(request, output_path, on_event)
        except TimeoutError:
            raise _error('deadline_exceeded', ambiguous=True) from None

    async def _generate(self, request: ImageRequest, output_path, on_event=None):
        if request.transport not in ('images', 'responses') or not isinstance(request.prompt, str) or not request.prompt:
            raise _error('invalid_request', safe_fallback=True)
        if not isinstance(request.partial_images, int) or isinstance(request.partial_images, bool) or not 0 <= request.partial_images <= 3:
            raise _error('invalid_request', safe_fallback=True)
        is_channel = isinstance(self.provider, Channel)
        protocol = self.provider.protocol if is_channel else ('images' if self.provider else request.transport)
        max_refs = (
            self.provider.normalized_capabilities().get('max_references', 8)
            if is_channel
            else (8 if self.provider else MAX_REFERENCE_COUNT)
        )
        uploads = _reference_files(request.reference_paths, max_count=max_refs) if request.reference_paths else []
        refs = ['data:' + mime + ';base64,' + base64.b64encode(raw).decode('ascii') for raw, mime, _ in uploads]
        files = None
        effective_model = (
            self.provider.model
            if isinstance(self.provider, Channel)
            else (request.image_model or (self.provider.model if self.provider else 'gpt-image-2'))
        )

        effective_size = request.size
        if is_channel:
            if self.provider.size_mode == 'omit':
                effective_size = None
            elif effective_size in ('', 'auto') and (request.aspect_ratio != 'auto' or request.resolution != 'auto'):
                from image_provider import resolve_size as _resolve_size
                effective_size = _resolve_size(self.provider, request.aspect_ratio, request.resolution)

        requested = {
            'image_model': effective_model,
            'response_model': request.response_model if protocol == 'responses' else None,
            'quality': request.quality,
            'size': effective_size,
            'background': request.background,
            'output_format': 'png' if protocol == 'responses' else None,
            'transport': protocol if self.provider else request.transport,
            'partial_images': request.partial_images if request.partial_images or protocol == 'responses' else None,
            'effort': request.effort if protocol == 'responses' else None,
            'stream': True if protocol == 'responses' or request.partial_images else None,
            'tool_choice': 'image_generation' if protocol == 'responses' else None,
            'reference_count': len(uploads),
        }

        if protocol == 'gemini':
            endpoint = 'edit' if uploads else 'generate'
            parts = [{'text': request.prompt}] + [
                {'inlineData': {'mimeType': mime, 'data': base64.b64encode(raw).decode('ascii')}}
                for raw, mime, _ in uploads
            ]
            ratio, edge = request.aspect_ratio, request.resolution
            if request.size and request.size != 'auto' and 'x' in request.size:
                width, height = map(int, request.size.split('x'))
                ratios = [v for v in self.provider.normalized_capabilities()['ratios'] if v != 'auto']
                if ratio == 'auto' and ratios:
                    def distance(value):
                        x, y = map(int, value.split(':'))
                        return abs(math.log((width / height) / (x / y)))
                    ratio = min(ratios, key=distance)
                if edge == 'auto':
                    edge = str(min((1024, 2048, 4096), key=lambda n: abs(n - max(width, height))))
            image_config = {}
            if ratio != 'auto':
                image_config['aspectRatio'] = ratio
            if edge in ('1024', '2048', '4096'):
                image_config['imageSize'] = {'1024': '1K', '2048': '2K', '4096': '4K'}[edge]
            config = _deep_merge({'responseModalities': ['TEXT', 'IMAGE']}, self.provider.parameters)
            if image_config:
                config['imageConfig'] = _deep_merge(config.get('imageConfig', {}), image_config)
            payload = {'contents': [{'role': 'user', 'parts': parts}], 'generationConfig': config}
            requested.update(transport='gemini', quality=None, background=None, **image_config)

        elif protocol == 'chat_image':
            endpoint = 'edit' if uploads else 'generate'
            if uploads:
                content = [{'type': 'text', 'text': request.prompt}] + [
                    {'type': 'image_url', 'image_url': {'url': url}} for url in refs
                ]
            else:
                content = request.prompt
            payload = {
                'model': effective_model,
                'messages': [{'role': 'user', 'content': content}],
                'stream': False,
            }
            image_config = {}
            ratio, edge = request.aspect_ratio, request.resolution
            if ratio and ratio != 'auto':
                image_config['aspect_ratio'] = ratio
            if edge in ('1024', '2048', '4096'):
                image_config['image_size'] = {'1024': '1K', '2048': '2K', '4096': '4K'}[edge]
            if image_config:
                payload['extra_body'] = {'google': {'image_config': image_config}}
            if is_channel and self.provider.parameters:
                payload = _deep_merge(payload, self.provider.parameters)
            requested.update(transport='chat_image', quality=None, background=None, stream=False, **image_config)

        elif protocol == 'responses':
            resp_model = request.response_model or effective_model
            if not resp_model:
                raise _error('invalid_request', safe_fallback=True)
            endpoint = 'responses'
            tool = {'type': 'image_generation', 'model': effective_model, 'output_format': 'png'}
            if effective_size:
                tool['size'] = effective_size
            if (not is_channel or self.provider.send_quality) and request.quality:
                tool['quality'] = request.quality
            send_bg = self.provider.send_background if is_channel else 'always'
            if send_bg == 'always' and request.background:
                tool['background'] = request.background
            elif send_bg == 'transparent_only' and request.background == 'transparent':
                tool['background'] = 'transparent'
            if request.partial_images:
                tool['partial_images'] = request.partial_images
            elif not self.provider:
                tool['partial_images'] = request.partial_images
            payload = {
                'model': resp_model,
                'store': False,
                'stream': True,
                'instructions': 'Generate the requested image.',
                'input': [{
                    'role': 'user',
                    'content': [{'type': 'input_text', 'text': request.prompt}] + [
                        {'type': 'input_image', 'image_url': r} for r in refs
                    ],
                }],
                'tools': [tool],
                'tool_choice': {'type': 'image_generation'},
            }
            if request.effort:
                payload['reasoning'] = {'effort': request.effort}
            if is_channel and self.provider.parameters:
                payload = _deep_merge(payload, self.provider.parameters)

        else:
            # OpenAI Images protocol (/v1/images/generations & /v1/images/edits)
            endpoint = 'images/edits' if uploads else 'images/generations'
            edit_field = self.provider.edit_field if is_channel else ('image[]' if self.provider else 'json')
            send_bg = self.provider.send_background if is_channel else 'always'
            send_quality = self.provider.send_quality if is_channel else True
            send_n = self.provider.send_n if is_channel else False

            payload = {'model': effective_model, 'prompt': request.prompt}
            if effective_size:
                payload['size'] = effective_size
            if send_quality and request.quality:
                payload['quality'] = request.quality
            if send_bg == 'always' and request.background:
                payload['background'] = request.background
            elif send_bg == 'transparent_only' and request.background == 'transparent':
                payload['background'] = 'transparent'
            if send_n:
                payload['n'] = 1
            if is_channel and self.provider.parameters:
                payload = _deep_merge(payload, self.provider.parameters)
            if request.partial_images:
                payload.update(stream=True, partial_images=request.partial_images)
            elif is_channel and self.provider.normalized_capabilities().get('stream'):
                payload['stream'] = True

            if uploads:
                if edit_field == 'json':
                    payload['images'] = [{'image_url': r} for r in refs]
                else:
                    field_name = 'image' if (edit_field == 'image' or len(uploads) == 1) else 'image[]'
                    files = [(field_name, (f'reference-{i + 1}.{fmt}', raw, mime)) for i, (raw, mime, fmt) in enumerate(uploads)]
                    # Multipart form data requires string values for scalar fields.
                    form_data = {}
                    for k, v in payload.items():
                        if v is None:
                            continue
                        if isinstance(v, bool):
                            form_data[k] = 'true' if v else 'false'
                        elif isinstance(v, (dict, list)):
                            form_data[k] = json.dumps(v, ensure_ascii=False)
                        else:
                            form_data[k] = str(v)
                    payload = form_data
            requested.update(
                quality=payload.get('quality') if isinstance(payload, dict) else None,
                size=payload.get('size') if isinstance(payload, dict) else None,
                background=payload.get('background') if isinstance(payload, dict) else None,
            )

        events = await self._call(
            endpoint,
            payload,
            on_event,
            'image',
            files=files,
            model=effective_model,
        )
        final, final_url, info, usage, ids, revised = None, None, {}, {}, {}, None
        chat_notes = []
        for event in events:
            if isinstance(event.get('_request_id'), str):
                ids.setdefault('request_id', event['_request_id'])
            typ = event.get('type', '')
            if typ in ('error', 'response.failed', 'response.incomplete') or (not typ and event.get('error')):
                err_obj = event.get('error') or (event.get('response') or {}).get('error') or {}
                if isinstance(err_obj, dict):
                    parts = [p for p in (err_obj.get('message'), f"[{err_obj['code']}]" if err_obj.get('code') else '') if isinstance(p, str) and p.strip()]
                    err_msg = ' '.join(parts)
                else:
                    err_msg = str(err_obj)
                raise _error('generation_failed', ambiguous=True, detail=str(err_msg)[:360], request_id=ids.get('request_id', ''))
            response = event.get('response') if isinstance(event.get('response'), dict) else event
            usage.update(_clean_fields(response.get('usage'), ('input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens', 'completion_tokens')))
            ids.update(_clean_fields(response, ('id',)))
            if protocol == 'gemini':
                info.update(_clean_fields(event, ('modelVersion',)))
                if 'modelVersion' in info:
                    info.setdefault('image_model', info['modelVersion'])
                for candidate in event.get('candidates') or []:
                    if not isinstance(candidate, dict) or candidate.get('finishReason', 'STOP') != 'STOP':
                        continue
                    for part in (candidate.get('content') or {}).get('parts') or []:
                        if not isinstance(part, dict) or part.get('thought'):
                            continue
                        image = part.get('inlineData') or part.get('inline_data') or {}
                        if isinstance(image, dict) and str(image.get('mimeType') or image.get('mime_type', '')).startswith('image/'):
                            final = image.get('data')
            elif protocol == 'chat_image':
                if isinstance(event.get('model'), str) and len(event['model']) <= 256:
                    info['image_model'] = event['model']
                b64, url_val, note = _extract_chat_image(event)
                if b64:
                    final = b64
                if url_val:
                    final_url = url_val
                if note:
                    chat_notes.append(note)
            elif protocol == 'responses':
                info.update({'response_model': response['model']} if isinstance(response.get('model'), str) and len(response['model']) <= 256 else {})
                candidates = []
                if typ == 'response.output_item.done':
                    candidates = [event.get('item')]
                elif typ == 'response.image_generation_call.completed' and isinstance(event.get('result'), str):
                    candidates = [dict(event, type='image_generation_call')]
                elif isinstance(response.get('output'), list):
                    candidates = response['output']
                for item in candidates:
                    if isinstance(item, dict) and item.get('type') == 'image_generation_call':
                        res_val = item.get('result')
                        url_val = item.get('url') if self.provider else None
                        if isinstance(res_val, str) and res_val:
                            if self.provider and res_val.startswith('https://'):
                                final_url = res_val
                            elif m := DATA_URL_RE.search(res_val):
                                final = m.group(1)
                            else:
                                final = res_val
                        elif isinstance(url_val, str) and url_val:
                            if m := DATA_URL_RE.search(url_val):
                                final = m.group(1)
                            else:
                                final_url = url_val
                        else:
                            continue
                        info.update(_clean_fields(item, ('size', 'quality', 'background', 'output_format')))
                        if isinstance(item.get('model'), str) and len(item['model']) <= 256:
                            info['image_model'] = item['model']
                        if isinstance(item.get('revised_prompt'), str):
                            revised = item['revised_prompt'][:100000]
            else:
                info.update(_clean_fields(event, ('size', 'quality', 'background', 'output_format')))
                if isinstance(event.get('model'), str) and len(event['model']) <= 256:
                    info['image_model'] = event['model']
                if isinstance(event.get('revised_prompt'), str):
                    revised = event['revised_prompt'][:100000]
                if typ in ('image_generation.completed', 'image_edit.completed'):
                    if isinstance(event.get('b64_json'), str) and event['b64_json']:
                        final = event['b64_json']
                    if self.provider and isinstance(event.get('url'), str) and event['url']:
                        if m := DATA_URL_RE.search(event['url']):
                            final = m.group(1)
                        else:
                            final_url = event['url']
                if isinstance(event.get('data'), list) and event['data']:
                    item = event['data'][0]
                    if isinstance(item, dict):
                        if isinstance(item.get('b64_json'), str) and item['b64_json']:
                            final = item['b64_json']
                        if self.provider and isinstance(item.get('url'), str) and item['url']:
                            if m := DATA_URL_RE.search(item['url']):
                                final = m.group(1)
                            else:
                                final_url = item['url']
                        if isinstance(item.get('revised_prompt'), str):
                            revised = item['revised_prompt'][:100000]
        if final is not None:
            raw, actual = _decode(final)
        elif final_url:
            raw = await self._fetch_image(final_url)
            actual = _image(raw)
        else:
            note = ' '.join(chat_notes)[:240]
            if not note and events:
                ev_types = [str(e.get('type')) for e in events if e.get('type')][:4]
                ev_keys = sorted({k for e in events[:3] for k in e.keys() if not str(k).startswith('_')})[:10]
                note = f"events={len(events)} types={ev_types} keys={ev_keys}"[:240]
            raise _error('missing_final_image', ambiguous=True, detail=note, request_id=ids.get('request_id', ''))
        await _emit(on_event, {'type': 'stage', 'stage': 'receiving'})
        await _emit(on_event, {'type': 'metadata', 'provider_reported': info, 'actual_image': actual, 'usage': usage, 'ids': ids})
        output_path = Path(output_path)
        temporary = output_path.with_name('.' + output_path.name + '.' + uuid.uuid4().hex + '.tmp')
        try:
            with temporary.open('xb') as f:
                f.write(raw)
            temporary.replace(output_path)
        finally:
            temporary.unlink(missing_ok=True)
        return BackendResult(output_path, requested, info, actual, usage, ids, revised)

    async def _fetch_image(self, address):
        if len(address) > 8192:
            raise _error('image_download_failed', ambiguous=True)
        try:
            proxy_url = self._resolve_proxy('third_party', address)
            url, headers, extensions = await (
                public_target(address, via_proxy=True) if proxy_url else public_target(address)
            )
            async with self._open_client(proxy_url) as client:
                async with client.stream('GET', url, headers=headers, extensions=extensions, follow_redirects=False) as response:
                    response.raise_for_status()
                    raw = bytearray()
                    async for chunk in response.aiter_bytes():
                        raw.extend(chunk)
                        if len(raw) > MAX_IMAGE:
                            raise _error('invalid_image', ambiguous=True)
            return bytes(raw)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError):
            raise _error('image_download_failed', ambiguous=True) from None

    async def polish(self, prompt, instructions, refs=(), model='gpt-6.1', effort=None, on_event=None):
        try:
            async with asyncio.timeout(self.deadline):
                return await self._polish(prompt, instructions, refs, model, effort, on_event)
        except TimeoutError:
            raise _error('deadline_exceeded', ambiguous=True) from None

    async def _polish(self, prompt, instructions, refs, model, effort, on_event):
        images = _refs(refs)
        payload = {
            'model': model,
            'store': False,
            'stream': True,
            'instructions': instructions,
            'input': [{
                'role': 'user',
                'content': [{'type': 'input_text', 'text': prompt}] + [{'type': 'input_image', 'image_url': r} for r in images],
            }],
        }
        if effort:
            payload['reasoning'] = {'effort': effort}
        events = await self._call('responses', payload, on_event, 'polish')
        pieces, final, info, usage, ids = [], None, {}, {}, {}
        for event in events:
            typ = event.get('type', '')
            if typ in ('error', 'response.failed', 'response.incomplete'):
                raise _error('polish_failed', ambiguous=True)
            if typ == 'response.output_text.delta' and isinstance(event.get('delta'), str):
                pieces.append(event['delta'])
            if typ == 'response.output_text.done' and isinstance(event.get('text'), str):
                final = event['text']
            response = event.get('response') if isinstance(event.get('response'), dict) else event
            if isinstance(response.get('model'), str) and len(response['model']) <= 256:
                info['response_model'] = response['model']
            usage.update(_clean_fields(response.get('usage'), ('input_tokens', 'output_tokens', 'total_tokens')))
            ids.update(_clean_fields(response, ('id',)))
            if isinstance(response.get('output'), list):
                texts = [
                    c.get('text')
                    for item in response['output']
                    if isinstance(item, dict)
                    for c in item.get('content', [])
                    if isinstance(c, dict) and c.get('type') == 'output_text' and isinstance(c.get('text'), str)
                ]
                if texts:
                    final = ''.join(texts)
        text = final if final is not None else ''.join(pieces)
        if not text:
            raise _error('missing_polish_text', ambiguous=True)
        return PolishResult(text, {'response_model': model, 'reference_count': len(images), 'effort': effort}, info, usage, ids)
