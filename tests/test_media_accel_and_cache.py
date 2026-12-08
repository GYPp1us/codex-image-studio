import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient
from PIL import Image


def _make_png_bytes(width=64, height=64, color=(93, 115, 80)):
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


class MediaAccelAndCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls._data_dir = Path(cls._tmp.name) / "data"
        cls._data_dir.mkdir(parents=True, exist_ok=True)
        cls._prev_data = os.environ.get("STUDIO_DATA")
        cls._prev_token = os.environ.get("STUDIO_SETUP_TOKEN")
        os.environ["STUDIO_DATA"] = str(cls._data_dir)
        os.environ["STUDIO_SETUP_TOKEN"] = "accel-test-token-123456"

        import importlib
        import app as app_mod

        cls.app_mod = importlib.reload(app_mod)
        cls.client = TestClient(cls.app_mod.app)
        cls.client.__enter__()

        r = cls.client.post(
            "/api/auth/setup",
            json={
                "username": "perfuser",
                "password": "perf-password-1234",
                "setup_token": "accel-test-token-123456",
            },
        )
        assert r.status_code == 200, r.text
        cls.csrf = r.json()["csrf"]

        up = cls.client.post(
            "/api/assets",
            files={"file": ("sample.png", _make_png_bytes(), "image/png")},
            headers={"X-CSRF-Token": cls.csrf},
        )
        assert up.status_code == 200, up.text
        cls.asset_id = up.json()["asset"]["id"]

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)
        if cls._prev_data is None:
            os.environ.pop("STUDIO_DATA", None)
        else:
            os.environ["STUDIO_DATA"] = cls._prev_data
        if cls._prev_token is None:
            os.environ.pop("STUDIO_SETUP_TOKEN", None)
        else:
            os.environ["STUDIO_SETUP_TOKEN"] = cls._prev_token
        cls._tmp.cleanup()

    def test_01_media_returns_private_immutable_cache_headers_and_no_store_for_download(self):
        with mock.patch.object(self.app_mod, "MEDIA_ACCEL_PREFIX", ""):
            orig = self.client.get(f"/media/{self.asset_id}")
            self.assertEqual(orig.status_code, 200)
            self.assertEqual(orig.headers.get("cache-control"), "private, max-age=31536000, immutable")
            self.assertEqual(orig.headers.get("content-type"), "image/png")
            self.assertIsNone(orig.headers.get("x-accel-redirect"))
            self.assertGreater(len(orig.content), 0)

            thumb = self.client.get(f"/media/{self.asset_id}?thumbnail=1")
            self.assertEqual(thumb.status_code, 200)
            self.assertEqual(thumb.headers.get("cache-control"), "private, max-age=31536000, immutable")
            self.assertEqual(thumb.headers.get("content-type"), "image/webp")

            preview = self.client.get(f"/media/{self.asset_id}?preview=1")
            self.assertEqual(preview.status_code, 200)
            self.assertEqual(preview.headers.get("cache-control"), "private, max-age=31536000, immutable")

            dl = self.client.get(f"/media/{self.asset_id}?download=1")
            self.assertEqual(dl.status_code, 200)
            self.assertEqual(dl.headers.get("cache-control"), "no-store")
            self.assertIn("attachment", dl.headers.get("content-disposition", ""))

    def test_02_media_accel_redirect_emits_internal_path_and_empty_body(self):
        with mock.patch.object(self.app_mod, "MEDIA_ACCEL_PREFIX", "/_internal_media"):
            orig = self.client.get(f"/media/{self.asset_id}")
            self.assertEqual(orig.status_code, 200)
            self.assertEqual(orig.content, b"")
            self.assertEqual(orig.headers.get("x-accel-redirect"), f"/_internal_media/assets/{self.asset_id}.png")
            self.assertEqual(orig.headers.get("cache-control"), "private, max-age=31536000, immutable")
            self.assertEqual(orig.headers.get("content-type"), "image/png")

            thumb = self.client.get(f"/media/{self.asset_id}?thumbnail=1")
            self.assertEqual(thumb.status_code, 200)
            self.assertEqual(thumb.content, b"")
            self.assertEqual(thumb.headers.get("x-accel-redirect"), f"/_internal_media/thumbs/{self.asset_id}.webp")
            self.assertEqual(thumb.headers.get("cache-control"), "private, max-age=31536000, immutable")
            self.assertEqual(thumb.headers.get("content-type"), "image/webp")

            dl = self.client.get(f"/media/{self.asset_id}?download=1")
            self.assertEqual(dl.status_code, 200)
            self.assertEqual(dl.content, b"")
            self.assertEqual(dl.headers.get("x-accel-redirect"), f"/_internal_media/assets/{self.asset_id}.png")
            self.assertEqual(dl.headers.get("cache-control"), "no-store")
            self.assertIn("attachment", dl.headers.get("content-disposition", ""))

    def test_03_media_accel_rejects_non_media_subdirectories(self):
        secret = self.app_mod.DATA / "codex" / "dummy.png"
        secret.parent.mkdir(parents=True, exist_ok=True)
        secret.write_bytes(_make_png_bytes(8, 8))
        self.app_mod.write(
            "INSERT INTO assets(id,sha,path,kind,name,width,height,bytes,created) VALUES (?,?,?,?,?,?,?,?,?)",
            ("secret-probe", "deadbeef", str(secret), "reference", "secret.png", 8, 8, secret.stat().st_size, 1),
        )
        with mock.patch.object(self.app_mod, "MEDIA_ACCEL_PREFIX", "/_internal_media"):
            resp = self.client.get("/media/secret-probe")
            self.assertEqual(resp.status_code, 200)
            self.assertIsNone(resp.headers.get("x-accel-redirect"))

    def test_04_link_probe_and_ping_match_media_data_plane_and_bypass_storage_quota(self):
        before_usage = self.app_mod.STORAGE.usage(True)["bytes"]
        with mock.patch.object(self.app_mod, "MEDIA_ACCEL_PREFIX", ""):
            ping = self.client.get("/api/network/ping")
            self.assertEqual(ping.status_code, 200)
            self.assertEqual(ping.json()["ok"], True)
            self.assertEqual(ping.json()["accel"], False)
            self.assertIn("no-store", ping.headers.get("cache-control", ""))

            thumb = self.client.get("/media/link-probe?profile=thumbnail")
            self.assertEqual(thumb.status_code, 200)
            self.assertEqual(len(thumb.content), 128 * 1024)
            self.assertIn("no-store", thumb.headers.get("cache-control", ""))
            self.assertEqual(thumb.headers.get("x-studio-data-plane"), "direct")
            self.assertEqual(thumb.headers.get("x-studio-link-probe"), "1")

            orig = self.client.get("/media/link-probe?profile=original")
            self.assertEqual(orig.status_code, 200)
            self.assertEqual(len(orig.content), 2 * 1024 * 1024)
            self.assertIn("no-store", orig.headers.get("cache-control", ""))
            self.assertEqual(orig.headers.get("x-studio-data-plane"), "direct")

        with mock.patch.object(self.app_mod, "MEDIA_ACCEL_PREFIX", "/_internal_media"):
            ping_accel = self.client.get("/api/network/ping")
            self.assertEqual(ping_accel.json()["accel"], True)

            orig_accel = self.client.get("/media/link-probe?profile=original")
            self.assertEqual(orig_accel.status_code, 200)
            self.assertEqual(orig_accel.content, b"")
            self.assertEqual(orig_accel.headers.get("x-accel-redirect"), "/_internal_media/assets/_link_probe_2m.bin")
            self.assertEqual(orig_accel.headers.get("x-studio-data-plane"), "x-accel")
            self.assertIn("no-store", orig_accel.headers.get("cache-control", ""))

            thumb_accel = self.client.get("/media/link-probe?profile=thumbnail")
            self.assertEqual(thumb_accel.status_code, 200)
            self.assertEqual(thumb_accel.content, b"")
            self.assertEqual(thumb_accel.headers.get("x-accel-redirect"), "/_internal_media/thumbs/_link_probe_128k.bin")
            self.assertEqual(thumb_accel.headers.get("x-studio-data-plane"), "x-accel")

        # Link probe files must not inflate user storage accounting
        after_usage = self.app_mod.STORAGE.usage(True)["bytes"]
        self.assertEqual(after_usage, before_usage)

    def test_05_logout_emits_clear_site_data_cache_and_blocks_media_and_probes(self):
        out = self.client.post("/api/auth/logout", headers={"X-CSRF-Token": self.csrf})
        self.assertEqual(out.status_code, 200)
        self.assertEqual(out.headers.get("clear-site-data"), '"cache"')
        blocked = self.client.get(f"/media/{self.asset_id}")
        self.assertEqual(blocked.status_code, 401)
        self.assertEqual(self.client.get("/api/network/ping").status_code, 401)
        self.assertEqual(self.client.get("/media/link-probe").status_code, 401)


if __name__ == "__main__":
    unittest.main()
