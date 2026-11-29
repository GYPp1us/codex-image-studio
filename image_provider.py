"""Connection settings for a user-configured, OpenAI-compatible image API."""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import re
import socket
import time
import tempfile
from pathlib import Path
from dataclasses import asdict, dataclass, field
from typing import get_args
from urllib.parse import quote
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from generation_choices import AspectRatio, ImageSize


SETTING = 'image_api'
MODEL = 'gpt-image-2'
QUALITY = ('auto', 'low', 'medium', 'high')
NETWORK_ERROR = '无法连接供应商，请检查 API 地址、证书和服务器网络'
ADDRESS_ERROR = '请输入使用公网 HTTPS 的 API 地址'
MAX_MODELS_RESPONSE = 1024 * 1024


@dataclass(frozen=True)
class ImageProvider:
    base_url: str
    model: str
    api_key: str = field(repr=False)

    @property
    def destination(self):
        return hashlib.sha256(self.base_url.encode()).hexdigest()


class Capabilities(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    ratios: list[AspectRatio] = Field(default_factory=lambda: list(get_args(AspectRatio)), min_length=1)
    sizes: list[ImageSize] = Field(default_factory=lambda: list(get_args(ImageSize)), min_length=1)
    max_references: int = Field(default=8, ge=0, le=8)
    transparent: bool = True
    edit: bool = True
    inpaint: bool = True


AUTH = {'bearer': 'Authorization', 'api-key': 'api-key', 'x-api-key': 'x-api-key',
        'x-goog-api-key': 'x-goog-api-key', 'none': None}


@dataclass(frozen=True)
class Channel(ImageProvider):
    preset: str = 'compatible'
    protocol: str = 'images'
    auth: str = 'bearer'
    capabilities: dict = field(default_factory=lambda: Capabilities().model_dump())
    parameters: dict = field(default_factory=dict)
    routes: dict = field(default_factory=dict)
    profile_id: str = ''
    name: str = ''

    def options(self):
        return {key: getattr(self, key) for key in ('preset','protocol','auth','capabilities','parameters','routes')}

    def frozen(self):
        return dict(profile_id=self.profile_id, name=self.name, destination=self.destination,
                    base_url=self.base_url, model=self.model, **self.options())

    def route(self, default):
        paths = {'images/generations': 'generate', 'images/edits': 'edit', 'models': 'models'}
        path = self.routes.get(paths.get(default, default), default)
        if self.protocol == 'gemini' and default in ('generate', 'edit'):
            path = self.routes.get(default, 'models/{model}:generateContent')
        return path.replace('{model}', quote(self.model, safe=''))


def authorization(provider):
    method = getattr(provider, 'auth', 'bearer')
    if method == 'none':
        return {}
    return {AUTH[method]: ('Bearer ' if method == 'bearer' else '') + provider.api_key}


def parse_channel(body, current=None):
    preset = body.get('preset', 'compatible')
    protocol = body.get('protocol', 'gemini' if preset in ('antigravity','gemini_api') else 'images')
    auth = body.get('auth', 'x-goog-api-key' if protocol == 'gemini' and preset != 'antigravity' else 'bearer')
    if preset not in ('compatible','antigravity','gemini_api') or protocol not in ('images','gemini') or not isinstance(auth,str) or auth not in AUTH:
        raise ValueError('请选择有效的渠道、网关协议和认证方式')
    kept = current if current and getattr(current,'auth','bearer') == auth else None
    base = parse_profile(body, kept, '/v1beta' if protocol == 'gemini' else '/v1', require_key=auth!='none')
    capabilities = body.get('capabilities', {})
    if not isinstance(capabilities,dict):
        raise ValueError('请检查渠道能力配置')
    try:
        caps = Capabilities.model_validate({'transparent': protocol != 'gemini', **capabilities}).model_dump()
    except ValidationError:
        raise ValueError('请检查画幅、尺寸、参考图数量与编辑能力') from None
    if protocol == 'gemini' and caps['transparent']:
        raise ValueError('Gemini 生图协议没有透明背景参数')
    if (not caps['edit'] or not caps['max_references']) and caps['inpaint']:
        raise ValueError('局部重绘需要启用图生图并允许至少一张参考图')
    routes = body.get('routes', {})
    if not isinstance(routes,dict) or set(routes) - {'generate','edit','models'} or any(
            not isinstance(path,str) or len(path)>256 or not re.fullmatch(r'[a-zA-Z0-9._~:/-]+',path.replace('{model}','model'))
            or any(part in ('','..','.') for part in path.split('/')) for path in routes.values()):
        raise ValueError('网关路径必须为相对路径，可用 {model} 代表模型 ID')
    params = body.get('parameters', {})
    # Only model tuning fields can be overridden. Credentials, URLs, prompts and media stay app-owned.
    numeric = {'seed': (-2147483648,2147483647), 'temperature': (0,2), 'topP': (0,1), 'topK': (1,1000)}
    choices = {'output_format': ('png','jpeg','webp'), 'response_format': ('b64_json','url'),
               'moderation': ('auto','low'), 'style': ('vivid','natural')}
    allowed = numeric if protocol == 'gemini' else {'seed': numeric['seed'], **choices}
    if not isinstance(params,dict) or len(params)>24:
        raise ValueError('附加请求参数须为最多 24 个字段的 JSON 对象')
    owned={'model','prompt','size','quality','background','stream','partial_images','images','image','mask',
           'input','contents','generationconfig','responsemodalities','imageconfig','tools','tool_choice'}
    for key, value in params.items():
        if key not in allowed:
            # Numeric and boolean gateway extensions cannot carry credentials or destinations.
            if (not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}',key) or key.lower() in owned
                    or re.search(r'auth|key|token|secret|credential|cookie|password|header|url|host|endpoint',key,re.I)
                    or type(value) not in (int,float,bool) or not -1e12<=value<=1e12):
                raise ValueError('网关自定义字段仅支持数值与开关，不能覆盖认证、端点或工作台管理的字段')
            continue
        if key in numeric:
            lo,hi = numeric[key]
            if type(value) not in (int,float) or not lo <= value <= hi or (key in ('seed','topK') and type(value) != int):
                raise ValueError('附加数值参数超出范围')
        elif value not in choices[key]:
            raise ValueError('附加参数选项无效')
    return Channel(base.base_url, base.model, base.api_key, preset, protocol, auth, caps, params, routes)


def configured(studio, ident=None, *, destination=None):
    if hasattr(studio, 'provider_profiles'):
        from provider_profiles import profile
        return profile(studio, 'image', ident, destination=destination)
    value = studio.setting(SETTING, None)
    return ImageProvider(**value) if value else None


def public_settings(provider):
    return {'configured': bool(provider), 'base_url': provider.base_url if provider else '',
            'model': provider.model if provider else MODEL}


def check_job(frozen, body, refs):
    caps = frozen.get('api', {}).get('capabilities')
    if not caps:
        return
    for field, values, name in (('ratio','ratios','画幅'),('size','sizes','尺寸')):
        if getattr(body,field) != 'auto' and getattr(body,field) not in caps[values]:
            raise HTTPException(400, '当前渠道不支持所选' + name)
    if body.transparent and not caps['transparent']:
        raise HTTPException(400, '当前渠道不支持透明背景，请关闭透明背景或切换渠道')
    if len(refs) > caps['max_references']:
        raise HTTPException(400, f"当前渠道最多支持 {caps['max_references']} 张参考图")
    if (refs or body.stitch or body.after_upscale) and (not caps['edit'] or not caps['max_references']):
        raise HTTPException(400, '当前渠道不支持参考图编辑或超分，请切换渠道')
    if (body.region or body.regions) and not caps['inpaint']:
        raise HTTPException(400, '当前渠道不支持局部重绘，请切换渠道')


def parse_profile(body, current=None, default_path='/v1', *, model_pattern=r'[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}', require_key=True):
    address, model, key = (body.get(name, '') for name in ('base_url', 'model', 'api_key'))
    if not all(isinstance(value, str) for value in (address, model, key)):
        raise ValueError('请检查 API 地址、模型 ID 和密钥')
    address, model, key = address.strip(), model.strip(), key.strip()
    try:
        parts = urlsplit(address)
        url = httpx.URL(address)
        path = parts.path.rstrip('/')
        if (len(address) > 500 or not re.fullmatch(r'https://[^/?#]+(?:/[^?#]*)?', address, re.IGNORECASE)
                or any(not 33 <= ord(c) <= 126 for c in address) or '\\' in address or '@' in parts.netloc
                or not re.fullmatch(r'(?:/[a-zA-Z0-9._~-]+)*', path)
                or any(segment in ('.', '..') for segment in path.split('/'))):
            raise ValueError()
        validate_host(url)
        address = str(url.copy_with(path=path or default_path))
    except (httpx.InvalidURL, ValueError) as error:
        raise ValueError(ADDRESS_ERROR) from error
    if not re.fullmatch(model_pattern, model):
        raise ValueError('请输入有效的供应商模型 ID')
    if not key and current and address == current.base_url:
        key = current.api_key
    if require_key and not re.fullmatch(r'[!-~]{1,2048}', key):
        raise ValueError('请输入供应商的 API 密钥。更换地址时需重新填写')
    return ImageProvider(address, model, key if require_key else '')


def public_ip(host):
    addr = ipaddress.ip_address(host)
    if not addr.is_global or addr.is_multicast:
        return False
    if addr.version == 6:
        # Use global unicast, excluding transition addresses that can map to private IPv4.
        return addr in ipaddress.IPv6Network('2000::/3') and addr.sixtofour is None and addr.teredo is None
    return True


def validate_host(url):
    host = url.raw_host.decode('ascii')
    if url.scheme != 'https' or not host or url.username or url.password or url.port == 0:
        raise ValueError(ADDRESS_ERROR)
    if ':' in host or re.fullmatch(r'[0-9.]+', host):
        if not public_ip(host):
            raise ValueError(ADDRESS_ERROR)
    elif not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?', host):
        raise ValueError(ADDRESS_ERROR)
    return host


async def public_target(url):
    """Connect to the validated IP while verifying TLS for the supplied hostname."""
    url = httpx.URL(url)
    host = validate_host(url)
    try:
        async with asyncio.timeout(5):
            records = await asyncio.get_running_loop().getaddrinfo(host, url.port or 443, type=socket.SOCK_STREAM)
    except (OSError, TimeoutError):
        raise httpx.ConnectError(NETWORK_ERROR) from None
    addresses = {row[4][0] for row in records}
    if not addresses or not all(public_ip(address) for address in addresses):
        raise ValueError(ADDRESS_ERROR)
    # Prefer IPv4 when available. The URL handed to the client contains no hostname to re-resolve.
    address = min(addresses, key=lambda value: (':' in value, value))
    return url.copy_with(host=address), {'Host': url.netloc.decode('ascii')}, {'sni_hostname': host}


async def probe(provider):
    started = time.monotonic()
    try:
        async with asyncio.timeout(12):
            route = provider.route('models') if isinstance(provider, Channel) else 'models'
            url, headers, extensions = await public_target(provider.base_url + '/' + route)
            headers.update(authorization(provider), Accept='application/json')
            async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
                async with client.stream('GET', url, headers=headers, extensions=extensions) as response:
                    status = response.status_code
                    if status in (401, 403):
                        return {'status': 'failed', 'message': '供应商拒绝访问，请检查 API 密钥或权限'}
                    if status in (404, 405):
                        return {'status': 'unverified', 'message': '已连接到服务器。此地址未提供模型目录，请核对 API 地址'}
                    if not response.is_success:
                        return {'status': 'failed', 'message': f'供应商返回 HTTP {status}'}
                    content = bytearray()
                    async for chunk in response.aiter_bytes():
                        content.extend(chunk)
                        if len(content) > MAX_MODELS_RESPONSE:
                            raise ValueError('供应商的模型目录过大')
                    data = json.loads(content)
                    gemini = getattr(provider,'protocol','images') == 'gemini'
                    models = data.get('models' if gemini else 'data') if isinstance(data, dict) else None
                    if not isinstance(models, list):
                        raise ValueError('供应商未返回兼容的模型目录，请核对 API 地址')
                    entry = next((item for item in models if isinstance(item,dict) and (
                        item.get('name') == 'models/' + provider.model if gemini else item.get('id') == provider.model)), None)
                    listed = entry is not None
                    if listed and gemini and 'supportedGenerationMethods' in entry and 'generateContent' not in entry['supportedGenerationMethods']:
                        return {'status':'failed','message':'模型目录未声明 generateContent，无法使用当前网关协议'}
    except (httpx.HTTPError, TimeoutError):
        return {'status': 'failed', 'message': NETWORK_ERROR}
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
        return {'status': 'failed', 'message': '供应商未返回有效的模型目录'}
    except ValueError as error:
        return {'status': 'failed', 'message': str(error)}
    found = []
    for row in models:
        if not isinstance(row,dict):
            continue
        value = row.get('name' if gemini else 'id')
        if isinstance(value,str):
            value = value.removeprefix('models/') if gemini else value
            if re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}',value) and (not provider.api_key or provider.api_key not in value):
                found.append(value)
        if len(found)>=100:
            break
    return {'status': 'ok' if listed else 'unverified', 'elapsed_ms': round((time.monotonic() - started) * 1000),
            'models': found,
            'capabilities': getattr(provider,'capabilities',{}),
            'message': '认证成功，已找到模型。出图与编辑能力按档位声明，以实际调用为准' if listed else '连接成功，目录中未找到此模型 ID'}


async def read_config(request):
    # Do not reflect credentials in framework-generated validation errors.
    content = bytearray()
    async for chunk in request.stream():
        content.extend(chunk)
        if len(content) > 32768:
            raise HTTPException(413, '配置内容过长')
    try:
        body = json.loads(content)
        if not isinstance(body, dict):
            raise ValueError()
    except (ValueError, RecursionError):
        raise HTTPException(400, '配置格式无效') from None
    return body


async def sample(provider):
    """Explicit, billable verification with the same transport and pixel decoder as jobs."""
    from image_backend import Backend, BackendError, ImageRequest
    from generation_runtime import API_ERRORS, ERRORS
    connection = await probe(provider)
    if connection['status'] == 'failed':
        return connection
    started = time.monotonic()
    checks = []
    with tempfile.TemporaryDirectory(prefix='studio-image-test-') as temp:
        root = Path(temp)
        backend = Backend(root, deadline=100, provider=provider)
        cap = provider.capabilities
        ratio = next((r for r in ('1:1',*cap['ratios']) if r in cap['ratios']), 'auto')
        resolution = next((s for s in ('1024',*cap['sizes']) if s in cap['sizes']), 'auto')
        size = 'auto'
        if ratio != 'auto' and resolution != 'auto':
            a,b=map(int,ratio.split(':'))
            size='x'.join(str(max(16,round(int(resolution)*n/max(a,b)/16)*16)) for n in (a,b))
        async def run(prompt, path, references=()):
            result = await backend.generate(ImageRequest(prompt,image_model=provider.model,size=size,
                aspect_ratio=ratio,resolution=resolution,partial_images=0,reference_paths=references),path)
            checks.append({'kind':'edit' if references else 'generate', **result.actual_image})
        try:
            image = root/'sample.png'
            await run('Draw a simple green circle centered on a white background.',image)
            if cap['edit'] and cap['max_references']:
                await run('Change the green circle to blue; preserve its position.',root/'edit.png',(image,))
        except BackendError as error:
            reason = API_ERRORS.get(error.code) or ERRORS.get(error.code) or '未收到完整可解码的图片'
            stage = '带图编辑' if checks else '文本生图'
            return {'status':'failed','checks':checks,'message':f'{stage}验证失败。{reason}'}
    summary = '、'.join(('带图编辑' if item['kind']=='edit' else '文本生图')+f" {item['width']}×{item['height']}" for item in checks)
    return {'status':'ok','checks':checks,'elapsed_ms':round((time.monotonic()-started)*1000),
            'message':'已验证供应商返回的可解码图像。'+summary}


def register(app, studio):
    def connection_response(provider):
        return JSONResponse(public_settings(provider), headers={'Cache-Control': 'no-store'})

    def read_profile(body):
        try:
            return parse_profile(body, configured(studio))
        except ValueError as error:
            raise HTTPException(400, str(error)) from None

    @app.put('/api/settings/image-api')
    async def save(request: Request, session=Depends(studio.require_user)):
        provider = read_profile(await read_config(request))
        if hasattr(studio, 'provider_profiles'):
            from provider_profiles import save
            old = configured(studio)
            save(studio, 'image', old.profile_id if old else None, old.name if old else '图片 API',
                 Channel(provider.base_url, provider.model, provider.api_key, **(old.options() if old else {})))
        else:
            studio.set_setting(SETTING, asdict(provider))
        return connection_response(provider)

    @app.post('/api/settings/image-api/test')
    async def test_connection(request: Request, session=Depends(studio.require_user)):
        body=await read_config(request)
        if 'name' in body:
            from provider_profiles import test_profile
            result=await test_profile(studio,'image',body)
        else:
            result=await probe(read_profile(body))
        return JSONResponse(result, headers={'Cache-Control': 'no-store'})

    @app.delete('/api/settings/image-api')
    def disconnect(session=Depends(studio.require_user)):
        if hasattr(studio, 'provider_profiles'):
            from provider_profiles import remove
            old = configured(studio)
            if old:
                remove(studio, 'image', old.profile_id)
        else:
            studio.set_setting(SETTING, None)
        return connection_response(None)
