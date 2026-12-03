"""Unit and integration tests for configurable outbound proxy routing."""
import base64
import importlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from PIL import Image

import image_backend
import image_provider
import outbound_proxy
import text_provider


class OutboundProxyPolicyTests(unittest.TestCase):
    def tearDown(self):
        outbound_proxy.configure(None)

    def test_env_defaults_and_validation(self):
        env = {
            'STUDIO_OUTBOUND_PROXY': 'http://127.0.0.1:7890/',
            'STUDIO_PROXY_CODEX_CLI': '1',
            'STUDIO_PROXY_FIRST_PARTY': 'true',
            'STUDIO_PROXY_THIRD_PARTY': 'false',
            'STUDIO_PROXY_BYPASS': 'agy.arcol.site, *.internal.test\n10.0.0.0/8',
        }
        with patch.dict(os.environ, env, clear=False):
            cfg = outbound_proxy.from_env()
        self.assertTrue(cfg.enabled)
        self.assertEqual(cfg.url, 'http://127.0.0.1:7890')
        self.assertTrue(cfg.codex_cli)
        self.assertTrue(cfg.first_party)
        self.assertFalse(cfg.third_party)
        self.assertEqual(cfg.bypass, ('agy.arcol.site', '*.internal.test', '10.0.0.0/8'))

        for bad in ('ftp://127.0.0.1:7890', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:99999', 'not-a-url'):
            with self.assertRaises(ValueError):
                outbound_proxy.normalize_proxy_url(bad)

    def test_bypass_loopback_and_per_channel_override(self):
        cfg = outbound_proxy.ProxyConfig(
            enabled=True,
            url='http://127.0.0.1:7890',
            codex_cli=True,
            first_party=True,
            third_party=True,
            bypass=('agy.arcol.site', '*.bridge.local', 'relay.example:8443', '198.51.100.0/24'),
        )
        # Normal first-party and third-party targets use the proxy.
        self.assertEqual(outbound_proxy.proxy_for('first_party', 'https://chatgpt.com/backend-api/codex/responses', config=cfg), 'http://127.0.0.1:7890')
        self.assertEqual(outbound_proxy.proxy_for('third_party', 'https://code28.ccwu.cc/v1/images/generations', config=cfg), 'http://127.0.0.1:7890')
        # Bypass rules exclude future agy bridge endpoints cleanly.
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://agy.arcol.site/v1beta/models', config=cfg))
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://node1.bridge.local/v1/images', config=cfg))
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://relay.example:8443/v1/images', config=cfg))
        self.assertEqual(outbound_proxy.proxy_for('third_party', 'https://relay.example:443/v1/images', config=cfg), 'http://127.0.0.1:7890')
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://198.51.100.42/v1/images', config=cfg))
        # Loopback is never proxied even with override='proxy'.
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'http://127.0.0.1:1455/auth/callback', override='proxy', config=cfg))
        self.assertIsNone(outbound_proxy.proxy_for('first_party', 'http://localhost:8788/api/health', override='proxy', config=cfg))
        # Per-channel override works in both directions.
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://code28.ccwu.cc/v1', override='direct', config=cfg))
        no_third = outbound_proxy.ProxyConfig(enabled=True, url='http://127.0.0.1:7890', third_party=False, bypass=('agy.arcol.site',))
        self.assertIsNone(outbound_proxy.proxy_for('third_party', 'https://code28.ccwu.cc/v1', config=no_third))
        self.assertEqual(outbound_proxy.proxy_for('third_party', 'https://code28.ccwu.cc/v1', override='proxy', config=no_third), 'http://127.0.0.1:7890')

    def test_codex_env_injection_and_cleanup(self):
        base_env = {'PATH': '/usr/bin', 'HTTP_PROXY': 'http://stale:1234', 'https_proxy': 'http://stale:1234'}
        enabled = outbound_proxy.ProxyConfig(
            enabled=True,
            url='http://127.0.0.1:7890',
            codex_cli=True,
            bypass=('agy.arcol.site', '*.arcol.site'),
        )
        injected = outbound_proxy.apply_codex_env(dict(base_env), config=enabled)
        self.assertEqual(injected['HTTP_PROXY'], 'http://127.0.0.1:7890')
        self.assertEqual(injected['HTTPS_PROXY'], 'http://127.0.0.1:7890')
        self.assertEqual(injected['ALL_PROXY'], 'http://127.0.0.1:7890')
        self.assertEqual(injected['https_proxy'], 'http://127.0.0.1:7890')
        self.assertEqual(injected['NO_PROXY'], 'localhost,127.0.0.1,::1,agy.arcol.site,.arcol.site')

        disabled = outbound_proxy.ProxyConfig(enabled=True, url='http://127.0.0.1:7890', codex_cli=False)
        stripped = outbound_proxy.apply_codex_env(dict(base_env), config=disabled)
        for key in outbound_proxy.PROXY_ENV_KEYS:
            self.assertNotIn(key, stripped)

    def test_redaction_preserves_password_on_unchanged_save(self):
        original = outbound_proxy.ProxyConfig(enabled=True, url='http://alice:super-secret@127.0.0.1:7890')
        view = original.public_view()
        self.assertEqual(view['url'], 'http://alice:***@127.0.0.1:7890')
        self.assertTrue(view['has_auth'])
        updated = outbound_proxy.parse_config({'enabled': True, 'url': view['url'], 'third_party': False}, base=original)
        self.assertEqual(updated.url, 'http://alice:super-secret@127.0.0.1:7890')
        self.assertFalse(updated.third_party)


class OutboundProxyWireTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        outbound_proxy.configure(None)

    async def test_public_target_preserves_hostname_via_proxy_while_blocking_private_ips(self):
        with self.assertRaises(ValueError):
            await image_provider.public_target('https://127.0.0.1/v1/models', via_proxy=True)
        with self.assertRaises(ValueError):
            await image_provider.public_target('https://localhost/v1/models', via_proxy=True)

        async def fake_public_dns(*args, **kwargs):
            return [(2, 1, 6, '', ('93.184.216.34', 443))]

        async def fake_private_dns(*args, **kwargs):
            return [(2, 1, 6, '', ('10.0.0.5', 443))]

        loop = __import__('asyncio').get_running_loop()
        with patch.object(loop, 'getaddrinfo', fake_public_dns):
            url, headers, ext = await image_provider.public_target('https://relay.example/v1/models', via_proxy=True)
            self.assertEqual(str(url), 'https://relay.example/v1/models')
            self.assertEqual(headers, {})
            self.assertEqual(ext, {})
        with patch.object(loop, 'getaddrinfo', fake_private_dns):
            with self.assertRaises(ValueError):
                await image_provider.public_target('https://rebind.example/v1/models', via_proxy=True)

    async def test_backend_image_and_text_providers_wire_proxy_kwarg(self):
        buf = io.BytesIO()
        Image.new('RGB', (32, 32), 'teal').save(buf, format='PNG')
        png = buf.getvalue()
        b64 = base64.b64encode(png).decode()
        captured_proxies = []
        native_client = httpx.AsyncClient

        def respond(request):
            if request.url.path.endswith('/models'):
                return httpx.Response(200, json={'data': [{'id': 'gpt-image-2'}]})
            if request.url.path.endswith('/chat/completions'):
                return httpx.Response(200, json={'choices': [{'message': {'content': 'polished text'}}]})
            return httpx.Response(200, json={'data': [{'b64_json': b64}]})

        def recording_client(*args, **kwargs):
            captured_proxies.append(kwargs.pop('proxy', None))
            kwargs['transport'] = httpx.MockTransport(respond)
            return native_client(*args, **kwargs)

        async def allow_target(url, *, via_proxy=False):
            return httpx.URL(url), {}, {}

        outbound_proxy.configure({
            'enabled': True,
            'url': 'http://127.0.0.1:7890',
            'codex_cli': True,
            'first_party': True,
            'third_party': True,
            'bypass': ['agy.arcol.site'],
        })

        ch_proxied = image_provider.parse_channel({
            'name': 'Relay', 'preset': 'compatible', 'protocol': 'images',
            'base_url': 'https://relay.example/v1', 'model': 'gpt-image-2',
            'auth': 'bearer', 'api_key': 'secret', 'proxy_mode': 'inherit',
        })
        ch_direct = image_provider.parse_channel({
            'name': 'Bridge', 'preset': 'compatible', 'protocol': 'images',
            'base_url': 'https://agy.arcol.site/v1', 'model': 'gpt-image-2',
            'auth': 'bearer', 'api_key': 'secret', 'proxy_mode': 'inherit',
        })
        ch_forced_direct = image_provider.parse_channel({
            'name': 'DirectRelay', 'preset': 'compatible', 'protocol': 'images',
            'base_url': 'https://relay.example/v1', 'model': 'gpt-image-2',
            'auth': 'bearer', 'api_key': 'secret', 'proxy_mode': 'direct',
        })
        tp = text_provider.parse({
            'base_url': 'https://text.example/v1', 'model': 'gpt-5',
            'protocol': 'chat', 'auth': 'bearer', 'api_key': 'secret',
        })

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(httpx, 'AsyncClient', recording_client), \
             patch('image_provider.public_target', allow_target), \
             patch('image_backend.public_target', allow_target), \
             patch('text_provider.public_target', allow_target):
            folder = Path(tmp)
            # 1) Third-party probe -> proxied
            self.assertEqual((await image_provider.probe(ch_proxied))['status'], 'ok')
            # 2) Third-party probe hitting bypass (agy.arcol.site) -> direct
            self.assertEqual((await image_provider.probe(ch_direct))['status'], 'ok')
            # 3) Third-party Backend generate -> proxied
            await image_backend.Backend(folder, provider=ch_proxied).generate(
                image_backend.ImageRequest('draw', partial_images=0), folder / 'a.png'
            )
            # 4) Third-party Backend with proxy_mode='direct' -> direct
            await image_backend.Backend(folder, provider=ch_forced_direct).generate(
                image_backend.ImageRequest('draw', partial_images=0), folder / 'b.png'
            )
            # 5) Text provider -> proxied
            res = await text_provider.complete(tp, 'sys', 'hello')
            self.assertEqual(res.text, 'polished text')
            # 6) First-party Backend -> proxied
            header = base64.urlsafe_b64encode(b'{"alg":"none"}').decode().rstrip('=')
            claims = base64.urlsafe_b64encode(json.dumps({'exp': 4102444800}).encode()).decode().rstrip('=')
            auth_file = folder / 'auth.json'
            auth_file.write_text(json.dumps({'tokens': {'access_token': f'{header}.{claims}.sig', 'account_id': 'acc'}}))
            await image_backend.Backend(folder).generate(
                image_backend.ImageRequest('draw', partial_images=0), folder / 'c.png'
            )

        self.assertEqual(
            captured_proxies,
            [
                'http://127.0.0.1:7890',  # probe proxied
                None,                     # probe bypassed (agy.arcol.site)
                'http://127.0.0.1:7890',  # backend third-party proxied
                None,                     # backend third-party proxy_mode=direct
                'http://127.0.0.1:7890',  # text provider proxied
                'http://127.0.0.1:7890',  # first-party subscription proxied
            ],
        )


class OutboundProxyApiTests(unittest.TestCase):
    def tearDown(self):
        outbound_proxy.configure(None)

    def test_settings_patch_probe_restart_and_export_exclusion(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(
            os.environ, {'STUDIO_DATA': temp, 'STUDIO_SETUP_TOKEN': 'proxy-test-token'}
        ):
            import app
            studio = importlib.reload(app)
            with TestClient(studio.app, base_url='https://image.test') as client:
                setup = client.post('/api/auth/setup', json={
                    'username': 'admin', 'password': 'test-proxy-password', 'setup_token': 'proxy-test-token',
                })
                headers = {'X-CSRF-Token': setup.json()['csrf'], 'Origin': 'https://image.test'}

                initial = client.get('/api/settings', headers=headers).json()
                self.assertIn('outbound_proxy', initial)
                self.assertFalse(initial['outbound_proxy']['enabled'])

                # Enabling without a URL must be rejected.
                bad = client.patch('/api/settings', json={'outbound_proxy': {'enabled': True, 'url': ''}}, headers=headers)
                self.assertEqual(bad.status_code, 400)

                # Save valid proxy config with bypass list.
                saved = client.patch('/api/settings', json={
                    'outbound_proxy': {
                        'enabled': True,
                        'url': 'http://127.0.0.1:7890',
                        'codex_cli': True,
                        'first_party': True,
                        'third_party': True,
                        'bypass': ['agy.arcol.site', '*.local'],
                    }
                }, headers=headers)
                self.assertEqual(saved.status_code, 200, saved.text)
                view = client.get('/api/settings', headers=headers).json()['outbound_proxy']
                self.assertTrue(view['enabled'])
                self.assertEqual(view['url'], 'http://127.0.0.1:7890')
                self.assertEqual(view['bypass'], ['agy.arcol.site', '*.local'])

                # codex_env() immediately reflects the new proxy config.
                cenv = studio.codex_env()
                self.assertEqual(cenv['HTTPS_PROXY'], 'http://127.0.0.1:7890')
                self.assertIn('agy.arcol.site', cenv['NO_PROXY'])

                # Portable preferences export must NOT include outbound_proxy.
                exported = client.get('/api/settings/preferences/export', headers=headers).json()
                self.assertNotIn('outbound_proxy', exported['preferences'])
                self.assertNotIn('127.0.0.1:7890', json.dumps(exported))

                # Test endpoint uses probe_proxy with submitted draft.
                async def fake_probe(cfg):
                    return {'status': 'ok', 'latency_ms': 42, 'exit_ip': '107.150.98.105', 'message': 'ok'}

                with patch('outbound_proxy.probe_proxy', fake_probe):
                    probed = client.post(
                        '/api/settings/outbound-proxy/test',
                        json={'url': 'http://127.0.0.1:7890'},
                        headers=headers,
                    )
                self.assertEqual(probed.status_code, 200)
                self.assertEqual(probed.json()['exit_ip'], '107.150.98.105')

                # Reload / re-initialize restores persisted proxy settings.
                outbound_proxy.configure(None)
                studio.initialize()
                self.assertTrue(outbound_proxy.current().enabled)
                self.assertEqual(outbound_proxy.current().url, 'http://127.0.0.1:7890')
