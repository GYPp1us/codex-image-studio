"""Configurable outbound proxy routing for Codex CLI, first-party and third-party requests.

Design goals:
- Keep proxy selection optional per traffic class (`codex_cli`, `first_party`, `third_party`)
  plus per-host `bypass` rules and per-channel `proxy_mode` overrides, so local/bridge
  endpoints (such as a future agy bridge layer) can always be excluded cleanly.
- Never route loopback addresses (`127.0.0.1`, `localhost`, `::1`, `0.0.0.0`) through a proxy.
- Support environment-variable defaults (`STUDIO_OUTBOUND_PROXY`, `STUDIO_PROXY_*`) while
  allowing runtime overrides persisted in SQLite settings.
"""
from __future__ import annotations

import ipaddress
import os
import re
import time
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlsplit, urlunsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

ALLOWED_SCHEMES = frozenset({'http', 'https', 'socks5', 'socks5h'})
PROXY_MODES = frozenset({'inherit', 'direct', 'proxy'})
PROXY_ENV_KEYS = ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
                  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy')
LOOPBACK_HOSTS = frozenset({'localhost', '127.0.0.1', '::1', '0.0.0.0'})
MAX_BYPASS_ENTRIES = 64

ProxyMode = Literal['inherit', 'direct', 'proxy']


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in ('0', 'false', 'no', 'off')


def normalize_proxy_url(raw: str | None) -> str:
    """Validate and normalize an outbound proxy URL. Empty string disables proxying."""
    if raw is None:
        return ''
    if not isinstance(raw, str):
        raise ValueError('代理地址必须是字符串')
    text = raw.strip()
    if not text:
        return ''
    if len(text) > 512 or any(ord(ch) < 33 for ch in text):
        raise ValueError('代理地址包含非法空白或控制字符')
    parts = urlsplit(text)
    scheme = (parts.scheme or '').lower()
    if scheme not in ALLOWED_SCHEMES:
        raise ValueError('代理协议仅支持 http://、https://、socks5:// 或 socks5h://')
    if not parts.hostname:
        raise ValueError('请填写有效的代理主机与端口，例如 http://127.0.0.1:7890')
    try:
        port = parts.port
    except ValueError:
        raise ValueError('代理端口无效') from None
    if port is not None and not 1 <= port <= 65535:
        raise ValueError('代理端口需在 1 至 65535 之间')
    if parts.path not in ('', '/') or parts.query or parts.fragment:
        raise ValueError('代理地址不应包含路径、查询参数或片段')
    # Preserve normalized scheme and netloc without trailing slash.
    return urlunsplit((scheme, parts.netloc, '', '', ''))


def normalize_bypass(entries) -> list[str]:
    """Normalize a list or comma/newline-delimited string of host/CIDR bypass rules."""
    if entries is None:
        return []
    if isinstance(entries, str):
        raw_items = re.split(r'[\s,;]+', entries)
    elif isinstance(entries, (list, tuple)):
        raw_items = list(entries)
    else:
        raise ValueError('直连排除列表格式无效')
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        if not isinstance(item, str):
            raise ValueError('直连排除项必须是字符串')
        token = item.strip().lower()
        if not token:
            continue
        if len(token) > 253 or any(ord(ch) < 33 for ch in token):
            raise ValueError('直连排除项包含非法字符：' + token[:40])
        if '://' in token:
            # Allow pasting full URLs by extracting host[:port].
            parsed = urlsplit(token)
            if not parsed.hostname:
                raise ValueError('无法识别的直连排除地址：' + token[:40])
            host = f'[{parsed.hostname}]' if ':' in parsed.hostname else parsed.hostname
            token = f'{host}:{parsed.port}' if parsed.port else host
        if token not in seen:
            seen.add(token)
            cleaned.append(token)
        if len(cleaned) > MAX_BYPASS_ENTRIES:
            raise ValueError(f'直连排除列表最多支持 {MAX_BYPASS_ENTRIES} 项')
    return cleaned


def redact_proxy_url(url: str) -> str:
    """Mask embedded username/password in a proxy URL for UI display and logs."""
    if not url:
        return ''
    parts = urlsplit(url)
    if parts.username is None and parts.password is None:
        return url
    host = f'[{parts.hostname}]' if parts.hostname and ':' in parts.hostname else (parts.hostname or '')
    hostport = f'{host}:{parts.port}' if parts.port else host
    user = parts.username or ''
    auth = f'{user}:***@' if parts.password is not None else (f'{user}@' if user else '')
    return urlunsplit((parts.scheme, auth + hostport, '', '', ''))


def has_proxy_auth(url: str) -> bool:
    if not url:
        return False
    parts = urlsplit(url)
    return parts.password is not None or parts.username is not None


@dataclass(frozen=True)
class ProxyConfig:
    """Resolved runtime configuration for outbound proxy routing."""

    enabled: bool = False
    url: str = ''
    codex_cli: bool = True
    first_party: bool = True
    third_party: bool = True
    bypass: tuple[str, ...] = field(default_factory=tuple)
    from_env: bool = False

    def to_storage(self) -> dict:
        return {
            'enabled': bool(self.enabled),
            'url': self.url,
            'codex_cli': bool(self.codex_cli),
            'first_party': bool(self.first_party),
            'third_party': bool(self.third_party),
            'bypass': list(self.bypass),
        }

    def public_view(self) -> dict:
        return {
            'enabled': bool(self.enabled),
            'url': redact_proxy_url(self.url),
            'has_auth': has_proxy_auth(self.url),
            'codex_cli': bool(self.codex_cli),
            'first_party': bool(self.first_party),
            'third_party': bool(self.third_party),
            'bypass': list(self.bypass),
            'from_env': bool(self.from_env),
        }


class OutboundProxyPatch(BaseModel):
    """Validated PATCH payload for `/api/settings` -> `outbound_proxy`."""

    model_config = ConfigDict(extra='forbid')

    enabled: bool | None = None
    url: str | None = Field(default=None, max_length=512)
    codex_cli: bool | None = None
    first_party: bool | None = None
    third_party: bool | None = None
    bypass: list[str] | str | None = None

    @field_validator('url')
    @classmethod
    def check_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return normalize_proxy_url(value)

    @field_validator('bypass')
    @classmethod
    def check_bypass(cls, value):
        if value is None:
            return None
        return normalize_bypass(value)


def from_env() -> ProxyConfig:
    """Build default proxy configuration from process environment variables."""
    raw_url = os.getenv('STUDIO_OUTBOUND_PROXY', '').strip()
    url = normalize_proxy_url(raw_url) if raw_url else ''
    enabled = _parse_bool_env('STUDIO_PROXY_ENABLED', bool(url))
    return ProxyConfig(
        enabled=bool(enabled and url),
        url=url,
        codex_cli=_parse_bool_env('STUDIO_PROXY_CODEX_CLI', True),
        first_party=_parse_bool_env('STUDIO_PROXY_FIRST_PARTY', True),
        third_party=_parse_bool_env('STUDIO_PROXY_THIRD_PARTY', True),
        bypass=tuple(normalize_bypass(os.getenv('STUDIO_PROXY_BYPASS', ''))),
        from_env=bool(url),
    )


def parse_config(raw: dict | None, *, base: ProxyConfig | None = None) -> ProxyConfig:
    """Merge persisted or PATCH dict onto a base ProxyConfig (defaults to env config)."""
    default = base if base is not None else from_env()
    if not isinstance(raw, dict):
        return default
    url_raw = raw.get('url', default.url)
    # If the client submits the redacted mask unchanged, preserve the existing authenticated URL.
    if isinstance(url_raw, str) and '***@' in url_raw and redact_proxy_url(default.url) == url_raw.strip():
        url = default.url
    else:
        url = normalize_proxy_url(url_raw)
    enabled = bool(raw.get('enabled', default.enabled))
    if enabled and not url:
        raise ValueError('启用出站代理前请先填写有效的代理地址')
    bypass = tuple(normalize_bypass(raw['bypass'])) if 'bypass' in raw and raw['bypass'] is not None else default.bypass
    return ProxyConfig(
        enabled=enabled,
        url=url,
        codex_cli=bool(raw.get('codex_cli', default.codex_cli)),
        first_party=bool(raw.get('first_party', default.first_party)),
        third_party=bool(raw.get('third_party', default.third_party)),
        bypass=bypass,
        from_env=False,
    )


_ACTIVE_CONFIG: ProxyConfig | None = None


def configure(raw: dict | ProxyConfig | None) -> ProxyConfig:
    """Update the process-wide active proxy configuration (called on startup and settings save)."""
    global _ACTIVE_CONFIG
    if isinstance(raw, ProxyConfig):
        _ACTIVE_CONFIG = raw
    elif raw is None:
        _ACTIVE_CONFIG = None
    else:
        _ACTIVE_CONFIG = parse_config(raw, base=from_env())
    return current()


def current() -> ProxyConfig:
    """Return the active ProxyConfig, falling back to environment defaults if unconfigured."""
    return _ACTIVE_CONFIG if _ACTIVE_CONFIG is not None else from_env()


def is_loopback_host(host: str | None) -> bool:
    if not host:
        return True
    cleaned = host.strip().lower().rstrip('.')
    if cleaned in LOOPBACK_HOSTS or cleaned.endswith('.localhost'):
        return True
    try:
        ip = ipaddress.ip_address(cleaned)
        return ip.is_loopback or ip.is_unspecified
    except ValueError:
        return False


def _match_bypass_rule(host: str, port: int | None, rule: str) -> bool:
    token = rule.strip().lower()
    if not token:
        return False
    if token == '*':
        return True
    # CIDR match for IP targets.
    if '/' in token:
        try:
            net = ipaddress.ip_network(token, strict=False)
            ip = ipaddress.ip_address(host)
            return ip in net
        except ValueError:
            return False
    # Optional host:port match (supports bracketed IPv6 like [::1]:8080).
    rule_host = token
    rule_port: int | None = None
    if token.startswith('['):
        end = token.find(']')
        if end > 1:
            rule_host = token[1:end]
            if token[end + 1:].startswith(':'):
                try:
                    rule_port = int(token[end + 2:])
                except ValueError:
                    return False
    elif token.count(':') == 1:
        h, p = token.rsplit(':', 1)
        if p.isdigit():
            rule_host, rule_port = h, int(p)
    if rule_port is not None and port != rule_port:
        return False
    rule_host = rule_host.rstrip('.')
    if rule_host.startswith('*.'):
        suffix = rule_host[1:]  # ".example.com"
        return host == suffix[1:] or host.endswith(suffix)
    if rule_host.startswith('.'):
        return host == rule_host[1:] or host.endswith(rule_host)
    return host == rule_host


def should_bypass(target_url: str, bypass: tuple[str, ...] | list[str]) -> bool:
    """Return True if `target_url` must connect directly and never use the proxy."""
    parts = urlsplit(target_url)
    host = (parts.hostname or '').strip().lower().rstrip('.')
    if is_loopback_host(host):
        return True
    default_port = 443 if parts.scheme == 'https' else (80 if parts.scheme == 'http' else None)
    try:
        port = parts.port or default_port
    except ValueError:
        port = default_port
    return any(_match_bypass_rule(host, port, rule) for rule in bypass)


def proxy_for(
    category: Literal['first_party', 'third_party'],
    target_url: str,
    *,
    override: str = 'inherit',
    config: ProxyConfig | None = None,
) -> str | None:
    """Resolve the proxy URL for an outbound HTTP request, or None for direct connection."""
    cfg = config if config is not None else current()
    if not cfg.enabled or not cfg.url:
        return None
    parts = urlsplit(target_url)
    if is_loopback_host(parts.hostname):
        # Never proxy loopback addresses even under per-channel overrides.
        return None
    mode = override if override in PROXY_MODES else 'inherit'
    if mode == 'direct':
        return None
    if mode == 'proxy':
        return cfg.url
    category_enabled = cfg.first_party if category == 'first_party' else cfg.third_party
    if not category_enabled:
        return None
    if should_bypass(target_url, cfg.bypass):
        return None
    return cfg.url


def no_proxy_value(bypass: tuple[str, ...] | list[str]) -> str:
    """Format a standards-compatible NO_PROXY string for subprocesses like Codex CLI."""
    items = ['localhost', '127.0.0.1', '::1']
    for entry in bypass:
        normalized = entry.strip()
        if normalized.startswith('*.'):
            # Most HTTP clients (Node/Rust/curl) accept leading dot ".example.com" for subdomains.
            normalized = normalized[1:]
        if normalized and normalized not in items:
            items.append(normalized)
    return ','.join(items)


def apply_codex_env(env: dict[str, str], *, config: ProxyConfig | None = None) -> dict[str, str]:
    """Inject or strip proxy environment variables for Codex CLI child processes."""
    cfg = config if config is not None else current()
    for key in PROXY_ENV_KEYS:
        env.pop(key, None)
    if cfg.enabled and cfg.url and cfg.codex_cli:
        no_proxy = no_proxy_value(cfg.bypass)
        env.update(
            HTTP_PROXY=cfg.url,
            HTTPS_PROXY=cfg.url,
            ALL_PROXY=cfg.url,
            NO_PROXY=no_proxy,
            http_proxy=cfg.url,
            https_proxy=cfg.url,
            all_proxy=cfg.url,
            no_proxy=no_proxy,
        )
    return env


def httpx_client_kwargs(proxy_url: str | None) -> dict:
    """Return extra keyword arguments for httpx.AsyncClient when a proxy is active."""
    return {'proxy': proxy_url} if proxy_url else {}


async def probe_proxy(config: ProxyConfig | None = None) -> dict:
    """Verify outbound proxy connectivity and report exit IP / latency."""
    cfg = config if config is not None else current()
    if not cfg.url:
        return {'status': 'failed', 'message': '请先填写代理地址'}
    started = time.monotonic()
    try:
        async with httpx.AsyncClient(
            proxy=cfg.url,
            trust_env=False,
            follow_redirects=False,
            timeout=httpx.Timeout(12, connect=8),
        ) as client:
            exit_ip = ''
            try:
                resp = await client.get('https://api.ipify.org?format=json', headers={'Accept': 'application/json'})
                if resp.is_success:
                    data = resp.json()
                    if isinstance(data, dict) and isinstance(data.get('ip'), str):
                        exit_ip = data['ip'].strip()[:64]
            except (httpx.HTTPError, ValueError):
                resp = None
            if not exit_ip:
                fallback = await client.get('https://chatgpt.com/robots.txt')
                if fallback.status_code >= 500:
                    return {'status': 'failed', 'message': f'经代理访问上游返回 HTTP {fallback.status_code}'}
    except ImportError:
        return {'status': 'failed', 'message': 'SOCKS5 代理需要安装 socksio，建议改用 http:// 混合端口（如 http://127.0.0.1:7890）'}
    except (httpx.ProxyError, httpx.ConnectError):
        return {'status': 'failed', 'message': f'无法连接代理 {redact_proxy_url(cfg.url)}，请确认代理服务已启动'}
    except httpx.TimeoutException:
        return {'status': 'failed', 'message': '经代理探测超时，请检查上游节点连通性'}
    except httpx.HTTPError as exc:
        return {'status': 'failed', 'message': f'代理测试失败：{type(exc).__name__}'}
    ms = round((time.monotonic() - started) * 1000)
    detail = f'代理连通正常（{ms} ms' + (f'，出口 IP {exit_ip}）' if exit_ip else '）')
    return {'status': 'ok', 'latency_ms': ms, 'exit_ip': exit_ip, 'message': detail}
