"""Tests for frequent reference aggregation and enriched asset info payloads."""
import importlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image


def _png_bytes(color=(90, 120, 80), size=(64, 64)):
    buf = io.BytesIO()
    Image.new('RGB', size, color).save(buf, format='PNG')
    return buf.getvalue()


class PickerAndInfoTests(unittest.TestCase):
    def test_frequent_references_and_enriched_asset_info(self):
        with tempfile.TemporaryDirectory() as temp:
            with patch.dict(os.environ, {'STUDIO_DATA': temp, 'STUDIO_SETUP_TOKEN': 'picker-info-token'}):
                import app
                studio = importlib.reload(app)
                with TestClient(studio.app, base_url='https://image.test') as client:
                    setup = client.post('/api/auth/setup', json={
                        'username': 'admin', 'password': 'test-picker-password', 'setup_token': 'picker-info-token',
                    })
                    headers = {'X-CSRF-Token': setup.json()['csrf'], 'Origin': 'https://image.test'}
                    studio.set_setting('paused', True)

                    # Upload two reference images
                    r1 = client.post('/api/assets', files={'file': ('ref-a.png', _png_bytes((200, 80, 60)), 'image/png')}, headers=headers).json()['asset']
                    r2 = client.post('/api/assets', files={'file': ('ref-b.png', _png_bytes((60, 120, 210)), 'image/png')}, headers=headers).json()['asset']

                    # Create a nested folder hierarchy: 角色设定 / 封面
                    root_fid = client.post('/api/library/operations', json={'operation_id': 'op-create-root-1', 'action': 'create', 'name': '角色设定', 'target': ''}, headers=headers).json()['folder']
                    sub_fid = client.post('/api/library/operations', json={'operation_id': 'op-create-sub-1', 'action': 'create', 'name': '封面', 'target': root_fid}, headers=headers).json()['folder']

                    # Create a template using r1
                    tpl = client.post('/api/templates', json={'title': '角色卡', 'text': '全身立绘', 'refs': [r1['id']]}, headers=headers).json()
                    self.assertIn('id', tpl)

                    # Submit two jobs referencing r1 (twice) and r2 (once), into nested folder sub_fid
                    async def fake_command(*args, **kwargs):
                        return 0, 'Logged in using ChatGPT'
                    with patch.object(studio, 'command', side_effect=fake_command):
                        j1 = client.post('/api/jobs', json={'prompt': '海边灯塔', 'refs': [r1['id'], r2['id']], 'folder_id': sub_fid}, headers=headers).json()
                        j2 = client.post('/api/jobs', json={'prompt': '森林木屋', 'refs': [r1['id']], 'folder_id': sub_fid}, headers=headers).json()
                    self.assertEqual(len(j1['ids']), 1)
                    self.assertEqual(len(j2['ids']), 1)

                    # Frequent references: r1 used 3 times (1 template + 2 jobs), r2 used 1 time
                    freq = client.get('/api/assets/frequent-references?limit=10', headers=headers)
                    self.assertEqual(freq.status_code, 200)
                    items = freq.json()['items']
                    self.assertEqual([x['id'] for x in items], [r1['id'], r2['id']])
                    self.assertEqual(items[0]['usage_count'], 3)
                    self.assertEqual(items[1]['usage_count'], 1)

                    # Simulate a generated output attached to j1 in sub_fid
                    out_path = Path(temp) / 'tmp' / 'gen-out.png'
                    out_path.write_bytes(_png_bytes((40, 160, 110), (128, 128)))
                    out_asset, _ = studio.store_image_path(out_path, 'lighthouse.png', kind='generated', job_id=j1['ids'][0])
                    studio.write('UPDATE assets SET folder_id=? WHERE id=?', (sub_fid, out_asset['id']))

                    # Enriched info for generated asset includes real nested folder & resolved ref_assets
                    info = client.get(f"/api/assets/{out_asset['id']}/info", headers=headers).json()
                    self.assertEqual(info['folder']['id'], sub_fid)
                    self.assertEqual(info['folder']['name'], '封面')
                    self.assertEqual(info['folder']['path'], ['角色设定', '封面'])
                    self.assertEqual([a['id'] for a in info['ref_assets']], [r1['id'], r2['id']])

                    # Enriched info for uploaded reference includes usage_count
                    ref_info = client.get(f"/api/assets/{r1['id']}/info", headers=headers).json()
                    self.assertIsNone(ref_info['job'])
                    self.assertEqual(ref_info['usage_count'], 3)

                    # Deleting r2 removes it from frequent-references immediately
                    self.assertEqual(client.delete(f"/api/assets/{r2['id']}", headers=headers).status_code, 200)
                    freq_after = client.get('/api/assets/frequent-references?limit=10', headers=headers).json()['items']
                    self.assertEqual([x['id'] for x in freq_after], [r1['id']])
