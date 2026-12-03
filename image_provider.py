"""Connection settings for user-configured third-party image APIs."""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import math
import re
import socket
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal, get_args
from urllib.parse import quote, urlsplit

import httpx
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from generation_choices import ALL_QUALITIES, ALL_RATIOS, ALL_SIZES, AspectRatio, ImageSize
import outbound_proxy


SETTING = 'image_api'
MODEL = 'gpt-image-2'
QUALITY = ALL_QUALITIES
PRESETS = ('compatible', 'chat_image', 'antigravity', 'gemini_api', 'responses')
PROTOCOLS = ('images', 'chat_image', 'gemini', 'responses')
SIZE_MODES = ('standard', 'pixels', 'tier', 'omit')
EDIT_FIELDS = ('image', 'image[]', 'json')
SEND_BACKGROUNDS = ('transparent_only', 'always', 'never')
PROMPT_MODES = ('raw', 'global', 'custom')
MODEL_PATTERN = r'[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,127}'
NETWORK_ERROR = '无法连接供应商，请检查 API 地址、证书和服务器网络'
ADDRESS_ERROR = '请输入使用公网 HTTPS 的 API 地址'
MAX_MODELS_RESPONSE = 1024 * 1024

# Standard pixel presets satisfying multiple-of-16, max edge <= 3840, and total pixels in [655360, 8294400].
STANDARD_SIZES: dict[tuple[str, str], str] = {
    ('1:1', '1024'): '1024x1024',
    ('3:2', '1024'): '1536x1024',
    ('2:3', '1024'): '1024x1536',
    ('4:3', '1024'): '1280x960',
    ('3:4', '1024'): '960x1280',
    ('5:4', '1024'): '1280x1024',
    ('4:5', '1024'): '1024x1280',
    ('16:9', '1024'): '1536x864',
    ('9:16', '1024'): '864x1536',
    ('21:9', '1024'): '1536x656',
    ('1:1', '2048'): '2048x2048',
    ('3:2', '2048'): '2304x1536',
    ('2:3', '2048'): '1536x2304',
    ('4:3', '2048'): '2304x1728',
    ('3:4', '2048'): '1728x2304',
    ('5:4', '2048'): '2240x1792',
    ('4:5', '2048'): '1792x2240',
    ('16:9', '2048'): '2560x1440',
    ('9:16', '2048'): '1440x2560',
    ('21:9', '2048'): '2560x1088',
    ('1:1', '4096'): '2880x2880',
    ('3:2', '4096'): '3520x2352',
    ('2:3', '4096'): '2352x3520',
    ('4:3', '4096'): '3312x2480',
    ('3:4', '4096'): '2480x3312',
    ('5:4', '4096'): '3200x2560',
    ('4:5', '4096'): '2560x3200',
    ('16:9', '4096'): '3840x2160',
    ('9:16', '4096'): '2160x3840',
    ('21:9', '4096'): '3840x1648',
}
DEFAULT_TIER_SIZES: dict[str, str] = {
    '1:1': '1024x1024',
    '3:2': '1536x1024',
    '2:3': '1024x1536',
    '4:3': '1280x960',
    '3:4': '960x1280',
    '5:4': '1280x1024',
    '4:5': '1024x1280',
    '16:9': '1536x864',
    '9:16': '864x1536',
    '21:9': '1536x656',
}


@dataclass(frozen=True)
class ImageProvider:
    base_url: str
    model: str
    api_key: str = field(repr=False)

    @property
    def destination(self):
        return hashlib.sha256(self.base_url.encode()).hexdigest()


class Capabilities(BaseModel):
    model_config = ConfigDict(extra='ignore', strict=True)
    ratios: list[AspectRatio] = Field(default_factory=lambda: list(ALL_RATIOS), min_length=1)
    sizes: list[ImageSize] = Field(default_factory=lambda: list(ALL_SIZES), min_length=1)
    qualities: list[Literal['auto', 'low', 'medium', 'high', 'xhigh', 'max']] = Field(
        default_factory=lambda: list(ALL_QUALITIES)
    )
    max_references: int = Field(default=8, ge=0, le=14)
    transparent: bool = True
    edit: bool = True
    inpaint: bool = True
    stream: bool = False


AUTH = {
    'bearer': 'Authorization',
    'api-key': 'api-key',
    'x-api-key': 'x-api-key',
    'x-goog-api-key': 'x-goog-api-key',
    'none': None,
}

CHANNEL_OPTION_KEYS = (
    'preset', 'protocol', 'auth', 'models', 'capabilities', 'parameters', 'routes',
    'size_mode', 'size_map', 'edit_field', 'send_background', 'send_quality', 'send_n',
    'prompt_mode', 'prompt_template', 'proxy_mode',
)


@dataclass(frozen=True)
class Channel(ImageProvider):
    preset: str = 'compatible'
    protocol: str = 'images'
    auth: str = 'bearer'
    models: list[str] = field(default_factory=list)
    capabilities: dict = field(default_factory=lambda: Capabilities().model_dump())
    parameters: dict = field(default_factory=dict)
    routes: dict = field(default_factory=dict)
    size_mode: str = 'standard'
    size_map: dict = field(default_factory=dict)
    edit_field: str = 'image'
    send_background: str = 'transparent_only'
    send_quality: bool = True
    send_n: bool = True
    prompt_mode: str = 'raw'
    prompt_template: str = ''
    proxy_mode: str = 'inherit'
    profile_id: str = ''
    name: str = ''

    def normalized_models(self):
        result = []
        for item in [self.model, *(self.models or [])]:
            if isinstance(item, str) and item and item not in result:
                result.append(item)
        return result

    def normalized_capabilities(self):
        defaults = Capabilities().model_dump()
        caps = {**defaults, **(self.capabilities or {})}
        if self.protocol in ('gemini', 'chat_image'):
            caps['transparent'] = False
        return caps

    def options(self):
        data = {key: getattr(self, key) for key in CHANNEL_OPTION_KEYS}
        data['models'] = self.normalized_models()
        data['capabilities'] = self.normalized_capabilities()
        return data

    def frozen(self, model_override=None):
        chosen = model_override or self.model
        return dict(
            profile_id=self.profile_id,
            name=self.name,
            destination=self.destination,
            base_url=self.base_url,
            model=chosen,
            **self.options(),
        )

    def route(self, default, *, model=None):
        paths = {'images/generations': 'generate', 'images/edits': 'edit', 'models': 'models'}
        key = paths.get(default, default)
        if key in self.routes and self.routes[key]:
            path = self.routes[key]
        elif self.protocol == 'gemini' and key in ('generate', 'edit'):
            path = 'models/{model}:generateContent'
        elif self.protocol == 'chat_image' and key in ('generate', 'edit'):
            path = 'chat/completions'
        elif self.protocol == 'responses' and key in ('generate', 'edit'):
            path = 'responses'
        else:
            path = default
        return path.replace('{model}', quote(model or self.model, safe=''))


def authorization(provider):
    method = getattr(provider, 'auth', 'bearer')
    if method == 'none':
        return {}
    return {AUTH[method]: ('Bearer ' if method == 'bearer' else '') + provider.api_key}


def _snap_16(value, *, minimum=16, maximum=3840):
    return max(minimum, min(maximum, round(value / 16) * 16))


def resolve_size(channel, ratio, edge, expected=None, *, quick_keep_spec=False):
    """Compute the provider size argument honoring channel size_mode and size_map."""
    size_mode = getattr(channel, 'size_mode', 'pixels') if isinstance(channel, Channel) else 'pixels'
    size_map = getattr(channel, 'size_map', {}) if isinstance(channel, Channel) else {}
    if size_mode == 'omit':
        return None
    if expected:
        w, h = int(expected[0]), int(expected[1])
        if quick_keep_spec and size_mode == 'standard':
            scale = 1.0
            if max(w, h) > 3840:
                scale = min(scale, 3840 / max(w, h))
            if w * h * scale * scale > 8_294_400:
                scale = min(scale, math.sqrt(8_294_400 / (w * h)))
            if w * h * scale * scale < 655_360:
                scale = max(scale, math.sqrt(655_360 / max(1, w * h)))
            sw = _snap_16(w * scale)
            sh = _snap_16(h * scale)
            while sw * sh > 8_294_400 and min(sw, sh) > 16:
                if sw >= sh:
                    sw -= 16
                else:
                    sh -= 16
            return f'{sw}x{sh}'
        return f'{w}x{h}'
    if size_map:
        for lookup in (f'{ratio}:{edge}', ratio, edge):
            if lookup in size_map:
                return size_map[lookup]
    if size_mode == 'tier':
        return {'1024': '1K', '2048': '2K', '4096': '4K'}.get(edge, 'auto')
    if ratio == 'auto':
        if edge != 'auto' and size_mode == 'standard':
            return STANDARD_SIZES.get(('1:1', edge), f'{edge}x{edge}')
        return 'auto'
    if size_mode == 'standard':
        if edge == 'auto':
            return DEFAULT_TIER_SIZES.get(ratio, '1024x1024')
        if (ratio, edge) in STANDARD_SIZES:
            return STANDARD_SIZES[(ratio, edge)]
    a, b = map(int, ratio.split(':'))
    pixels = int(edge) if edge != 'auto' else (1024 if a == b else 1536)
    return f'{max(16, round(pixels * a / max(a, b) / 16) * 16)}x{max(16, round(pixels * b / max(a, b) / 16) * 16)}'


def _validate_param_value(value, depth=0, budget=None):
    if budget is None:
        budget = [64]
    if depth > 4:
        raise ValueError('附加请求参数嵌套过深（最多 4 层）')
    if type(value) in (int, float, bool):
        if type(value) in (int, float) and (not math.isfinite(value) or not -1e12 <= value <= 1e12):
            raise ValueError('附加数值参数超出范围')
        return
    if isinstance(value, str):
        if len(value) > 256:
            raise ValueError('附加字符串参数最长 256 字符')
        return
    if isinstance(value, list):
        if len(value) > 32:
            raise ValueError('附加数组参数最多 32 项')
        for item in value:
            budget[0] -= 1
            if budget[0] < 0:
                raise ValueError('附加请求参数项数过多')
            _validate_param_value(item, depth + 1, budget)
        return
    if isinstance(value, dict):
        if len(value) > 24:
            raise ValueError('附加对象字段过多')
        for k, v in value.items():
            budget[0] -= 1
            if budget[0] < 0:
                raise ValueError('附加请求参数项数过多')
            if (not isinstance(k, str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_.-]{0,63}', k)
                    or re.search(r'auth|key|token|secret|credential|cookie|password|header|url|host|endpoint', k, re.I)):
                raise ValueError('附加参数字段名无效或不允许覆盖认证、端点字段')
            _validate_param_value(v, depth + 1, budget)
        return
    raise ValueError('附加请求参数仅支持字符串、数值、布尔值、数组与浅层 JSON 对象')


def parse_channel(body, current=None, *, inherited_key=None):
    preset = body.get('preset', 'compatible')
    default_protocol = (
        'gemini' if preset in ('antigravity', 'gemini_api')
        else 'chat_image' if preset == 'chat_image'
        else 'responses' if preset == 'responses'
        else 'images'
    )
    protocol = body.get('protocol', default_protocol)
    default_auth = 'x-goog-api-key' if protocol == 'gemini' and preset == 'gemini_api' else 'bearer'
    auth = body.get('auth', default_auth)
    if preset not in PRESETS or protocol not in PROTOCOLS or not isinstance(auth, str) or auth not in AUTH:
        raise ValueError('请选择有效的渠道、网关协议和认证方式')
    kept = current if current and getattr(current, 'auth', 'bearer') == auth else None
    effective_body = body
    if inherited_key and not (body.get('api_key') or '').strip():
        effective_body = {**body, 'api_key': inherited_key}
    base = parse_profile(
        effective_body,
        kept,
        '/v1beta' if protocol == 'gemini' else '/v1',
        model_pattern=MODEL_PATTERN,
        require_key=auth != 'none',
    )
    raw_models = body.get('models', [])
    if not isinstance(raw_models, list) or len(raw_models) > 100:
        raise ValueError('可选模型列表最多 100 项')
    models = [base.model]
    for item in raw_models:
        if not isinstance(item, str):
            raise ValueError('可选模型 ID 格式无效')
        cleaned = item.strip()
        if not cleaned:
            continue
        if not re.fullmatch(MODEL_PATTERN, cleaned):
            raise ValueError('可选模型 ID 格式无效：' + cleaned[:40])
        if cleaned not in models:
            models.append(cleaned)

    capabilities = body.get('capabilities', {})
    if not isinstance(capabilities, dict):
        raise ValueError('请检查渠道能力配置')
    default_transparent = protocol not in ('gemini', 'chat_image')
    default_qualities = [] if protocol in ('gemini', 'chat_image') else list(ALL_QUALITIES)
    merged_caps = {
        'transparent': default_transparent,
        'qualities': default_qualities,
        **capabilities,
    }
    try:
        caps = Capabilities.model_validate(merged_caps).model_dump()
    except ValidationError:
        raise ValueError('请检查画幅、尺寸、质量、参考图数量与编辑能力') from None
    if protocol in ('gemini', 'chat_image') and caps['transparent']:
        raise ValueError('当前协议不支持透明背景参数')
    if (not caps['edit'] or not caps['max_references']) and caps['inpaint']:
        raise ValueError('局部重绘需要启用图生图并允许至少一张参考图')

    size_mode = body.get('size_mode', 'standard')
    if size_mode not in SIZE_MODES:
        raise ValueError('尺寸映射方式无效')
    size_map = body.get('size_map', {})
    if not isinstance(size_map, dict) or len(size_map) > 64:
        raise ValueError('自定义尺寸映射最多 64 项')
    clean_size_map = {}
    for k, v in size_map.items():
        if (not isinstance(k, str) or not isinstance(v, str)
                or not re.fullmatch(r'[0-9:a-zA-Z_-]{1,32}', k.strip())
                or not re.fullmatch(r'(?:auto|[124]K|[0-9]{2,5}x[0-9]{2,5})', v.strip())):
            raise ValueError('自定义尺寸映射格式无效（示例：16:9:4096 -> 3840x2160）')
        clean_size_map[k.strip()] = v.strip()

    edit_field = body.get('edit_field', 'image')
    if edit_field not in EDIT_FIELDS:
        raise ValueError('多图编辑字段模式无效')
    send_background = body.get('send_background', 'transparent_only')
    if send_background not in SEND_BACKGROUNDS:
        raise ValueError('背景参数发送策略无效')
    send_quality = body.get('send_quality', protocol not in ('gemini', 'chat_image'))
    send_n = body.get('send_n', protocol == 'images')
    if not isinstance(send_quality, bool) or not isinstance(send_n, bool):
        raise ValueError('参数开关格式无效')

    prompt_mode = body.get('prompt_mode', 'raw')
    prompt_template = body.get('prompt_template', '')
    if prompt_mode not in PROMPT_MODES or not isinstance(prompt_template, str) or len(prompt_template) > 12000:
        raise ValueError('提示词模式或模板无效')
    if prompt_mode == 'custom' and '{prompt}' not in prompt_template:
        raise ValueError('自定义提示词模板必须包含 {prompt}')

    routes = body.get('routes', {})
    if not isinstance(routes, dict) or set(routes) - {'generate', 'edit', 'models'} or any(
        not isinstance(path, str) or len(path) > 256
        or not re.fullmatch(r'[a-zA-Z0-9._~:/-]+', path.replace('{model}', 'model'))
        or any(part in ('', '..', '.') for part in path.split('/'))
        for path in routes.values()
    ):
        raise ValueError('网关路径必须为相对路径，可用 {model} 代表模型 ID')

    params = body.get('parameters', {})
    numeric = {'seed': (-2147483648, 2147483647), 'temperature': (0, 2), 'topP': (0, 1), 'topK': (1, 1000)}
    choices = {
        'output_format': ('png', 'jpeg', 'webp'),
        'response_format': ('b64_json', 'url'),
        'moderation': ('auto', 'low'),
        'style': ('vivid', 'natural'),
    }
    if not isinstance(params, dict) or len(params) > 24:
        raise ValueError('附加请求参数须为最多 24 个字段的 JSON 对象')
    owned = {
        'model', 'prompt', 'messages', 'contents', 'input', 'images', 'image', 'mask',
        'tools', 'tool_choice', 'stream', 'partial_images',
    }
    for key, value in params.items():
        if (not isinstance(key, str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_.-]{0,63}', key)
                or key.lower() in owned
                or re.search(r'auth|key|token|secret|credential|cookie|password|header|url|host|endpoint', key, re.I)):
            raise ValueError('附加参数不允许覆盖认证、端点或核心请求字段')
        if key in numeric:
            lo, hi = numeric[key]
            if type(value) not in (int, float) or not lo <= value <= hi or (key in ('seed', 'topK') and type(value) != int):
                raise ValueError('附加数值参数超出范围')
        elif key in choices:
            if value not in choices[key]:
                raise ValueError('附加参数选项无效')
        else:
            _validate_param_value(value)

    proxy_mode = body.get('proxy_mode', 'inherit')
    if not isinstance(proxy_mode, str) or proxy_mode not in outbound_proxy.PROXY_MODES:
        raise ValueError('代理策略必须是 inherit、direct 或 proxy')

    return Channel(
        base.base_url,
        base.model,
        base.api_key,
        preset,
        protocol,
        auth,
        models,
        caps,
        params,
        routes,
        size_mode,
        clean_size_map,
        edit_field,
        send_background,
        send_quality,
        send_n,
        prompt_mode,
        prompt_template,
        proxy_mode,
    )


def configured(studio, ident=None, *, destination=None):
    if hasattr(studio, 'provider_profiles'):
        from provider_profiles import profile
        return profile(studio, 'image', ident, destination=destination)
    value = studio.setting(SETTING, None)
    return ImageProvider(**value) if value else None


def public_settings(provider):
    return {
        'configured': bool(provider),
        'base_url': provider.base_url if provider else '',
        'model': provider.model if provider else MODEL,
    }


def check_job(frozen, body, refs):
    api = frozen.get('api', {})
    caps = api.get('capabilities')
    if not caps:
        return
    for field_name, values, name in (('ratio', 'ratios', '画幅'), ('size', 'sizes', '尺寸')):
        if getattr(body, field_name) != 'auto' and getattr(body, field_name) not in caps[values]:
            raise HTTPException(400, '当前渠道不支持所选' + name)
    if body.transparent and not caps['transparent']:
        raise HTTPException(400, '当前渠道不支持透明背景，请关闭透明背景或切换渠道')
    if len(refs) > caps['max_references']:
        raise HTTPException(400, f"当前渠道最多支持 {caps['max_references']} 张参考图")
    if (refs or body.stitch or body.after_upscale) and (not caps['edit'] or not caps['max_references']):
        raise HTTPException(400, '当前渠道不支持参考图编辑或超分，请切换渠道')
    if (body.region or body.regions) and not caps['inpaint']:
        raise HTTPException(400, '当前渠道不支持局部重绘，请切换渠道')


def parse_profile(body, current=None, default_path='/v1', *, model_pattern=MODEL_PATTERN, require_key=True):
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


async def public_target(url, *, via_proxy=False):
    """Validate destination host against SSRF.

    Direct requests pin the resolved public IP and pass Host/SNI explicitly.
    Proxied requests preserve the original hostname so the proxy receives a standard
    `CONNECT host:port` request (required for domain routing and TLS SNI).
    """
    url = httpx.URL(url)
    host = validate_host(url)
    try:
        async with asyncio.timeout(5):
            records = await asyncio.get_running_loop().getaddrinfo(host, url.port or 443, type=socket.SOCK_STREAM)
    except (OSError, TimeoutError):
        if via_proxy:
            # Allow remote proxy DNS resolution for validated public hostnames.
            return url, {}, {}
        raise httpx.ConnectError(NETWORK_ERROR) from None
    addresses = {row[4][0] for row in records}
    if not addresses or not all(public_ip(address) for address in addresses):
        raise ValueError(ADDRESS_ERROR)
    if via_proxy:
        return url, {}, {}
    address = min(addresses, key=lambda value: (':' in value, value))
    return url.copy_with(host=address), {'Host': url.netloc.decode('ascii')}, {'sni_hostname': host}


async def probe(provider):
    started = time.monotonic()
    try:
        async with asyncio.timeout(12):
            route = provider.route('models') if isinstance(provider, Channel) else 'models'
            target_url = provider.base_url + '/' + route
            proxy_url = outbound_proxy.proxy_for(
                'third_party',
                target_url,
                override=getattr(provider, 'proxy_mode', 'inherit'),
            )
            url, headers, extensions = await (
                public_target(target_url, via_proxy=True) if proxy_url else public_target(target_url)
            )
            headers.update(authorization(provider), Accept='application/json')
            async with httpx.AsyncClient(
                trust_env=False,
                follow_redirects=False,
                **outbound_proxy.httpx_client_kwargs(proxy_url),
            ) as client:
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
                    gemini = getattr(provider, 'protocol', 'images') == 'gemini'
                    models = data.get('models' if gemini else 'data') if isinstance(data, dict) else None
                    if not isinstance(models, list):
                        raise ValueError('供应商未返回兼容的模型目录，请核对 API 地址')
                    entry = next((item for item in models if isinstance(item, dict) and (
                        item.get('name') == 'models/' + provider.model if gemini else item.get('id') == provider.model)), None)
                    listed = entry is not None
                    if listed and gemini and 'supportedGenerationMethods' in entry and 'generateContent' not in entry['supportedGenerationMethods']:
                        return {'status': 'failed', 'message': '模型目录未声明 generateContent，无法使用当前网关协议'}
    except (httpx.HTTPError, TimeoutError):
        return {'status': 'failed', 'message': NETWORK_ERROR}
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
        return {'status': 'failed', 'message': '供应商未返回有效的模型目录'}
    except ValueError as error:
        return {'status': 'failed', 'message': str(error)}
    found = []
    for row in models:
        if not isinstance(row, dict):
            continue
        value = row.get('name' if gemini else 'id')
        if isinstance(value, str):
            value = value.removeprefix('models/') if gemini else value
            if re.fullmatch(MODEL_PATTERN, value) and (not provider.api_key or provider.api_key not in value):
                found.append(value)
        if len(found) >= 200:
            break
    return {
        'status': 'ok' if listed else 'unverified',
        'elapsed_ms': round((time.monotonic() - started) * 1000),
        'models': found,
        'capabilities': provider.normalized_capabilities() if isinstance(provider, Channel) else {},
        'message': (
            f'认证成功，找到 {len(found)} 个模型（已匹配默认模型）。可直接勾选启用多个模型'
            if listed else f'连接成功，目录返回 {len(found)} 个模型（未列出当前模型 ID，仍可按网关实际权限调用）'
        ),
    }


async def read_config(request):
    content = bytearray()
    async for chunk in request.stream():
        content.extend(chunk)
        if len(content) > 65536:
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
        cap = provider.normalized_capabilities() if isinstance(provider, Channel) else Capabilities().model_dump()
        ratio = next((r for r in ('1:1', *cap['ratios']) if r in cap['ratios']), 'auto')
        resolution = next((s for s in ('1024', *cap['sizes']) if s in cap['sizes']), 'auto')
        size = resolve_size(provider, ratio, resolution) or 'auto'
        qualities = cap.get('qualities') or []
        quality = 'auto' if 'auto' in qualities else (qualities[0] if qualities else '')

        async def run(prompt, path, references=()):
            result = await backend.generate(
                ImageRequest(
                    prompt,
                    image_model=provider.model,
                    size=size,
                    quality=quality,
                    aspect_ratio=ratio,
                    resolution=resolution,
                    partial_images=0,
                    reference_paths=references,
                    transport='responses' if getattr(provider, 'protocol', 'images') == 'responses' else 'images',
                    response_model=provider.model if getattr(provider, 'protocol', 'images') == 'responses' else None,
                ),
                path,
            )
            checks.append({'kind': 'edit' if references else 'generate', **result.actual_image})

        try:
            image = root / 'sample.png'
            await run('Draw a simple green circle centered on a white background.', image)
            if cap['edit'] and cap['max_references']:
                await run('Change the green circle to blue; preserve its position.', root / 'edit.png', (image,))
        except BackendError as error:
            reason = API_ERRORS.get(error.code) or ERRORS.get(error.code) or '未收到完整可解码的图片'
            if error.detail:
                reason += f'（{error.detail}）'
            if error.request_id:
                reason += f' [request_id: {error.request_id}]'
            stage = '带图编辑' if checks else '文本生图'
            return {'status': 'failed', 'checks': checks, 'message': f'{stage}验证失败。{reason}'}
    summary = '、'.join(
        ('带图编辑' if item['kind'] == 'edit' else '文本生图') + f" {item['width']}×{item['height']}"
        for item in checks
    )
    return {
        'status': 'ok',
        'checks': checks,
        'elapsed_ms': round((time.monotonic() - started) * 1000),
        'message': '已验证供应商返回的可解码图像。' + summary,
    }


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
            save(
                studio,
                'image',
                old.profile_id if old else None,
                old.name if old else '图片 API',
                Channel(provider.base_url, provider.model, provider.api_key, **(old.options() if old else {})),
            )
        else:
            studio.set_setting(SETTING, asdict(provider))
        return connection_response(provider)

    @app.post('/api/settings/image-api/test')
    async def test_connection(request: Request, session=Depends(studio.require_user)):
        body = await read_config(request)
        if 'name' in body:
            from provider_profiles import test_profile
            result = await test_profile(studio, 'image', body)
        else:
            result = await probe(read_profile(body))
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
