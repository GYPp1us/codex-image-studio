"""Lightweight multi-step image pipeline persistence, state-hash branch reuse, and real job dispatch."""
from __future__ import annotations

import hashlib
import json
import time
import uuid
from typing import Any, Literal

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field


VALID_KINDS = ("image", "quick", "upscale")
VALID_UPSCALE_FACTORS = (4, 16, 64)
PIPELINE_ROOT_FOLDER_ID = "pipeline-root"
PIPELINE_ROOT_FOLDER_NAME = "编排"


def step_code(seq: int) -> str:
    """Convert 1-based sequence number to permanent short label: 1->A, 26->Z, 27->AA."""
    n = max(1, int(seq))
    chars = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(65 + rem))
    return "".join(reversed(chars))


def _canonical_params(params: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(params, dict):
        return {}
    clean: dict[str, Any] = {}
    for k in sorted(params.keys()):
        v = params[k]
        if v is None or v == "" or v is False:
            continue
        if isinstance(v, dict):
            sub = _canonical_params(v)
            if sub:
                clean[k] = sub
        elif isinstance(v, list):
            if v:
                clean[k] = v
        else:
            clean[k] = v
    return clean


def normalize_ref_order(deps: list[str], static_refs: list[str], raw_order: list[str] | None = None) -> list[str]:
    valid_deps = list(dict.fromkeys(str(d) for d in (deps or []) if d))
    valid_static = list(dict.fromkeys(str(r) for r in (static_refs or []) if r))
    valid_set = {f"dep:{d}" for d in valid_deps} | {f"static:{r}" for r in valid_static}
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw_order or []:
        t = str(tok or "").strip()
        if t in valid_set and t not in seen:
            out.append(t)
            seen.add(t)
    for d in valid_deps:
        t = f"dep:{d}"
        if t not in seen:
            out.append(t)
            seen.add(t)
    for r in valid_static:
        t = f"static:{r}"
        if t not in seen:
            out.append(t)
            seen.add(t)
    return out


def canonical_spec_hash(kind: str, prompt: str, deps: list[str], static_refs: list[str], params: dict[str, Any] | None, ref_order: list[str] | None = None) -> str:
    d_list = list(dict.fromkeys(str(d) for d in (deps or []) if d))
    s_list = list(dict.fromkeys(str(r) for r in (static_refs or []) if r))
    payload = {
        "kind": kind if kind in VALID_KINDS else "image",
        "prompt": str(prompt or "").strip(),
        "deps": d_list,
        "static_refs": s_list,
        "ref_order": normalize_ref_order(d_list, s_list, ref_order),
        "params": _canonical_params(params),
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def canonical_state_hash(based_on: dict[str, str] | None) -> str:
    if not isinstance(based_on, dict):
        based_on = {}
    clean = {str(k): str(v) for k, v in sorted(based_on.items()) if k and v}
    raw = json.dumps(clean, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def active_spec_of(step: dict[str, Any]) -> dict[str, Any]:
    specs = step.get("specs") or []
    if not specs:
        return {"v": 1, "prompt": "", "deps": [], "static_refs": [], "params": {}, "artifacts": []}
    target = step.get("active_spec")
    for sp in specs:
        if sp.get("v") == target:
            return sp
    return specs[-1]


def active_artifact_of(step: dict[str, Any]) -> dict[str, Any] | None:
    sp = active_spec_of(step)
    arts = sp.get("artifacts") or []
    target = step.get("active_art") or 0
    if not target:
        return None
    for art in arts:
        if art.get("m") == target:
            return art
    return None


def head_key(step: dict[str, Any]) -> str:
    art = active_artifact_of(step)
    if not art:
        return ""
    return f"v{step.get('active_spec', 1)}/{art.get('m', 0)}"


def auto_sort_steps(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Order-preserving Kahn topological sort. Raises ValueError on cycle."""
    by_id = {s["id"]: s for s in steps}
    indeg = {s["id"]: 0 for s in steps}
    outgoing: dict[str, list[str]] = {s["id"]: [] for s in steps}
    for s in steps:
        deps = [d for d in active_spec_of(s).get("deps", []) if d in by_id and d != s["id"]]
        for d in dict.fromkeys(deps):
            indeg[s["id"]] += 1
            outgoing[d].append(s["id"])

    ready = [s for s in steps if indeg[s["id"]] == 0]
    ordered: list[dict[str, Any]] = []
    while ready:
        ready.sort(key=lambda item: (item.get("manual_order", 10**9), item["id"]))
        cur = ready.pop(0)
        ordered.append(cur)
        for nxt in outgoing[cur["id"]]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                ready.append(by_id[nxt])

    if len(ordered) != len(steps):
        raise ValueError("编排步骤存在循环依赖，无法保存")
    for idx, item in enumerate(ordered, start=1):
        item["manual_order"] = idx
    return ordered


def auto_match_downstream(pipeline_data: dict[str, Any]) -> bool:
    """Walk steps in topological order and switch downstream active_art when an existing artifact matches the upstream state_hash."""
    steps = pipeline_data.get("steps") or []
    by_id = {s["id"]: s for s in steps}
    changed = False
    for step in steps:
        sp = active_spec_of(step)
        deps = [d for d in sp.get("deps", []) if d in by_id]
        if not deps:
            continue
        expected: dict[str, str] = {}
        ready = True
        for d in deps:
            hk = head_key(by_id[d])
            if not hk:
                ready = False
                break
            expected[d] = hk
        if not ready:
            continue
        target_hash = canonical_state_hash(expected)
        cur_art = active_artifact_of(step)
        if cur_art and cur_art.get("state_hash") == target_hash:
            continue
        for cand in reversed(sp.get("artifacts") or []):
            if cand.get("state_hash") == target_hash:
                if step.get("active_art") != cand["m"]:
                    step["active_art"] = cand["m"]
                    changed = True
                break
    return changed


def stale_deps_of(steps: list[dict[str, Any]], step: dict[str, Any]) -> list[str]:
    by_id = {s["id"]: s for s in steps}
    art = active_artifact_of(step)
    if not art:
        return []
    based_on = art.get("based_on") or {}
    stale: list[str] = []
    for d in active_spec_of(step).get("deps", []):
        up = by_id.get(d)
        if not up:
            continue
        if based_on.get(d) != head_key(up):
            stale.append(d)
    return stale


def normalize_pipeline_data(raw: dict[str, Any] | None) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    raw_steps = raw.get("steps") if isinstance(raw.get("steps"), list) else []
    seen_ids: set[str] = set()
    steps: list[dict[str, Any]] = []
    max_seq = int(raw.get("next_step_seq") or 1)

    for idx, item in enumerate(raw_steps, start=1):
        if not isinstance(item, dict):
            continue
        sid = str(item.get("id") or "").strip().upper()
        if not sid or sid in seen_ids:
            sid = step_code(max_seq)
            while sid in seen_ids:
                max_seq += 1
                sid = step_code(max_seq)
        seen_ids.add(sid)
        kind = str(item.get("kind") or "image")
        if kind not in VALID_KINDS:
            kind = "image"

        raw_specs = item.get("specs") if isinstance(item.get("specs"), list) and item.get("specs") else [
            {"v": 1, "prompt": "", "deps": [], "static_refs": [], "params": {}, "artifacts": []}
        ]
        specs: list[dict[str, Any]] = []
        used_v: set[int] = set()
        for sp_idx, sp in enumerate(raw_specs, start=1):
            if not isinstance(sp, dict):
                continue
            v = int(sp.get("v") or sp_idx)
            while v in used_v:
                v += 1
            used_v.add(v)
            prompt = str(sp.get("prompt") or "")[:24000]
            deps = list(dict.fromkeys(str(d).strip().upper() for d in (sp.get("deps") or []) if d and str(d).strip().upper() != sid))
            static_refs = list(dict.fromkeys(str(r).strip() for r in (sp.get("static_refs") or []) if r))[:8]
            ref_order = normalize_ref_order(deps, static_refs, sp.get("ref_order"))
            params = sp.get("params") if isinstance(sp.get("params"), dict) else {}
            sh = canonical_spec_hash(kind, prompt, deps, static_refs, params, ref_order)
            arts: list[dict[str, Any]] = []
            used_m: set[int] = set()
            for a_idx, a in enumerate(sp.get("artifacts") or [], start=1):
                if not isinstance(a, dict):
                    continue
                m = int(a.get("m") or a_idx)
                while m in used_m:
                    m += 1
                used_m.add(m)
                based_on = {str(k).upper(): str(val) for k, val in (a.get("based_on") or {}).items() if k and val}
                arts.append({
                    "m": m,
                    "asset_id": str(a.get("asset_id") or ""),
                    "job_id": str(a.get("job_id") or ""),
                    "based_on": based_on,
                    "state_hash": canonical_state_hash(based_on),
                    "dims": str(a.get("dims") or ""),
                    "spec": str(a.get("spec") or ""),
                    "created": float(a.get("created") or time.time()),
                })
            specs.append({
                "v": v,
                "prompt": prompt,
                "deps": deps,
                "static_refs": static_refs,
                "ref_order": ref_order,
                "params": params,
                "spec_hash": sh,
                "artifacts": arts,
            })

        active_spec = int(item.get("active_spec") or specs[-1]["v"])
        if active_spec not in used_v:
            active_spec = specs[-1]["v"]
        cur_sp = next(sp for sp in specs if sp["v"] == active_spec)
        art_ms = {a["m"] for a in cur_sp["artifacts"]}
        active_art = int(item.get("active_art") or 0)
        if active_art not in art_ms:
            active_art = cur_sp["artifacts"][-1]["m"] if cur_sp["artifacts"] else 0

        steps.append({
            "id": sid,
            "manual_order": int(item.get("manual_order") or idx),
            "kind": kind,
            "active_spec": active_spec,
            "active_art": active_art,
            "specs": specs,
            "pending_jobs": [str(jid) for jid in (item.get("pending_jobs") or []) if jid],
            "last_error": str(item.get("last_error") or "")[:500],
        })

    # Clean dangling deps pointing to deleted steps
    valid_ids = {s["id"] for s in steps}
    for s in steps:
        for sp in s["specs"]:
            cleaned = [d for d in sp["deps"] if d in valid_ids and d != s["id"]]
            if cleaned != sp["deps"]:
                sp["deps"] = cleaned
                sp["ref_order"] = normalize_ref_order(sp["deps"], sp["static_refs"], sp.get("ref_order"))
                sp["spec_hash"] = canonical_spec_hash(s["kind"], sp["prompt"], sp["deps"], sp["static_refs"], sp["params"], sp["ref_order"])

    steps = auto_sort_steps(steps)
    while step_code(max_seq) in valid_ids or max_seq <= len(steps):
        max_seq += 1

    snapshots: list[dict[str, Any]] = []
    for sn_idx, sn in enumerate(raw.get("snapshots") or [], start=1):
        if not isinstance(sn, dict):
            continue
        heads = {}
        for sid, ptr in (sn.get("heads") or {}).items():
            if isinstance(ptr, dict) and sid in valid_ids:
                heads[sid] = {"v": int(ptr.get("v") or 1), "m": int(ptr.get("m") or 0)}
        snapshots.append({
            "id": str(sn.get("id") or f"snap-{sn_idx}"),
            "name": str(sn.get("name") or f"快照 v{sn_idx}")[:80],
            "created": float(sn.get("created") or time.time()),
            "heads": heads,
        })

    data = {
        "steps": steps,
        "snapshots": snapshots,
        "next_step_seq": max_seq,
    }
    auto_match_downstream(data)
    return data


def _sync_pipeline_asset_links(conn, pid: str, data: dict[str, Any]) -> None:
    conn.execute("DELETE FROM pipeline_asset_links WHERE pipeline_id=?", (pid,))
    now_ts = time.time()
    rows: list[tuple[Any, ...]] = []
    seen: set[tuple[str, str, int, int, str]] = set()
    for step in data.get("steps") or []:
        sid = str(step.get("id") or "")
        if not sid:
            continue
        for sp in step.get("specs") or []:
            v = int(sp.get("v") or 1)
            for art in sp.get("artifacts") or []:
                aid = str(art.get("asset_id") or "")
                if not aid:
                    continue
                m = int(art.get("m") or 0)
                key = (aid, sid, v, m, "output")
                if key in seen:
                    continue
                seen.add(key)
                rows.append((aid, pid, sid, v, m, str(art.get("job_id") or ""), "output", float(art.get("created") or now_ts)))
            for aid in sp.get("static_refs") or []:
                aid_s = str(aid or "")
                if not aid_s:
                    continue
                key = (aid_s, sid, v, 0, "reference")
                if key in seen:
                    continue
                seen.add(key)
                rows.append((aid_s, pid, sid, v, 0, "", "reference", now_ts))
    if rows:
        conn.executemany(
            "INSERT OR REPLACE INTO pipeline_asset_links(asset_id,pipeline_id,step_id,spec_v,art_m,job_id,role,created) VALUES (?,?,?,?,?,?,?,?)",
            rows,
        )


def _folder_chain_live(conn, fid: str) -> bool:
    cur = fid
    seen: set[str] = set()
    while cur:
        if cur in seen:
            return False
        seen.add(cur)
        row = conn.execute("SELECT parent_id, deleted FROM folders WHERE id=?", (cur,)).fetchone()
        if not row or row["deleted"]:
            return False
        cur = row["parent_id"]
    return True


def ensure_step_folder(conn, pid: str, pipeline_name: str, step_id: str) -> str:
    """Ensure the 3-level folder hierarchy: 编排 / <pipeline_name> / <step_id>."""
    now_ts = time.time()
    # 1. Root folder: 编排
    root_row = conn.execute("SELECT id, parent_id, deleted FROM folders WHERE id=?", (PIPELINE_ROOT_FOLDER_ID,)).fetchone()
    if root_row:
        root_id = root_row["id"]
        if root_row["deleted"] or root_row["parent_id"] is not None:
            conn.execute("UPDATE folders SET deleted=0, parent_id=NULL WHERE id=?", (root_id,))
    else:
        existing_root = conn.execute(
            "SELECT id FROM folders WHERE parent_id IS NULL AND deleted=0 AND name=? ORDER BY created ASC LIMIT 1",
            (PIPELINE_ROOT_FOLDER_NAME,),
        ).fetchone()
        if existing_root:
            root_id = existing_root["id"]
        else:
            root_id = PIPELINE_ROOT_FOLDER_ID
            conn.execute(
                "INSERT INTO folders(id,parent_id,name,created,deleted) VALUES (?,NULL,?,?,0)",
                (root_id, PIPELINE_ROOT_FOLDER_NAME, now_ts),
            )

    # 2. Pipeline folder: 编排 / <pipeline_name>
    clean_name = (pipeline_name or "").strip()[:100] or "未命名编排"
    pipe_folder_id = f"pipe-{pid}"
    pipe_row = conn.execute("SELECT id, parent_id, deleted FROM folders WHERE id=?", (pipe_folder_id,)).fetchone()
    if pipe_row:
        if pipe_row["deleted"] or not _folder_chain_live(conn, pipe_folder_id):
            conn.execute(
                "UPDATE folders SET deleted=0, parent_id=?, name=? WHERE id=?",
                (root_id, clean_name, pipe_folder_id),
            )
    else:
        conn.execute(
            "INSERT INTO folders(id,parent_id,name,created,deleted) VALUES (?,?,?,?,0)",
            (pipe_folder_id, root_id, clean_name, now_ts),
        )

    # 3. Step folder: 编排 / <pipeline_name> / <step_id>
    clean_step = str(step_id or "A").strip().upper()[:24] or "A"
    step_folder_id = f"pipe-{pid}-step-{clean_step}"
    step_row = conn.execute("SELECT id, parent_id, deleted FROM folders WHERE id=?", (step_folder_id,)).fetchone()
    if step_row:
        if step_row["deleted"] or not _folder_chain_live(conn, step_folder_id):
            conn.execute(
                "UPDATE folders SET deleted=0, parent_id=?, name=? WHERE id=?",
                (pipe_folder_id, clean_step, step_folder_id),
            )
    else:
        conn.execute(
            "INSERT INTO folders(id,parent_id,name,created,deleted) VALUES (?,?,?,?,0)",
            (step_folder_id, pipe_folder_id, clean_step, now_ts),
        )
    return step_folder_id


def _sync_pipeline_folder_name(conn, pid: str, old_name: str, new_name: str) -> None:
    if not new_name or new_name == old_name:
        return
    pipe_folder_id = f"pipe-{pid}"
    conn.execute(
        "UPDATE folders SET name=? WHERE id=? AND deleted=0 AND name=?",
        (new_name[:100], pipe_folder_id, old_name[:100]),
    )


def initialize(conn) -> None:
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS pipelines(
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        created REAL NOT NULL,
        updated REAL NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        archived_at REAL NOT NULL DEFAULT 0,
        parent_pipeline_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS pipeline_job_links(
        job_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        spec_v INTEGER NOT NULL,
        based_on TEXT NOT NULL DEFAULT '{}',
        state_hash TEXT NOT NULL DEFAULT '',
        created REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pipeline_job_links_pid ON pipeline_job_links(pipeline_id, created);
    CREATE TABLE IF NOT EXISTS pipeline_asset_links(
        asset_id TEXT NOT NULL,
        pipeline_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        spec_v INTEGER NOT NULL,
        art_m INTEGER NOT NULL DEFAULT 0,
        job_id TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'output',
        created REAL NOT NULL,
        PRIMARY KEY(asset_id, pipeline_id, step_id, spec_v, art_m, role)
    );
    CREATE INDEX IF NOT EXISTS pipeline_asset_links_aid ON pipeline_asset_links(asset_id, created DESC);
    CREATE INDEX IF NOT EXISTS pipeline_asset_links_pid ON pipeline_asset_links(pipeline_id);
    """)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(pipelines)").fetchall()}
    if "archived" not in cols:
        conn.execute("ALTER TABLE pipelines ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
    if "archived_at" not in cols:
        conn.execute("ALTER TABLE pipelines ADD COLUMN archived_at REAL NOT NULL DEFAULT 0")
    if "parent_pipeline_id" not in cols:
        conn.execute("ALTER TABLE pipelines ADD COLUMN parent_pipeline_id TEXT NOT NULL DEFAULT ''")
    # One-time metadata index backfill for existing pipelines (never touches assets.folder_id)
    has_links = conn.execute("SELECT 1 FROM pipeline_asset_links LIMIT 1").fetchone()
    if not has_links:
        for row in conn.execute("SELECT id, data FROM pipelines WHERE deleted=0").fetchall():
            try:
                _sync_pipeline_asset_links(conn, row["id"], json.loads(row["data"]))
            except Exception:
                continue


def _apply_job_outcome(conn, link: dict[str, Any], job_status: str, asset: dict[str, Any] | None, error: str = "") -> bool:
    row = conn.execute("SELECT * FROM pipelines WHERE id=? AND deleted=0", (link["pipeline_id"],)).fetchone()
    if not row:
        return False
    data = json.loads(row["data"])
    step = next((s for s in data.get("steps", []) if s["id"] == link["step_id"]), None)
    if not step:
        return False
    jid = link["job_id"]
    changed = False
    if jid in (step.get("pending_jobs") or []):
        step["pending_jobs"] = [x for x in step["pending_jobs"] if x != jid]
        changed = True

    if job_status == "succeeded" and asset:
        spec = next((sp for sp in step.get("specs", []) if sp["v"] == link["spec_v"]), None) or active_spec_of(step)
        existing = next((a for a in spec.get("artifacts", []) if a.get("job_id") == jid), None)
        if not existing:
            based_on = json.loads(link["based_on"] or "{}")
            next_m = max((a.get("m", 0) for a in spec.get("artifacts", [])), default=0) + 1
            dims = f"{asset.get('width', 0)}×{asset.get('height', 0)}" if asset.get("width") and asset.get("height") else ""
            spec.setdefault("artifacts", []).append({
                "m": next_m,
                "asset_id": asset["id"],
                "job_id": jid,
                "based_on": based_on,
                "state_hash": link.get("state_hash") or canonical_state_hash(based_on),
                "dims": dims,
                "spec": str((spec.get("params") or {}).get("ratio") or "自动"),
                "created": time.time(),
            })
            conn.execute(
                "INSERT OR REPLACE INTO pipeline_asset_links(asset_id,pipeline_id,step_id,spec_v,art_m,job_id,role,created) VALUES (?,?,?,?,?,?,?,?)",
                (asset["id"], link["pipeline_id"], link["step_id"], int(spec["v"]), int(next_m), jid, "output", time.time()),
            )
            step["active_spec"] = spec["v"]
            step["active_art"] = next_m
            step["last_error"] = ""
            auto_match_downstream(data)
            changed = True
    elif job_status in ("failed", "cancelled"):
        if error:
            step["last_error"] = str(error)[:500]
            changed = True

    if changed:
        conn.execute("UPDATE pipelines SET data=?,updated=? WHERE id=?", (json.dumps(data, ensure_ascii=False), time.time(), link["pipeline_id"]))
    return changed


def on_job_succeeded(mod, conn, jid: str, asset: dict[str, Any]) -> None:
    link = conn.execute("SELECT * FROM pipeline_job_links WHERE job_id=?", (jid,)).fetchone()
    if not link:
        return
    _apply_job_outcome(conn, dict(link), "succeeded", asset)


def sync_linked_jobs(mod, pipeline_id: str | None = None) -> None:
    with mod.db() as conn:
        if pipeline_id:
            links = conn.execute("SELECT * FROM pipeline_job_links WHERE pipeline_id=? ORDER BY created", (pipeline_id,)).fetchall()
        else:
            links = conn.execute("SELECT * FROM pipeline_job_links ORDER BY created").fetchall()
        for link_row in links:
            link = dict(link_row)
            job = conn.execute("SELECT id,status,outputs,error FROM jobs WHERE id=?", (link["job_id"],)).fetchone()
            if not job:
                continue
            status = job["status"]
            if status == "succeeded":
                outputs = json.loads(job["outputs"] or "[]")
                asset = conn.execute("SELECT * FROM assets WHERE id=?", (outputs[0],)).fetchone() if outputs else None
                _apply_job_outcome(conn, link, "succeeded", dict(asset) if asset else None)
            elif status in ("failed", "cancelled"):
                _apply_job_outcome(conn, link, status, None, job["error"] or "")


def serialize_pipeline(mod, row: dict[str, Any]) -> dict[str, Any]:
    data = json.loads(row["data"])
    asset_ids: set[str] = set()
    job_ids: set[str] = set()
    for step in data.get("steps", []):
        for jid in step.get("pending_jobs") or []:
            job_ids.add(jid)
        for sp in step.get("specs", []):
            for aid in sp.get("static_refs") or []:
                asset_ids.add(aid)
            for art in sp.get("artifacts") or []:
                if art.get("asset_id"):
                    asset_ids.add(art["asset_id"])
                if art.get("job_id"):
                    job_ids.add(art["job_id"])

    assets_map: dict[str, Any] = {}
    for aid in asset_ids:
        a = mod.query("SELECT * FROM assets WHERE id=? AND deleted=0", (aid,), True)
        if a:
            assets_map[aid] = mod.serialize_asset(a)

    jobs_map: dict[str, Any] = {}
    for jid in job_ids:
        j = mod.query("SELECT * FROM jobs WHERE id=?", (jid,), True)
        if j:
            jobs_map[jid] = {
                "id": j["id"],
                "batch_id": j["batch_id"],
                "status": j["status"],
                "stage": j["stage"],
                "error": j["error"],
                "created": j["created"],
                "finished": j["finished"],
            }

    pipe_folder = mod.query("SELECT id FROM folders WHERE id=? AND deleted=0", (f"pipe-{row['id']}",), True)
    return {
        "id": row["id"],
        "name": row["name"],
        "created": row["created"],
        "updated": row["updated"],
        "archived": bool(row.get("archived", 0)),
        "archived_at": float(row.get("archived_at") or 0.0),
        "parent_pipeline_id": str(row.get("parent_pipeline_id") or ""),
        "folder_id": pipe_folder["id"] if pipe_folder else "",
        "steps": data.get("steps", []),
        "snapshots": data.get("snapshots", []),
        "next_step_seq": data.get("next_step_seq", len(data.get("steps", [])) + 1),
        "assets": assets_map,
        "jobs": jobs_map,
    }


def _find_art_in_pipeline(data: dict[str, Any], step_id: str, spec_v: int, asset_id: str = "", job_id: str = "") -> tuple[str, int, str]:
    step = next((s for s in data.get("steps") or [] if s.get("id") == step_id), None)
    if not step:
        return "image", 0, ""
    kind = str(step.get("kind") or "image")
    spec = next((sp for sp in step.get("specs") or [] if int(sp.get("v") or 0) == int(spec_v or 0)), None) or active_spec_of(step)
    prompt = str(spec.get("prompt") or "").strip()
    snippet = (prompt[:48] + "…") if len(prompt) > 48 else prompt
    for art in spec.get("artifacts") or []:
        if (job_id and art.get("job_id") == job_id) or (asset_id and art.get("asset_id") == asset_id):
            return kind, int(art.get("m") or 0), snippet
    return kind, 0, snippet


def job_provenance(mod, jid: str) -> dict[str, Any] | None:
    link = mod.query("SELECT * FROM pipeline_job_links WHERE job_id=?", (jid,), True)
    if not link:
        return None
    prow = mod.query("SELECT id, name, data, archived, deleted, parent_pipeline_id FROM pipelines WHERE id=?", (link["pipeline_id"],), True)
    if not prow:
        return None
    data = json.loads(prow["data"])
    kind, art_m, snippet = _find_art_in_pipeline(data, link["step_id"], int(link["spec_v"]), job_id=jid)
    return {
        "pipeline_id": prow["id"],
        "pipeline_name": prow["name"],
        "archived": bool(prow.get("archived", 0)),
        "deleted": bool(prow.get("deleted", 0)),
        "step_id": link["step_id"],
        "step_kind": kind,
        "spec_v": int(link["spec_v"]),
        "art_m": art_m,
        "prompt_snippet": snippet,
    }


def asset_provenance(mod, aid: str) -> dict[str, Any] | None:
    asset = mod.query("SELECT id, job_id FROM assets WHERE id=?", (aid,), True)
    if not asset:
        return None
    origin: dict[str, Any] | None = None
    origin_key: tuple[str, str, int, int] | None = None
    if asset.get("job_id"):
        link = mod.query("SELECT * FROM pipeline_job_links WHERE job_id=?", (asset["job_id"],), True)
        if link:
            prow = mod.query("SELECT id, name, data, archived, deleted, parent_pipeline_id FROM pipelines WHERE id=?", (link["pipeline_id"],), True)
            if prow:
                data = json.loads(prow["data"])
                kind, art_m, snippet = _find_art_in_pipeline(data, link["step_id"], int(link["spec_v"]), asset_id=aid, job_id=asset["job_id"])
                parent_id = str(prow.get("parent_pipeline_id") or "")
                parent_row = mod.query("SELECT name FROM pipelines WHERE id=? AND deleted=0", (parent_id,), True) if parent_id else None
                origin = {
                    "pipeline_id": prow["id"],
                    "pipeline_name": prow["name"],
                    "archived": bool(prow.get("archived", 0)),
                    "deleted": bool(prow.get("deleted", 0)),
                    "step_id": link["step_id"],
                    "step_kind": kind,
                    "spec_v": int(link["spec_v"]),
                    "art_m": art_m,
                    "prompt_snippet": snippet,
                    "folder_path": [PIPELINE_ROOT_FOLDER_NAME, prow["name"], link["step_id"]],
                    "parent_pipeline_id": parent_id,
                    "parent_pipeline_name": parent_row["name"] if parent_row else "",
                }
                origin_key = (prow["id"], link["step_id"], int(link["spec_v"]), art_m)

    link_rows = mod.query(
        """SELECT l.pipeline_id, l.step_id, l.spec_v, l.art_m, l.role, l.created,
                  p.name AS pipeline_name, p.archived AS archived, p.parent_pipeline_id AS parent_pipeline_id
           FROM pipeline_asset_links l
           JOIN pipelines p ON p.id = l.pipeline_id
           WHERE l.asset_id = ? AND p.deleted = 0
           ORDER BY (CASE WHEN l.role='output' THEN 0 ELSE 1 END), p.archived ASC, l.created DESC""",
        (aid,),
    )
    bindings: list[dict[str, Any]] = []
    seen_bindings: set[tuple[str, str, int, int, str]] = set()
    for r in link_rows:
        bkey = (r["pipeline_id"], r["step_id"], int(r["spec_v"]), int(r["art_m"]), r["role"])
        if bkey in seen_bindings:
            continue
        seen_bindings.add(bkey)
        is_orig = bool(origin_key and (r["pipeline_id"], r["step_id"], int(r["spec_v"]), int(r["art_m"])) == origin_key and r["role"] == "output")
        bindings.append({
            "pipeline_id": r["pipeline_id"],
            "pipeline_name": r["pipeline_name"],
            "archived": bool(r.get("archived", 0)),
            "step_id": r["step_id"],
            "spec_v": int(r["spec_v"]),
            "art_m": int(r["art_m"]),
            "role": r["role"],
            "is_origin": is_orig,
            "parent_pipeline_id": str(r.get("parent_pipeline_id") or ""),
        })

    if origin and not origin["deleted"] and not any(b["is_origin"] for b in bindings):
        bindings.insert(0, {
            "pipeline_id": origin["pipeline_id"],
            "pipeline_name": origin["pipeline_name"],
            "archived": origin["archived"],
            "step_id": origin["step_id"],
            "spec_v": origin["spec_v"],
            "art_m": origin["art_m"],
            "role": "output",
            "is_origin": True,
            "parent_pipeline_id": origin["parent_pipeline_id"],
        })

    if not origin and not bindings:
        return None
    return {"origin": origin, "bindings": bindings}


def _default_pipeline_data(initial_step: dict[str, Any] | None = None) -> dict[str, Any]:
    if initial_step:
        kind = str(initial_step.get("kind") or "image")
        if kind not in VALID_KINDS:
            kind = "image"
        prompt = str(initial_step.get("prompt") or "")[:24000]
        static_refs = list(dict.fromkeys(str(r) for r in (initial_step.get("static_refs") or []) if r))[:8]
        params = initial_step.get("params") if isinstance(initial_step.get("params"), dict) else {}
        return normalize_pipeline_data({
            "steps": [{
                "id": "A",
                "manual_order": 1,
                "kind": kind,
                "active_spec": 1,
                "active_art": 0,
                "specs": [{
                    "v": 1,
                    "prompt": prompt,
                    "deps": [],
                    "static_refs": static_refs,
                    "params": params,
                    "artifacts": [],
                }],
            }],
            "snapshots": [],
            "next_step_seq": 2,
        })
    return normalize_pipeline_data({
        "steps": [{
            "id": "A",
            "manual_order": 1,
            "kind": "image",
            "active_spec": 1,
            "active_art": 0,
            "specs": [{
                "v": 1,
                "prompt": "",
                "deps": [],
                "static_refs": [],
                "params": {"ratio": "3:2", "count": 1},
                "artifacts": [],
            }],
        }],
        "snapshots": [],
        "next_step_seq": 2,
    })


class PipelineCreateInput(BaseModel):
    name: str = Field(default="新建编排", max_length=120)
    steps: list[dict[str, Any]] | None = None
    snapshots: list[dict[str, Any]] | None = None
    next_step_seq: int | None = None
    initial_step: dict[str, Any] | None = None


class PipelineUpdateInput(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    steps: list[dict[str, Any]] | None = None
    snapshots: list[dict[str, Any]] | None = None
    next_step_seq: int | None = None
    archived: bool | None = None


class PipelineArchiveInput(BaseModel):
    archived: bool = True


class SnapshotCreateInput(BaseModel):
    name: str = Field(default="", max_length=80)


class ForkInput(BaseModel):
    name: str = Field(default="", max_length=120)


class StepRunInput(BaseModel):
    count: int | None = Field(default=None, ge=1, le=20)
    image_backend: dict[str, Any] | None = None


async def _dispatch_step(mod, session, pid: str, step_id: str, run_body: StepRunInput | None = None) -> dict[str, Any]:
    sync_linked_jobs(mod, pid)
    row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
    if not row:
        raise HTTPException(404, "编排不存在")
    data = json.loads(row["data"])
    steps = data.get("steps") or []
    by_id = {s["id"]: s for s in steps}
    step = by_id.get(step_id)
    if not step:
        raise HTTPException(404, f"步骤 {step_id} 不存在")

    sp = active_spec_of(step)
    prompt = str(sp.get("prompt") or "").strip()
    kind = step.get("kind") or "image"
    if not prompt and kind != "upscale":
        raise HTTPException(400, f"步骤 {step_id} 的提示词不能为空")

    based_on: dict[str, str] = {}
    dep_assets: dict[str, str] = {}
    for dep_id in sp.get("deps") or []:
        up = by_id.get(dep_id)
        if not up:
            continue
        up_art = active_artifact_of(up)
        if not up_art or not up_art.get("asset_id"):
            raise HTTPException(409, f"上游步骤 {dep_id} 尚未生成结果，请先运行 {dep_id}")
        based_on[dep_id] = head_key(up)
        dep_assets[dep_id] = up_art["asset_id"]

    ordered_tokens = normalize_ref_order(sp.get("deps") or [], sp.get("static_refs") or [], sp.get("ref_order"))
    ordered_refs: list[str] = []
    for tok in ordered_tokens:
        if tok.startswith("dep:"):
            aid = dep_assets.get(tok[4:])
            if aid:
                ordered_refs.append(aid)
        elif tok.startswith("static:"):
            ordered_refs.append(tok[7:])
    refs = list(dict.fromkeys(ordered_refs))
    params = dict(sp.get("params") or {})
    ratio = str(params.get("ratio") or "auto")
    if ratio == "自动":
        ratio = "auto"
    size = str(params.get("size") or "auto")
    size = {"自动": "auto", "1K": "1024", "2K": "2048", "4K": "4096"}.get(size, size)
    count = int(run_body.count if (run_body and run_body.count is not None) else (params.get("count") or 1))
    polish = bool(params.get("polish", False))
    transparent = bool(params.get("transparent", False))
    model = params.get("model") or None
    effort = params.get("effort") or None
    backend_raw = (run_body.image_backend if (run_body and run_body.image_backend) else params.get("image_backend")) or None

    job_kwargs: dict[str, Any] = {
        "prompt": prompt or f"保真超分 · 步骤 {step_id}",
        "refs": refs,
        "ratio": ratio,
        "size": size,
        "count": 1 if kind in ("upscale", "quick") else max(1, min(count, 20)),
        "polish": False if kind in ("upscale", "quick") else polish,
        "transparent": transparent,
        "model": model,
        "effort": effort,
    }
    if backend_raw:
        job_kwargs["image_backend"] = backend_raw

    if kind == "upscale":
        if not refs:
            raise HTTPException(400, f"超分步骤 {step_id} 需要至少一张前置输出或参考图作为原图")
        raw_factor = int(str(params.get("factor") or 4).replace("×", "") or 4)
        factor = raw_factor if raw_factor in VALID_UPSCALE_FACTORS else 4
        job_kwargs["source_asset_id"] = refs[0]
        job_kwargs["stitch"] = factor
        job_kwargs["refs"] = [refs[0]]
        if prompt:
            job_kwargs["upscale_injection"] = prompt
    elif kind == "quick":
        if not refs:
            raise HTTPException(400, f"速改步骤 {step_id} 需要至少一张前置输出或参考图作为原图")
        job_kwargs["source_asset_id"] = refs[0]
        job_kwargs["quick_edit"] = True
        job_kwargs["quick_keep_spec"] = bool(params.get("keep_spec", True))
        job_kwargs["quick_use_ref"] = True

    with mod.db() as conn:
        step_folder_id = ensure_step_folder(conn, pid, row["name"], step_id)
    job_kwargs["folder_id"] = step_folder_id

    job_input = mod.JobInput(**job_kwargs)
    receipt = await mod.add_jobs(job_input, session)
    job_ids = list(receipt.get("ids") or [])
    st_hash = canonical_state_hash(based_on)

    with mod.db() as conn:
        now_ts = time.time()
        for jid in job_ids:
            conn.execute(
                "INSERT OR REPLACE INTO pipeline_job_links(job_id,pipeline_id,step_id,spec_v,based_on,state_hash,created) VALUES (?,?,?,?,?,?,?)",
                (jid, pid, step_id, sp["v"], json.dumps(based_on, ensure_ascii=False), st_hash, now_ts),
            )
        fresh_row = conn.execute("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,)).fetchone()
        if fresh_row:
            fresh_data = json.loads(fresh_row["data"])
            target = next((s for s in fresh_data.get("steps", []) if s["id"] == step_id), None)
            if target:
                pending = list(dict.fromkeys([*(target.get("pending_jobs") or []), *job_ids]))
                target["pending_jobs"] = pending
                target["last_error"] = ""
                conn.execute("UPDATE pipelines SET data=?,updated=? WHERE id=?", (json.dumps(fresh_data, ensure_ascii=False), now_ts, pid))

    updated_row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
    return {
        "pipeline": serialize_pipeline(mod, updated_row),
        "job_ids": job_ids,
        "batch_id": receipt.get("batch_id", ""),
        "folder_id": step_folder_id,
    }


def register(app, mod) -> None:
    @app.get("/api/pipelines")
    def list_pipelines(archived: Literal["all", "active", "archived"] = "all", session=Depends(mod.require_user)):
        sync_linked_jobs(mod)
        if archived == "active":
            rows = mod.query("SELECT * FROM pipelines WHERE deleted=0 AND archived=0 ORDER BY updated DESC")
        elif archived == "archived":
            rows = mod.query("SELECT * FROM pipelines WHERE deleted=0 AND archived=1 ORDER BY archived_at DESC, updated DESC")
        else:
            rows = mod.query("SELECT * FROM pipelines WHERE deleted=0 ORDER BY archived ASC, updated DESC")
        return {"items": [serialize_pipeline(mod, r) for r in rows]}

    @app.post("/api/pipelines")
    def create_pipeline(body: PipelineCreateInput, session=Depends(mod.require_user)):
        pid = uuid.uuid4().hex
        name = body.name.strip() or "新建编排"
        try:
            if body.steps is not None:
                data = normalize_pipeline_data({
                    "steps": body.steps,
                    "snapshots": body.snapshots or [],
                    "next_step_seq": body.next_step_seq or 1,
                })
            else:
                data = _default_pipeline_data(body.initial_step)
        except ValueError as err:
            raise HTTPException(400, str(err)) from err
        ts = time.time()
        with mod.db() as conn:
            conn.execute(
                "INSERT INTO pipelines(id,name,data,created,updated,deleted,archived,archived_at,parent_pipeline_id) VALUES (?,?,?,?,?,0,0,0,'')",
                (pid, name, json.dumps(data, ensure_ascii=False), ts, ts),
            )
            _sync_pipeline_asset_links(conn, pid, data)
        row = mod.query("SELECT * FROM pipelines WHERE id=?", (pid,), True)
        return serialize_pipeline(mod, row)

    @app.get("/api/pipelines/{pid}")
    def get_pipeline(pid: str, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        return serialize_pipeline(mod, row)

    @app.put("/api/pipelines/{pid}")
    def update_pipeline(pid: str, body: PipelineUpdateInput, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        current = json.loads(row["data"])
        old_name = row["name"]
        name = body.name.strip() if (body.name is not None and body.name.strip()) else old_name
        try:
            data = normalize_pipeline_data({
                "steps": body.steps if body.steps is not None else current.get("steps", []),
                "snapshots": body.snapshots if body.snapshots is not None else current.get("snapshots", []),
                "next_step_seq": body.next_step_seq if body.next_step_seq is not None else current.get("next_step_seq", 1),
            })
        except ValueError as err:
            raise HTTPException(400, str(err)) from err
        ts = time.time()
        archived_val = int(bool(body.archived)) if body.archived is not None else int(row.get("archived", 0))
        archived_at = float(row.get("archived_at") or 0.0)
        if body.archived is not None:
            archived_at = ts if body.archived else 0.0
        with mod.db() as conn:
            conn.execute(
                "UPDATE pipelines SET name=?,data=?,updated=?,archived=?,archived_at=? WHERE id=?",
                (name, json.dumps(data, ensure_ascii=False), ts, archived_val, archived_at, pid),
            )
            _sync_pipeline_folder_name(conn, pid, old_name, name)
            _sync_pipeline_asset_links(conn, pid, data)
        fresh = mod.query("SELECT * FROM pipelines WHERE id=?", (pid,), True)
        return serialize_pipeline(mod, fresh)

    @app.post("/api/pipelines/{pid}/archive")
    def archive_pipeline(pid: str, body: PipelineArchiveInput | None = None, session=Depends(mod.require_user)):
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        archived_flag = True if body is None else bool(body.archived)
        ts = time.time()
        archived_at = ts if archived_flag else 0.0
        mod.write(
            "UPDATE pipelines SET archived=?,archived_at=?,updated=? WHERE id=?",
            (int(archived_flag), archived_at, ts, pid),
        )
        fresh = mod.query("SELECT * FROM pipelines WHERE id=?", (pid,), True)
        return serialize_pipeline(mod, fresh)

    @app.delete("/api/pipelines/{pid}")
    def delete_pipeline(pid: str, session=Depends(mod.require_user)):
        with mod.db() as conn:
            cur = conn.execute("UPDATE pipelines SET deleted=1,updated=? WHERE id=? AND deleted=0", (time.time(), pid))
            if not cur.rowcount:
                raise HTTPException(404, "编排不存在")
            conn.execute("DELETE FROM pipeline_asset_links WHERE pipeline_id=?", (pid,))
        return {"ok": True}

    @app.post("/api/pipelines/{pid}/snapshots")
    def create_snapshot(pid: str, body: SnapshotCreateInput, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        data = json.loads(row["data"])
        snaps = data.setdefault("snapshots", [])
        idx = len(snaps) + 1
        snap = {
            "id": uuid.uuid4().hex[:12],
            "name": body.name.strip() or f"快照 v{idx}",
            "created": time.time(),
            "heads": {
                s["id"]: {"v": int(s.get("active_spec", 1)), "m": int(s.get("active_art", 0))}
                for s in data.get("steps", [])
            },
        }
        snaps.append(snap)
        ts = time.time()
        mod.write("UPDATE pipelines SET data=?,updated=? WHERE id=?", (json.dumps(data, ensure_ascii=False), ts, pid))
        fresh = mod.query("SELECT * FROM pipelines WHERE id=?", (pid,), True)
        return {"snapshot": snap, "pipeline": serialize_pipeline(mod, fresh)}

    @app.post("/api/pipelines/{pid}/snapshots/{sid}/restore")
    def restore_snapshot(pid: str, sid: str, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        data = json.loads(row["data"])
        snap = next((sn for sn in data.get("snapshots", []) if sn.get("id") == sid), None)
        if not snap:
            raise HTTPException(404, "快照不存在")
        heads = snap.get("heads") or {}
        for s in data.get("steps", []):
            ptr = heads.get(s["id"])
            if not ptr:
                continue
            spec = next((sp for sp in s.get("specs", []) if sp["v"] == ptr.get("v")), None)
            if spec:
                s["active_spec"] = spec["v"]
                art_ms = {a["m"] for a in spec.get("artifacts", [])}
                s["active_art"] = ptr["m"] if ptr.get("m") in art_ms else (spec["artifacts"][-1]["m"] if spec.get("artifacts") else 0)
        data = normalize_pipeline_data(data)
        ts = time.time()
        mod.write("UPDATE pipelines SET data=?,updated=? WHERE id=?", (json.dumps(data, ensure_ascii=False), ts, pid))
        fresh = mod.query("SELECT * FROM pipelines WHERE id=?", (pid,), True)
        return serialize_pipeline(mod, fresh)

    @app.post("/api/pipelines/{pid}/fork")
    def fork_pipeline(pid: str, body: ForkInput, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        data = json.loads(row["data"])
        for s in data.get("steps", []):
            s["pending_jobs"] = []
            s["last_error"] = ""
        new_id = uuid.uuid4().hex
        new_name = body.name.strip() or f"{row['name']} · 分支"
        ts = time.time()
        with mod.db() as conn:
            conn.execute(
                "INSERT INTO pipelines(id,name,data,created,updated,deleted,archived,archived_at,parent_pipeline_id) VALUES (?,?,?,?,?,0,0,0,?)",
                (new_id, new_name, json.dumps(data, ensure_ascii=False), ts, ts, pid),
            )
            _sync_pipeline_asset_links(conn, new_id, data)
        fresh = mod.query("SELECT * FROM pipelines WHERE id=?", (new_id,), True)
        return serialize_pipeline(mod, fresh)

    @app.post("/api/pipelines/{pid}/steps/{step_id}/run")
    async def run_step(pid: str, step_id: str, body: StepRunInput | None = None, session=Depends(mod.require_user)):
        return await _dispatch_step(mod, session, pid, step_id.upper(), body)

    @app.post("/api/pipelines/{pid}/run-stale")
    async def run_stale_steps(pid: str, session=Depends(mod.require_user)):
        sync_linked_jobs(mod, pid)
        row = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        if not row:
            raise HTTPException(404, "编排不存在")
        data = json.loads(row["data"])
        steps = data.get("steps") or []
        by_id = {s["id"]: s for s in steps}
        dispatched: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []

        for s in steps:
            if s.get("pending_jobs"):
                continue
            needs_run = (active_artifact_of(s) is None) or bool(stale_deps_of(steps, s))
            if not needs_run:
                continue
            sp = active_spec_of(s)
            if not str(sp.get("prompt") or "").strip() and s.get("kind") != "upscale":
                skipped.append({"step_id": s["id"], "reason": "提示词为空"})
                continue
            missing_up = [d for d in sp.get("deps") or [] if d in by_id and not (active_artifact_of(by_id[d]) or {}).get("asset_id")]
            if missing_up:
                skipped.append({"step_id": s["id"], "reason": f"等待上游 {'、'.join(missing_up)}"})
                continue
            res = await _dispatch_step(mod, session, pid, s["id"], None)
            dispatched.append({"step_id": s["id"], "job_ids": res["job_ids"], "batch_id": res["batch_id"]})

        fresh = mod.query("SELECT * FROM pipelines WHERE id=? AND deleted=0", (pid,), True)
        return {"pipeline": serialize_pipeline(mod, fresh), "dispatched": dispatched, "skipped": skipped}
