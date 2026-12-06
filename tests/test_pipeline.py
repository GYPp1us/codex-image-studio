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


def make_png_bytes(color=(90, 120, 100), size=(64, 64)):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


class PipelineWorkflowTests(unittest.TestCase):
    def _with_client(self, fn):
        with tempfile.TemporaryDirectory() as temp:
            with patch.dict(os.environ, {"STUDIO_DATA": temp, "STUDIO_SETUP_TOKEN": "pipe-test-token"}):
                import app
                studio = importlib.reload(app)
                with TestClient(studio.app, base_url="https://image.test") as client:
                    setup = client.post(
                        "/api/auth/setup",
                        json={"username": "admin", "password": "test-pipe-password", "setup_token": "pipe-test-token"},
                    )
                    self.assertEqual(setup.status_code, 200)
                    headers = {"X-CSRF-Token": setup.json()["csrf"], "Origin": "https://image.test"}
                    studio.set_setting("paused", True)
                    fn(studio, client, headers)

    def test_crud_cycle_rejection_snapshots_and_fork(self):
        def run(studio, client, headers):
            res = client.post(
                "/api/pipelines",
                json={
                    "name": "测试编排",
                    "steps": [
                        {"id": "B", "manual_order": 2, "kind": "image", "active_spec": 1, "active_art": 0,
                         "specs": [{"v": 1, "prompt": "角色参考", "deps": ["A"], "static_refs": [], "params": {}, "artifacts": []}]},
                        {"id": "A", "manual_order": 1, "kind": "image", "active_spec": 1, "active_art": 0,
                         "specs": [{"v": 1, "prompt": "背景基准", "deps": [], "static_refs": [], "params": {}, "artifacts": []}]},
                    ],
                    "next_step_seq": 3,
                },
                headers=headers,
            )
            self.assertEqual(res.status_code, 200)
            pipe = res.json()
            pid = pipe["id"]
            self.assertEqual([s["id"] for s in pipe["steps"]], ["A", "B"])

            # Reject cyclic dependency A -> B -> A
            bad = client.put(
                f"/api/pipelines/{pid}",
                json={
                    "steps": [
                        {**pipe["steps"][0], "specs": [{**pipe["steps"][0]["specs"][0], "deps": ["B"]}]},
                        pipe["steps"][1],
                    ]
                },
                headers=headers,
            )
            self.assertEqual(bad.status_code, 400)

            # Save snapshot & restore
            snap_res = client.post(f"/api/pipelines/{pid}/snapshots", json={"name": "基线 v1"}, headers=headers)
            self.assertEqual(snap_res.status_code, 200)
            sid = snap_res.json()["snapshot"]["id"]

            restore_res = client.post(f"/api/pipelines/{pid}/snapshots/{sid}/restore", json={}, headers=headers)
            self.assertEqual(restore_res.status_code, 200)

            # Fork pipeline
            fork_res = client.post(f"/api/pipelines/{pid}/fork", json={"name": "分支实验"}, headers=headers)
            self.assertEqual(fork_res.status_code, 200)
            self.assertNotEqual(fork_res.json()["id"], pid)
            self.assertEqual(fork_res.json()["name"], "分支实验")

            # Delete forked pipeline
            del_res = client.delete(f"/api/pipelines/{fork_res.json()['id']}", headers=headers)
            self.assertEqual(del_res.status_code, 200)

        self._with_client(run)

    def test_step_run_dispatches_real_job_and_auto_matches_downstream_on_rollback(self):
        def run(studio, client, headers):
            ref = client.post(
                "/api/assets",
                files={"file": ("scene.png", make_png_bytes(), "image/png")},
                headers=headers,
            )
            self.assertEqual(ref.status_code, 200)
            ref_id = ref.json()["asset"]["id"]

            res = client.post(
                "/api/pipelines",
                json={
                    "name": "联动验证",
                    "steps": [
                        {
                            "id": "A", "manual_order": 1, "kind": "image", "active_spec": 1, "active_art": 0,
                            "specs": [{"v": 1, "prompt": "站台场景", "deps": [], "static_refs": [ref_id], "params": {"ratio": "16:9", "count": 1}, "artifacts": []}],
                        },
                        {
                            "id": "B", "manual_order": 2, "kind": "image", "active_spec": 1, "active_art": 0,
                            "specs": [{"v": 1, "prompt": "拼入角色", "deps": ["A"], "static_refs": [], "params": {"ratio": "16:9", "count": 1}, "artifacts": []}],
                        },
                    ],
                    "next_step_seq": 3,
                },
                headers=headers,
            )
            self.assertEqual(res.status_code, 200)
            pid = res.json()["id"]

            async def fake_command(*args, **kwargs):
                return 0, "Logged in using ChatGPT"

            with patch.object(studio, "command", side_effect=fake_command):
                # Running B before A has an artifact returns 409
                early = client.post(f"/api/pipelines/{pid}/steps/B/run", json={}, headers=headers)
                self.assertEqual(early.status_code, 409)

                # Run step A -> dispatches a real queued job
                run_a1 = client.post(f"/api/pipelines/{pid}/steps/A/run", json={}, headers=headers)
                self.assertEqual(run_a1.status_code, 200)
                jid_a1 = run_a1.json()["job_ids"][0]
                self.assertEqual(run_a1.json()["pipeline"]["steps"][0]["pending_jobs"], [jid_a1])

                # Simulate job A1 completing via real record_generated_image hook!
                out_a1 = studio.DATA / "tmp" / "out_a1.png"
                out_a1.write_bytes(make_png_bytes((40, 80, 110), (128, 72)))
                studio.record_generated_image(jid_a1, out_a1)

                pipe_after_a1 = client.get(f"/api/pipelines/{pid}", headers=headers).json()
                step_a = pipe_after_a1["steps"][0]
                self.assertEqual(step_a["pending_jobs"], [])
                self.assertEqual(step_a["active_art"], 1)
                asset_a1 = step_a["specs"][0]["artifacts"][0]["asset_id"]
                self.assertIn(asset_a1, pipe_after_a1["assets"])

                # Now run step B -> automatically receives A's active asset as reference!
                run_b1 = client.post(f"/api/pipelines/{pid}/steps/B/run", json={}, headers=headers)
                self.assertEqual(run_b1.status_code, 200)
                jid_b1 = run_b1.json()["job_ids"][0]
                job_b1 = studio.query("SELECT refs FROM jobs WHERE id=?", (jid_b1,), True)
                self.assertIn(asset_a1, json.loads(job_b1["refs"]))

                out_b1 = studio.DATA / "tmp" / "out_b1.png"
                out_b1.write_bytes(make_png_bytes((110, 70, 90), (128, 72)))
                studio.record_generated_image(jid_b1, out_b1)

                # Re-roll A -> creates v1/2; run B again -> creates B v1/2 based on A=v1/2
                run_a2 = client.post(f"/api/pipelines/{pid}/steps/A/run", json={}, headers=headers)
                jid_a2 = run_a2.json()["job_ids"][0]
                out_a2 = studio.DATA / "tmp" / "out_a2.png"
                out_a2.write_bytes(make_png_bytes((20, 60, 90), (128, 72)))
                studio.record_generated_image(jid_a2, out_a2)

                run_b2 = client.post(f"/api/pipelines/{pid}/steps/B/run", json={}, headers=headers)
                jid_b2 = run_b2.json()["job_ids"][0]
                out_b2 = studio.DATA / "tmp" / "out_b2.png"
                out_b2.write_bytes(make_png_bytes((150, 90, 110), (128, 72)))
                studio.record_generated_image(jid_b2, out_b2)

                # Roll A back to v1/1 via PUT -> backend auto_match_downstream switches B to v1/1!
                latest = client.get(f"/api/pipelines/{pid}", headers=headers).json()
                self.assertEqual(latest["steps"][0]["active_art"], 2)
                self.assertEqual(latest["steps"][1]["active_art"], 2)

                latest["steps"][0]["active_art"] = 1
                rolled = client.put(f"/api/pipelines/{pid}", json={"steps": latest["steps"]}, headers=headers).json()
                self.assertEqual(rolled["steps"][0]["active_art"], 1)
                self.assertEqual(rolled["steps"][1]["active_art"], 1)

        self._with_client(run)


if __name__ == "__main__":
    unittest.main()
