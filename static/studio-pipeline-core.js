"use strict";
/* Pure deterministic DAG, lane packing, optical geometric glyphs, and hash-based branch reuse engine. */
(function initPipelineCore(root){
  const VALID_KINDS = ["image", "quick", "upscale"];

  // 4 bespoke optically-balanced 12x12 geometric micro-icons (zero Unicode geometric characters anywhere).
  // Assigned in tier order 1 -> 2 -> 3 -> 0 to lanes 0, 1, 2, 3.
  const LANE_GLYPHS = [
    {
      id: "laneOrb",
      name: "圆形",
      tier: 1,
      path: "M6 1.85 A4.15 4.15 0 1 1 5.999 1.85 Z",
    },
    {
      id: "laneLozenge",
      name: "柔菱形",
      tier: 2,
      path: "M6 1.05 Q6.6 1.05 7.02 1.47 L10.53 4.98 Q10.95 5.4 10.95 6 Q10.95 6.6 10.53 7.02 L7.02 10.53 Q6.6 10.95 6 10.95 Q5.4 10.95 4.98 10.53 L1.47 7.02 Q1.05 6.6 1.05 6 Q1.05 5.4 1.47 4.98 L4.98 1.47 Q5.4 1.05 6 1.05 Z",
    },
    {
      id: "laneSquircle",
      name: "圆角方",
      tier: 3,
      path: "M4.15 2.35 L7.85 2.35 Q9.65 2.35 9.65 4.15 L9.65 7.85 Q9.65 9.65 7.85 9.65 L4.15 9.65 Q2.35 9.65 2.35 7.85 L2.35 4.15 Q2.35 2.35 4.15 2.35 Z",
    },
    {
      id: "laneDelta",
      name: "校准三角",
      tier: 0,
      path: "M5.18 1.95 Q6 0.65 6.82 1.95 L10.65 8.28 Q11.42 9.55 9.92 9.55 L2.08 9.55 Q0.58 9.55 1.35 8.28 Z",
    },
  ];

  function stepCode(seq) {
    let n = Math.max(1, Math.floor(Number(seq) || 1));
    let out = "";
    while (n > 0) {
      n -= 1;
      out = String.fromCharCode(65 + (n % 26)) + out;
      n = Math.floor(n / 26);
    }
    return out;
  }

  function canonicalParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) return {};
    const out = {};
    for (const k of Object.keys(params).sort()) {
      const v = params[k];
      if (v === undefined || v === null || v === "" || v === false) continue;
      if (typeof v === "object" && !Array.isArray(v)) {
        const sub = canonicalParams(v);
        if (Object.keys(sub).length) out[k] = sub;
      } else if (Array.isArray(v)) {
        if (v.length) out[k] = v;
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function uniqueList(list) {
    return [...new Set((list || []).filter(Boolean).map(String))];
  }

  function normalizeRefOrder(deps, staticRefs, rawOrder) {
    const dList = uniqueList(deps);
    const sList = uniqueList(staticRefs);
    const valid = new Set([...dList.map(d => `dep:${d}`), ...sList.map(r => `static:${r}`)]);
    const out = [];
    const seen = new Set();
    for (const tok of (rawOrder || [])) {
      const t = String(tok || "");
      if (valid.has(t) && !seen.has(t)) { out.push(t); seen.add(t); }
    }
    for (const d of dList) { const t = `dep:${d}`; if (!seen.has(t)) { out.push(t); seen.add(t); } }
    for (const r of sList) { const t = `static:${r}`; if (!seen.has(t)) { out.push(t); seen.add(t); } }
    return out;
  }

  function canonicalSpecKey(kind, prompt, deps, staticRefs, params, refOrder) {
    const dList = uniqueList(deps);
    const sList = uniqueList(staticRefs);
    return JSON.stringify({
      kind: VALID_KINDS.includes(kind) ? kind : "image",
      prompt: String(prompt || "").trim(),
      deps: dList,
      static_refs: sList,
      ref_order: normalizeRefOrder(dList, sList, refOrder),
      params: canonicalParams(params),
    });
  }

  function canonicalStateKey(basedOn) {
    const clean = {};
    if (basedOn && typeof basedOn === "object") {
      for (const k of Object.keys(basedOn).sort()) {
        if (k && basedOn[k]) clean[String(k)] = String(basedOn[k]);
      }
    }
    return JSON.stringify(clean);
  }

  function fnv64Hex(str) {
    let h1 = 0x811c9dc5, h2 = 0x9e3779b1;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193);
      h2 ^= (c + i) & 0xff; h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }

  const specHash = (kind, prompt, deps, staticRefs, params, refOrder) => fnv64Hex(canonicalSpecKey(kind, prompt, deps, staticRefs, params, refOrder));
  const stateHash = (basedOn) => fnv64Hex(canonicalStateKey(basedOn));

  function activeSpecOf(step) {
    const specs = step?.specs || [];
    if (!specs.length) return { v: 1, prompt: "", deps: [], static_refs: [], params: {}, artifacts: [] };
    return specs.find(sp => sp.v === step.active_spec) || specs[specs.length - 1];
  }

  function activeArtOf(step) {
    const sp = activeSpecOf(step);
    const arts = sp.artifacts || [];
    if (!step?.active_art) return null;
    return arts.find(a => a.m === step.active_art) || null;
  }

  function headKey(step) {
    const art = activeArtOf(step);
    if (!art) return "";
    return `v${step.active_spec || 1}/${art.m}`;
  }

  function autoSort(steps) {
    const map = new Map(steps.map(s => [s.id, s]));
    const indeg = new Map(steps.map(s => [s.id, 0]));
    const out = new Map(steps.map(s => [s.id, []]));
    for (const s of steps) {
      const deps = uniqueList(activeSpecOf(s).deps).filter(d => map.has(d) && d !== s.id);
      for (const d of deps) {
        indeg.set(s.id, indeg.get(s.id) + 1);
        out.get(d).push(s.id);
      }
    }
    const ready = steps.filter(s => indeg.get(s.id) === 0);
    const sorted = [];
    while (ready.length) {
      ready.sort((a, b) => (a.manual_order || 1e9) - (b.manual_order || 1e9) || a.id.localeCompare(b.id));
      const cur = ready.shift();
      sorted.push(cur);
      for (const nxt of out.get(cur.id)) {
        indeg.set(nxt, indeg.get(nxt) - 1);
        if (indeg.get(nxt) === 0) ready.push(map.get(nxt));
      }
    }
    if (sorted.length !== steps.length) {
      // Fallback: append remaining steps without throwing in UI render
      for (const s of steps) if (!sorted.includes(s)) sorted.push(s);
    }
    sorted.forEach((s, i) => { s.manual_order = i + 1; });
    return sorted;
  }

  function assignLanes(sorted) {
    const indexOf = new Map(sorted.map((s, i) => [s.id, i]));
    const lastChildRow = new Map();
    for (const s of sorted) {
      for (const d of activeSpecOf(s).deps || []) {
        if (!indexOf.has(d)) continue;
        lastChildRow.set(d, Math.max(lastChildRow.get(d) ?? -1, indexOf.get(s.id)));
      }
    }
    const laneOf = new Map();
    const laneBusyUntil = [];
    for (let row = 0; row < sorted.length; row++) {
      const s = sorted[row];
      const deps = (activeSpecOf(s).deps || []).filter(d => indexOf.has(d));
      let chosen = -1;
      for (const d of deps) {
        const pl = laneOf.get(d);
        if (pl !== undefined && lastChildRow.get(d) === row && laneBusyUntil[pl] <= row) {
          chosen = pl;
          break;
        }
      }
      if (chosen === -1 && deps.length && laneOf.get(deps[0]) === 0 && (laneBusyUntil[0] ?? -1) <= row) {
        chosen = 0;
      }
      if (chosen === -1) {
        chosen = laneBusyUntil.findIndex(u => u < row);
        if (chosen === -1) chosen = laneBusyUntil.length;
      }
      laneOf.set(s.id, chosen);
      laneBusyUntil[chosen] = Math.max(laneBusyUntil[chosen] ?? -1, Math.max(row, lastChildRow.get(s.id) ?? row));
    }
    return { laneOf, laneCount: Math.max(1, ...([...laneOf.values()].map(v => v + 1))) };
  }

  function descendantsOf(steps, id) {
    const res = new Set();
    const visit = (cur) => {
      for (const s of steps) {
        if ((activeSpecOf(s).deps || []).includes(cur) && !res.has(s.id)) {
          res.add(s.id);
          visit(s.id);
        }
      }
    };
    visit(id);
    return res;
  }

  function staleDepsOf(steps, step) {
    const art = activeArtOf(step);
    if (!art) return [];
    const byId = new Map(steps.map(s => [s.id, s]));
    const basedOn = art.based_on || {};
    return (activeSpecOf(step).deps || []).filter(did => {
      const up = byId.get(did);
      return up && basedOn[did] !== headKey(up);
    });
  }

  function lineageOf(steps, selectedId) {
    const sel = steps.find(s => s.id === selectedId);
    if (!sel) return { up: new Set(), upStale: new Set(), down: new Set() };
    const up = new Set(activeSpecOf(sel).deps || []);
    const upStale = new Set(staleDepsOf(steps, sel));
    const down = new Set(steps.filter(s => (activeSpecOf(s).deps || []).includes(selectedId)).map(s => s.id));
    return { up, upStale, down };
  }

  function matchArtifactForUpstream(steps, step, spec) {
    const byId = new Map(steps.map(s => [s.id, s]));
    const deps = (spec.deps || []).filter(d => byId.has(d));
    const arts = spec.artifacts || [];
    if (!arts.length) return 0;
    if (!deps.length) return step.active_art && arts.some(a => a.m === step.active_art) ? step.active_art : arts[arts.length - 1].m;
    const expected = {};
    for (const d of deps) {
      const hk = headKey(byId.get(d));
      if (!hk) return step.active_art && arts.some(a => a.m === step.active_art) ? step.active_art : arts[arts.length - 1].m;
      expected[d] = hk;
    }
    const targetKey = canonicalStateKey(expected);
    for (let i = arts.length - 1; i >= 0; i--) {
      if (canonicalStateKey(arts[i].based_on) === targetKey) {
        return arts[i].m;
      }
    }
    return step.active_art && arts.some(a => a.m === step.active_art) ? step.active_art : arts[arts.length - 1].m;
  }

  // Automatically align downstream steps to matching historical artifacts whenever an upstream changes (branch hash reuse!).
  function autoMatchDownstream(pipeline) {
    const steps = pipeline.steps || [];
    const byId = new Map(steps.map(s => [s.id, s]));
    const matched = [];
    for (const step of steps) {
      const sp = activeSpecOf(step);
      const deps = (sp.deps || []).filter(d => byId.has(d));
      if (!deps.length) continue;
      const expected = {};
      let allReady = true;
      for (const d of deps) {
        const hk = headKey(byId.get(d));
        if (!hk) { allReady = false; break; }
        expected[d] = hk;
      }
      if (!allReady) continue;
      const targetKey = canonicalStateKey(expected);
      const curArt = activeArtOf(step);
      if (curArt && canonicalStateKey(curArt.based_on) === targetKey) continue;
      const arts = sp.artifacts || [];
      for (let i = arts.length - 1; i >= 0; i--) {
        if (canonicalStateKey(arts[i].based_on) === targetKey) {
          if (step.active_art !== arts[i].m) {
            step.active_art = arts[i].m;
            matched.push({ stepId: step.id, v: sp.v, m: arts[i].m });
          }
          break;
        }
      }
    }
    return matched;
  }

  // Edit step recipe with spec-hash deduplication & branch reuse:
  // If editing back matches an earlier spec vK, automatically reuse vK instead of creating a duplicate!
  function applyStepEdit(pipeline, stepId, patch) {
    const steps = pipeline.steps || [];
    const step = steps.find(s => s.id === stepId);
    if (!step) return { changed: false };
    const curSpec = activeSpecOf(step);
    const nextKind = patch.kind !== undefined && VALID_KINDS.includes(patch.kind) ? patch.kind : step.kind;
    const nextPrompt = patch.prompt !== undefined ? String(patch.prompt) : curSpec.prompt;
    const blocked = descendantsOf(steps, stepId);
    blocked.add(stepId);
    const rawDeps = patch.deps !== undefined ? patch.deps : (curSpec.deps || []);
    const nextDeps = uniqueList(rawDeps).filter(d => !blocked.has(d) && steps.some(x => x.id === d));
    const nextStaticRefs = patch.static_refs !== undefined ? uniqueList(patch.static_refs).slice(0, 8) : [...(curSpec.static_refs || [])];
    const nextRefOrder = normalizeRefOrder(nextDeps, nextStaticRefs, patch.ref_order !== undefined ? patch.ref_order : curSpec.ref_order);
    const nextParams = patch.params !== undefined ? { ...patch.params } : { ...(curSpec.params || {}) };

    const nextKey = canonicalSpecKey(nextKind, nextPrompt, nextDeps, nextStaticRefs, nextParams, nextRefOrder);
    const curKey = canonicalSpecKey(step.kind, curSpec.prompt, curSpec.deps, curSpec.static_refs, curSpec.params, curSpec.ref_order);
    if (nextKey === curKey && nextKind === step.kind) {
      return { changed: false, reusedSpec: false, v: curSpec.v };
    }

    step.kind = nextKind;
    // Check if ANY existing spec matches this canonical hash -> reuse that branch!
    const existing = (step.specs || []).find(sp =>
      canonicalSpecKey(nextKind, sp.prompt, sp.deps, sp.static_refs, sp.params, sp.ref_order) === nextKey
    );
    if (existing) {
      step.active_spec = existing.v;
      step.active_art = matchArtifactForUpstream(steps, step, existing);
      pipeline.steps = autoSort(steps);
      const autoMatched = autoMatchDownstream(pipeline);
      return { changed: true, reusedSpec: true, v: existing.v, autoMatched };
    }

    // If current spec has never been executed (0 artifacts), update in-place without minting empty versions
    if (!(curSpec.artifacts || []).length) {
      curSpec.prompt = nextPrompt;
      curSpec.deps = nextDeps;
      curSpec.static_refs = nextStaticRefs;
      curSpec.ref_order = nextRefOrder;
      curSpec.params = nextParams;
      curSpec.spec_hash = specHash(nextKind, nextPrompt, nextDeps, nextStaticRefs, nextParams, nextRefOrder);
      pipeline.steps = autoSort(steps);
      const autoMatched = autoMatchDownstream(pipeline);
      return { changed: true, reusedSpec: false, inPlace: true, v: curSpec.v, autoMatched };
    }

    // Otherwise mint a new recipe version vN+1
    const nextV = Math.max(0, ...(step.specs || []).map(sp => sp.v || 0)) + 1;
    step.specs.push({
      v: nextV,
      prompt: nextPrompt,
      deps: nextDeps,
      static_refs: nextStaticRefs,
      ref_order: nextRefOrder,
      params: nextParams,
      spec_hash: specHash(nextKind, nextPrompt, nextDeps, nextStaticRefs, nextParams, nextRefOrder),
      artifacts: [],
    });
    step.active_spec = nextV;
    step.active_art = 0;
    pipeline.steps = autoSort(steps);
    const autoMatched = autoMatchDownstream(pipeline);
    return { changed: true, reusedSpec: false, minted: true, v: nextV, autoMatched };
  }

  function allHeadsOf(step) {
    const out = [];
    for (const sp of (step.specs || [])) {
      const arts = sp.artifacts || [];
      if (!arts.length) {
        out.push({ v: sp.v, m: 0 });
      } else {
        for (const a of arts) out.push({ v: sp.v, m: a.m });
      }
    }
    return out;
  }

  function switchStepHead(pipeline, stepId, nextV, nextM) {
    const step = (pipeline.steps || []).find(s => s.id === stepId);
    if (!step) return { changed: false, autoMatched: [] };
    const sp = (step.specs || []).find(x => x.v === nextV);
    if (!sp) return { changed: false, autoMatched: [] };
    const arts = sp.artifacts || [];
    const targetM = arts.some(a => a.m === nextM) ? nextM : (arts.length ? arts[arts.length - 1].m : 0);
    if (step.active_spec === sp.v && step.active_art === targetM) {
      return { changed: false, autoMatched: [] };
    }
    step.active_spec = sp.v;
    step.active_art = targetM;
    pipeline.steps = autoSort(pipeline.steps);
    const autoMatched = autoMatchDownstream(pipeline);
    return { changed: true, v: sp.v, m: targetM, autoMatched };
  }

  function stepHeadDelta(pipeline, stepId, delta) {
    const step = (pipeline.steps || []).find(s => s.id === stepId);
    if (!step) return { changed: false, autoMatched: [] };
    const heads = allHeadsOf(step);
    if (heads.length <= 1) return { changed: false, autoMatched: [] };
    let idx = heads.findIndex(h => h.v === step.active_spec && h.m === (step.active_art || 0));
    if (idx < 0) idx = heads.length - 1;
    const next = heads[(idx + delta + heads.length) % heads.length];
    return switchStepHead(pipeline, stepId, next.v, next.m);
  }

  function nextPermanentId(pipeline) {
    const used = new Set((pipeline.steps || []).map(s => s.id));
    let seq = Math.max(1, Number(pipeline.next_step_seq) || (pipeline.steps || []).length + 1);
    let id = stepCode(seq);
    while (used.has(id)) { seq += 1; id = stepCode(seq); }
    pipeline.next_step_seq = seq + 1;
    return id;
  }

  function makeStep(id, manualOrder, { kind = "image", prompt = "", deps = [], static_refs = [], params = { ratio: "3:2", count: 1 } } = {}) {
    return {
      id,
      manual_order: manualOrder,
      kind,
      active_spec: 1,
      active_art: 0,
      specs: [{
        v: 1,
        prompt,
        deps: uniqueList(deps),
        static_refs: uniqueList(static_refs),
        params: { ...params },
        spec_hash: specHash(kind, prompt, deps, static_refs, params),
        artifacts: [],
      }],
      pending_jobs: [],
      last_error: "",
    };
  }

  function insertUpstreamStep(pipeline, targetId) {
    const target = (pipeline.steps || []).find(s => s.id === targetId);
    if (!target) return null;
    const id = nextPermanentId(pipeline);
    const newStep = makeStep(id, Math.max(0.5, (target.manual_order || 1) - 0.5), { prompt: "", deps: [] });
    pipeline.steps.push(newStep);
    const curDeps = activeSpecOf(target).deps || [];
    applyStepEdit(pipeline, targetId, { deps: [...curDeps, id] });
    return newStep.id;
  }

  function deriveDownstreamStep(pipeline, sourceId) {
    const src = (pipeline.steps || []).find(s => s.id === sourceId);
    if (!src) return null;
    const id = nextPermanentId(pipeline);
    const newStep = makeStep(id, (src.manual_order || pipeline.steps.length) + 0.5, { prompt: "", deps: [sourceId] });
    pipeline.steps.push(newStep);
    pipeline.steps = autoSort(pipeline.steps);
    return newStep.id;
  }

  function appendStep(pipeline, mode = "tail", anchorId = null) {
    const steps = pipeline.steps || [];
    const id = nextPermanentId(pipeline);
    const deps = mode === "tail" && steps.length
      ? [anchorId && steps.some(s => s.id === anchorId) ? anchorId : steps[steps.length - 1].id]
      : [];
    const newStep = makeStep(id, steps.length + 1, { prompt: "", deps });
    steps.push(newStep);
    pipeline.steps = autoSort(steps);
    return newStep.id;
  }

  function removeStep(pipeline, stepId) {
    const steps = pipeline.steps || [];
    if (steps.length <= 1) return false;
    pipeline.steps = steps.filter(s => s.id !== stepId);
    for (const s of pipeline.steps) {
      for (const sp of s.specs || []) {
        if ((sp.deps || []).includes(stepId)) {
          sp.deps = sp.deps.filter(d => d !== stepId);
          sp.spec_hash = specHash(s.kind, sp.prompt, sp.deps, sp.static_refs, sp.params);
        }
      }
    }
    pipeline.steps = autoSort(pipeline.steps);
    autoMatchDownstream(pipeline);
    return true;
  }

  // Draft writes are per document. A server ACK for revision n may arrive
  // after n+1 was edited; neither that ACK nor a slow background GET may
  // replace the locally visible graph. Requests for one id are sent in order.
  function createEditQueue({write,accept,report,wait=380,schedule=setTimeout,unschedule=clearTimeout}) {
    const rows=new Map();
    const row=id=>{
      let job=rows.get(id);
      if(!job){job={id,rev:0,ack:0,epoch:0,timer:null,flight:null,model:null,retired:false};rows.set(id,job)}
      return job;
    };
    const revision=id=>rows.get(id)?.epoch||0;
    const readable=(id,ticket=revision(id))=>{
      const job=rows.get(id);return revision(id)===ticket&&(!job||job.ack===job.rev);
    };
    function flush(job){
      if(job.retired)return Promise.resolve(false);
      if(job.flight)return job.flight;
      if(job.ack===job.rev)return Promise.resolve(true);
      job.flight=(async()=>{
        while(!job.retired&&job.ack<job.rev){
          const version=job.rev;
          try{
            const saved=await write(job.model);
            if(job.retired)return false;
            job.ack=version;
            if(job.rev===version){job.model=null;accept(saved)}
          }catch(error){if(!job.retired)report(error);return false}
        }
        return !job.retired;
      })().finally(()=>{job.flight=null});
      return job.flight;
    }
    function edit(model,immediate=false){
      if(!model?.id)return Promise.resolve(false);
      const job=row(model.id);job.model=model;job.rev++;job.epoch++;
      if(job.timer!==null){unschedule(job.timer);job.timer=null}
      if(immediate)return flush(job);
      job.timer=schedule(()=>{job.timer=null;void flush(job)},wait);
    }
    // Pending local step changes must finish before operations which read or
    // replace steps on the server. Clean documents make no redundant PUT.
    function settle(id){
      const job=rows.get(id);
      if(!job)return Promise.resolve(true);
      if(job.timer!==null){unschedule(job.timer);job.timer=null}
      return flush(job);
    }
    // Supersede background GETs issued before a confirmed server operation.
    function confirm(id){if(id)row(id).epoch++}
    function retire(id){
      const job=rows.get(id);if(!job)return;
      if(job.timer!==null)unschedule(job.timer);
      job.retired=true;job.model=null;rows.delete(id);
    }
    return {revision,readable,edit,settle,confirm,retire};
  }

  const api = {
    createEditQueue,
    VALID_KINDS,
    LANE_GLYPHS,
    stepCode,
    canonicalParams,
    normalizeRefOrder,
    canonicalSpecKey,
    canonicalStateKey,
    specHash,
    stateHash,
    activeSpecOf,
    activeArtOf,
    headKey,
    autoSort,
    assignLanes,
    descendantsOf,
    staleDepsOf,
    lineageOf,
    autoMatchDownstream,
    applyStepEdit,
    allHeadsOf,
    switchStepHead,
    stepHeadDelta,
    nextPermanentId,
    makeStep,
    insertUpstreamStep,
    deriveDownstreamStep,
    appendStep,
    removeStep,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.StudioPipelineCore = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
