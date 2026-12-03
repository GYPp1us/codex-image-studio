"""Tests for multi-account Codex CLI subscriptions and zero-disruption legacy adoption."""
import base64
import importlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import codex_accounts


def _fake_jwt(email='user@example.com', plan='plus', exp=4102444800):
    header = base64.urlsafe_b64encode(b'{"alg":"none"}').decode().rstrip('=')
    payload = base64.urlsafe_b64encode(json.dumps({
        'exp': exp,
        'https://api.openai.com/profile': {'email': email},
        'https://api.openai.com/auth': {'chatgpt_plan_type': plan},
    }).encode()).decode().rstrip('=')
    return f'{header}.{payload}.sig'


class CodexAccountsTests(unittest.TestCase):
    def test_existing_production_codex_home_is_adopted_without_modification(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp)
            legacy_codex = data / 'codex'
            legacy_codex.mkdir(mode=0o700)
            original_config = '# custom production config\nmodel = "gpt-6.1-sol"\n'
            original_auth = json.dumps({
                'tokens': {
                    'access_token': _fake_jwt('prod-owner@arcol.site', 'pro'),
                    'refresh_token': 'keep-refresh-token',
                    'account_id': 'acct-prod-123456',
                }
            })
            (legacy_codex / 'config.toml').write_text(original_config, encoding='utf-8')
            (legacy_codex / 'auth.json').write_text(original_auth, encoding='utf-8')

            with patch.dict(os.environ, {'STUDIO_DATA': temp, 'STUDIO_SETUP_TOKEN': 'sub-test-token'}):
                import app
                studio = importlib.reload(app)
                with TestClient(studio.app, base_url='https://image.test') as client:
                    setup = client.post('/api/auth/setup', json={
                        'username': 'admin', 'password': 'test-sub-password', 'setup_token': 'sub-test-token',
                    })
                    headers = {'X-CSRF-Token': setup.json()['csrf'], 'Origin': 'https://image.test'}
                    studio.set_setting('paused', True)

                    # Existing production auth.json and config.toml must remain untouched byte-for-byte.
                    self.assertEqual((legacy_codex / 'config.toml').read_text(encoding='utf-8'), original_config)
                    self.assertEqual((legacy_codex / 'auth.json').read_text(encoding='utf-8'), original_auth)

                    settings = client.get('/api/settings', headers=headers).json()
                    accounts = settings['codex_accounts']
                    self.assertEqual(len(accounts), 1)
                    self.assertEqual(accounts[0]['id'], 'default')
                    self.assertTrue(accounts[0]['is_default_home'])
                    self.assertTrue(accounts[0]['active'])
                    self.assertTrue(accounts[0]['authenticated'])
                    self.assertIn('pr***r@arcol.site', accounts[0]['account_hint'])
                    self.assertIn('Pro', accounts[0]['account_hint'])
                    # Token secrets must never leak into API responses.
                    self.assertNotIn('keep-refresh-token', json.dumps(settings))

                    # Create a second isolated Codex subscription account.
                    second = client.post('/api/settings/codex-accounts', json={'name': '备用 Team 号'}, headers=headers).json()
                    self.assertTrue(second['id'].startswith('sub-'))
                    self.assertFalse(second['is_default_home'])
                    self.assertFalse(second['authenticated'])

                    second_home = codex_accounts.home_for(studio, second['id'], strict=True)
                    self.assertNotEqual(second_home.resolve(), legacy_codex.resolve())
                    self.assertTrue((second_home / 'config.toml').is_file())

                    # Write isolated credentials to second account & verify storage/env isolation.
                    (second_home / 'auth.json').write_text(json.dumps({
                        'tokens': {'access_token': _fake_jwt('alt@example.com', 'team'), 'account_id': 'acct-alt-999'}
                    }), encoding='utf-8')
                    (second_home / 'generated_images').mkdir(exist_ok=True)
                    (second_home / 'generated_images' / 'sample.bin').write_bytes(b'x' * 2048)
                    usage = studio.STORAGE.usage(True)
                    self.assertGreaterEqual(usage['groups']['runtime_images'], 2048)

                    # Select second account as active default and submit a job.
                    sel = client.post(f"/api/settings/codex-accounts/{second['id']}/select", headers=headers)
                    self.assertEqual(sel.status_code, 200)
                    self.assertEqual(Path(studio.codex_env()['CODEX_HOME']).resolve(), second_home.resolve())

                    seen_homes = []
                    async def fake_command(*args, codex_home=None, **kwargs):
                        seen_homes.append(Path(codex_home).resolve() if codex_home else None)
                        return 0, 'Logged in using ChatGPT'
                    with patch.object(studio, 'command', side_effect=fake_command):
                        post_job = client.post('/api/jobs', json={'prompt': '画一棵雪松', 'ratio': '1:1'}, headers=headers)
                    self.assertEqual(post_job.status_code, 200, post_job.text)
                    job_resp = post_job.json()
                    self.assertEqual(seen_homes, [second_home.resolve()])
                    job = client.get('/api/jobs/' + job_resp['ids'][0], headers=headers).json()
                    self.assertEqual(job['options']['generation']['image_backend']['subscription_id'], second['id'])
                    self.assertEqual(codex_accounts.home_for_options(studio, job['options']).resolve(), second_home.resolve())

                    # Legacy job without subscription_id falls back to original `$STUDIO_DATA/codex`.
                    self.assertEqual(codex_accounts.home_for_options(studio, {}).resolve(), legacy_codex.resolve())

                    # Portable preferences export must omit subscription_id.
                    exported = client.get('/api/settings/preferences/export', headers=headers).json()
                    self.assertNotIn('subscription_id', exported['preferences'].get('image_backend', {}))

                    # Default account cannot be deleted; secondary account can be renamed, logged out & deleted.
                    self.assertEqual(client.delete('/api/settings/codex-accounts/default', headers=headers).status_code, 400)
                    renamed = client.patch(f"/api/settings/codex-accounts/{second['id']}", json={'name': '小号 Plus'}, headers=headers).json()
                    self.assertEqual(renamed['name'], '小号 Plus')
                    logged_out = client.post(f"/api/settings/codex-accounts/{second['id']}/logout", headers=headers).json()
                    self.assertFalse(logged_out['authenticated'])
                    self.assertEqual(client.delete(f"/api/settings/codex-accounts/{second['id']}", headers=headers).status_code, 200)
                    self.assertFalse(second_home.exists())
                    # Deleting the active secondary account restores default cleanly without touching legacy auth.
                    self.assertEqual(codex_accounts.active_account(studio)['id'], 'default')
                    self.assertEqual((legacy_codex / 'auth.json').read_text(encoding='utf-8'), original_auth)
