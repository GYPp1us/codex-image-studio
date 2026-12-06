"use strict";
/* Image Studio · Lightweight Multi-Step Pipeline Workspace (v8) */
const StudioPipeline = (() => {
  const C = () => globalThis.StudioPipelineCore;
  const KIND_LABEL = { image: "生图", quick: "速改", upscale: "超分" };
  const RATIOS = ["自动", "3:2", "16:9", "2:3", "1:1"];
  const FACTORS = [4, 16, 64];

  let list = [];
  let activeId = null;
  let selectedId = null;
  let inspTab = "edit"; // 'edit' | 'versions'
  let refMenuOpen = false;
  let loaded = false;
  let loadingPromise = null;
  let saveTimer = null;
  let mobileSheet = null;
  let resizeObs = null;

  const current = () => list.find(p => p.id === activeId) || list[0] || null;
  const assetOf = (p, aid) => p?.assets?.[aid] || (typeof img === "function" ? img(aid) : null);
  const thumbOf = (p, aid) => {
    const a = assetOf(p, aid);
    if (!a) return "";
    return a.thumbnail || a.preview || a.url || `/media/${encodeURIComponent(aid)}?thumbnail=1`;
  };
  const laneColor = (l) => `var(--pipe-lane-${l % 4})`;
  const laneBg = (l) => `var(--pipe-lane-${l % 4}-bg)`;
  const snippet = (t, len = 8) => {
    const s = String(t || "").trim();
    return s.length > len ? s.slice(0, len) + "…" : (s || "未填提示词");
  };

  function laneIcon(lane, size = 9.5) {
    const g = C().LANE_GLYPHS[lane % 4];
    return `<svg width="${size}" height="${size}" viewBox="0 0 12 12" aria-hidden="true"><path d="${g.path}" fill="currentColor"/></svg>`;
  }

  function trackNodeSVG(lane, cx, cy, scalePx, fill, stroke, halo, ringColor = "") {
    const g = C().LANE_GLYPHS[lane % 4];
    const s = scalePx / 12;
    const tx = (cx - 6 * s).toFixed(2);
    const ty = (cy - 6 * s).toFixed(2);
    const outerRing = ringColor
      ? `<path d="${g.path}" fill="none" stroke="${ringColor}" stroke-width="5.2" stroke-linejoin="round" opacity=".24"/>`
      : "";
    return `<g transform="translate(${tx} ${ty}) scale(${s.toFixed(4)})">`
      + outerRing
      + `<path d="${g.path}" fill="${halo}" stroke="${halo}" stroke-width="3.6" stroke-linejoin="round"/>`
      + `<path d="${g.path}" fill="${fill}" stroke="${stroke}" stroke-width="1.25" stroke-linejoin="round"/>`
      + `</g>`;
  }

  const verHTML = (v, m) => `<span class="pipe-ver"><span class="v-main">v${v}</span><span class="v-sub">/${m}</span></span>`;

  function hasStale() {
    const p = current();
    if (!p) return false;
    return (p.steps || []).some(s => C().staleDepsOf(p.steps, s).length > 0);
  }

  function upsertInList(pipeline) {
    if (!pipeline?.id) return;
    if (pipeline.assets && globalThis.StudioService?.ingestLibrary) {
      StudioService.ingestLibrary(Object.values(pipeline.assets));
    }
    const idx = list.findIndex(x => x.id === pipeline.id);
    if (idx >= 0) list[idx] = pipeline;
    else list.unshift(pipeline);
    if (!activeId || !list.some(x => x.id === activeId)) activeId = pipeline.id;
    const cur = current();
    if (cur && (!selectedId || !(cur.steps || []).some(s => s.id === selectedId))) {
      selectedId = cur.steps?.[0]?.id || null;
    }
    if (typeof updateChrome === "function") updateChrome();
  }

  async function load(force = false) {
    if (loadingPromise) return loadingPromise;
    if (loaded && !force && list.length) return list;
    loadingPromise = (async () => {
      const data = await StudioService.api("/api/pipelines", { background: true });
      list = Array.isArray(data?.items) ? data.items : [];
      if (!list.length) {
        const created = await StudioService.api("/api/pipelines", { method: "POST", body: { name: "默认编排" } });
        list = [created];
      }
      if (!activeId || !list.some(p => p.id === activeId)) activeId = list[0].id;
      const cur = current();
      if (cur && (!selectedId || !cur.steps.some(s => s.id === selectedId))) {
        selectedId = cur.steps[0]?.id || null;
      }
      loaded = true;
      if (S.tab === "pipeline") paint();
      if (typeof updateChrome === "function") updateChrome();
      return list;
    })().finally(() => { loadingPromise = null; });
    return loadingPromise;
  }

  async function syncActive() {
    if (!loaded) {
      load().catch(() => {});
      return;
    }
    if (!activeId) return;
    const p = current();
    const hasPending = p && (p.steps || []).some(s => (s.pending_jobs || []).length > 0);
    if (!hasPending && S.tab !== "pipeline") return;
    try {
      const fresh = await StudioService.api(`/api/pipelines/${encodeURIComponent(activeId)}`, { background: true });
      const activeEl = document.activeElement;
      const typingInPipe = activeEl && activeEl.classList?.contains("pipe-ta");
      if (!typingInPipe) {
        upsertInList(fresh);
        if (S.tab === "pipeline") paint();
      }
    } catch {}
  }

  function scheduleSave(immediate = false) {
    const p = current();
    if (!p?.id) return;
    clearTimeout(saveTimer);
    const run = async () => {
      try {
        const saved = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}`, {
          method: "PUT",
          body: {
            name: p.name,
            steps: p.steps,
            snapshots: p.snapshots,
            next_step_seq: p.next_step_seq,
          },
        });
        const typing = document.activeElement?.classList?.contains("pipe-ta");
        if (!typing) {
          upsertInList(saved);
          if (S.tab === "pipeline") paint();
        }
      } catch (err) {
        StudioService.report(err);
      }
    };
    if (immediate) return run();
    saveTimer = setTimeout(run, 380);
  }

  function layout() {
    const p = current();
    const snapCount = p?.snapshots?.length || 0;
    const title = p ? esc(p.name) : "编排";
    return `<header class="top pipe-top">
      <button class="avatar" data-user-avatar data-act="me" aria-label="账户">${StudioService.avatar()}</button>
      <button type="button" class="pipe-proj-btn" data-pipe="projects" aria-label="切换或管理编排"><span>${title}</span>${icon("chevd", 14)}</button>
      <div class="pipe-top-actions">
        <button type="button" class="pipe-chip-btn" data-pipe="snap-list">${icon("snapshot", 13)}<span>${snapCount ? `快照 v${snapCount}` : "快照"}</span></button>
        <button type="button" class="pipe-chip-btn desktop-only" data-pipe="snap-add">${icon("plus", 12)}快照</button>
        <button type="button" class="pipe-chip-btn desktop-only" data-pipe="fork">${icon("fork", 13)}Fork</button>
      </div>
    </header>
    <div class="banner-slot"></div>
    <div class="pipe-shell" id="pipe-shell">
      <div class="pipe-mini-ribbon" id="pipe-mini-ribbon"></div>
      <div class="pipe-canvas-wrap" id="pipe-canvas">
        <div class="pipe-dag" id="pipe-dag">
          <svg class="pipe-svg" id="pipe-svg" aria-hidden="true"></svg>
          <div class="pipe-rows" id="pipe-rows"></div>
        </div>
        <div class="pipe-add-row">
          <button type="button" class="pipe-add-btn" data-pipe="add-step" data-mode="parallel">${icon("plus", 13)}并行步骤</button>
          <button type="button" class="pipe-add-btn" data-pipe="add-step" data-mode="tail">${icon("plus", 13)}末尾步骤</button>
        </div>
      </div>
      <aside class="pipe-inspector" id="pipe-inspector">
        <div class="pipe-insp-head">
          <b id="pipe-insp-title"></b>
          <div class="pipe-insp-subtabs">
            <button type="button" data-pipe="insp-tab" data-v="edit">编辑</button>
            <button type="button" data-pipe="insp-tab" data-v="versions" id="pipe-tab-ver">版本</button>
          </div>
        </div>
        <div class="pipe-insp-scroll" id="pipe-insp-body"></div>
        <footer class="pipe-insp-footer" id="pipe-insp-footer"></footer>
      </aside>
      <div class="pipe-mobile-bar" id="pipe-mobile-bar"></div>
    </div>`;
  }

  function cardHTML(p, s, laneOf, lin, isMobile) {
    const core = C();
    const sp = core.activeSpecOf(s);
    const art = core.activeArtOf(s);
    const lane = laneOf.get(s.id) ?? 0;
    const staleDeps = core.staleDepsOf(p.steps, s);
    const isStale = staleDeps.length > 0;
    const isPending = (s.pending_jobs || []).length > 0;
    const isSel = selectedId === s.id;
    const isUpStale = lin.upStale.has(s.id);
    const isUpFresh = lin.up.has(s.id) && !isUpStale;
    const kindSuffix = s.kind !== "image" ? `<small>· ${KIND_LABEL[s.kind] || s.kind}</small>` : "";

    let badgeTone = "";
    if (isSel) badgeTone = isStale ? "amber" : "sage";
    else if (isUpStale) badgeTone = "amber";
    else if (isUpFresh) badgeTone = "sage";
    const badgeAttr = `data-lane="${lane % 4}"${badgeTone ? ` data-tone="${badgeTone}"` : ""}`;

    const depsHTML = (sp.deps || []).length ? `<div class="pipe-deps">${sp.deps.map(did => {
      const srcStep = p.steps.find(x => x.id === did);
      if (!srcStep) return "";
      const sl = laneOf.get(did) ?? 0;
      const changed = staleDeps.includes(did);
      const tone = changed ? "amber" : (isSel ? "sage" : "");
      const srcSpec = core.activeSpecOf(srcStep);
      return `<span class="pipe-dep-chip" data-lane="${sl % 4}"${tone ? ` data-tone="${tone}"` : ""}>${laneIcon(sl, 9.5)}<b>${esc(srcStep.id)}</b><span class="dep-lbl">${esc(snippet(srcSpec.prompt, isMobile ? 5 : 8))}</span>${verHTML(srcStep.active_spec, srcStep.active_art || 0)}</span>`;
    }).join("")}</div>` : "";

    const heads = core.allHeadsOf(s);
    const canCycle = heads.length > 1;
    const verControl = `<div class="pipe-ver-pill">
      <button type="button" class="step-v" data-pipe="ver-delta" data-id="${esc(s.id)}" data-d="-1" ${canCycle ? "" : "disabled"} aria-label="上一版本">${icon("chevl", 11)}</button>
      <button type="button" class="open-v" data-pipe="open-versions" data-id="${esc(s.id)}" aria-label="打开版本栈">${verHTML(s.active_spec, s.active_art || 0)}</button>
      <button type="button" class="step-v" data-pipe="ver-delta" data-id="${esc(s.id)}" data-d="1" ${canCycle ? "" : "disabled"} aria-label="下一版本">${icon("chevr", 11)}</button>
    </div>`;

    const ratioTxt = sp.params?.ratio && sp.params.ratio !== "auto" ? sp.params.ratio : "自动";
    const metaSub = s.kind === "upscale" ? `${sp.params?.factor || 4}× 超分` : `${KIND_LABEL[s.kind] || "生图"} · ${ratioTxt}`;
    const thumbUrl = art?.asset_id ? thumbOf(p, art.asset_id) : "";
    const thumbEl = thumbUrl
      ? `<button type="button" class="pipe-thumb picked" data-pipe="preview-asset" data-asset="${esc(art.asset_id)}" aria-label="预览产物"><img src="${esc(thumbUrl)}" alt="" loading="lazy" decoding="async"></button>`
      : `<span class="pipe-thumb">${isPending ? '<span class="spin"></span>' : icon("sparkle", 14)}</span>`;

    let metaEl = "", stateEl = "";
    if (isPending) {
      metaEl = `<div class="pipe-out-meta"><b>正在运行 ${s.pending_jobs.length} 项任务…</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<span class="pipe-state run"><span class="spin"></span>运行中</span>`;
    } else if (isStale) {
      const oldList = staleDeps.map(d => {
        const prev = (art?.based_on || {})[d] || "v1/0";
        const [sv, sm] = prev.replace(/^v/, "").split("/");
        return `<span class="pipe-inline-tag">${laneIcon(laneOf.get(d) ?? 0, 8.5)}${esc(d)} ${verHTML(sv || 1, sm || 0)}</span>`;
      }).join(" ");
      metaEl = `<div class="pipe-out-meta stale"><b>旧上游 ${oldList}</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<button type="button" class="pipe-state stale" data-pipe="run-step" data-id="${esc(s.id)}">${icon("stale", 12)}重跑</button>`;
    } else if (art?.asset_id) {
      metaEl = `<div class="pipe-out-meta"><b>${esc(art.dims || "已生成")}</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<span class="pipe-state ok">${icon("fresh", 13)}最新</span>`;
    } else if (s.last_error) {
      metaEl = `<div class="pipe-out-meta err"><b>${esc(s.last_error)}</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<button type="button" class="pipe-state stale" data-pipe="run-step" data-id="${esc(s.id)}">${icon("play", 11)}重试</button>`;
    } else {
      metaEl = `<div class="pipe-out-meta"><b>待运行</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<button type="button" class="pipe-state idle" data-pipe="run-step" data-id="${esc(s.id)}">${icon("play", 11)}运行</button>`;
    }

    const linCls = isUpStale ? " lineage-stale" : (isUpFresh ? " lineage-up" : "");
    const promptTxt = (sp.prompt || "").trim();
    return `<article class="pipe-card${isSel ? " selected" : ""}${isStale ? " stale" : ""}${linCls}" data-pipe="select" data-id="${esc(s.id)}">
      <div class="pipe-card-in">
        <div class="pipe-card-head">
          <span class="pipe-step-id" ${badgeAttr}>${laneIcon(lane, 9.5)}${esc(s.id)}${kindSuffix}</span>
          <p class="pipe-prompt${promptTxt ? "" : " empty"}">${esc(promptTxt || "点击编写本步提示词…")}</p>
          ${verControl}
        </div>
        ${depsHTML}
        <div class="pipe-foot">${thumbEl}${metaEl}${stateEl}</div>
      </div>
    </article>`;
  }

  function inspectorBodyHTML(p, s, laneOf) {
    const core = C();
    const sp = core.activeSpecOf(s);
    const staleDeps = core.staleDepsOf(p.steps, s);
    const isPending = (s.pending_jobs || []).length > 0;

    if (inspTab === "versions") {
      return [...(s.specs || [])].reverse().map(spec => {
        const isSpecActive = spec.v === s.active_spec;
        const depTags = (spec.deps || []).length
          ? spec.deps.map(d => `<span class="pipe-vg-tag" data-lane="${(laneOf.get(d) ?? 0) % 4}">${laneIcon(laneOf.get(d) ?? 0, 8.5)}${esc(d)}</span>`).join("")
          : '<span class="pipe-vg-tag">起始</span>';
        const arts = spec.artifacts || [];
        const artGrid = arts.length
          ? `<div class="pipe-art-grid">${arts.map(a => {
              const on = isSpecActive && a.m === s.active_art;
              const u = a.asset_id ? thumbOf(p, a.asset_id) : "";
              const entries = Object.entries(a.based_on || {});
              const prov = entries.length
                ? entries.map(([k, v]) => {
                    const [sv, sm] = String(v).replace(/^v/, "").split("/");
                    return `<span class="pipe-inline-tag" data-lane="${(laneOf.get(k) ?? 0) % 4}">${laneIcon(laneOf.get(k) ?? 0, 7.5)}${esc(k)} ${verHTML(sv || 1, sm || 0)}</span>`;
                  }).join("·")
                : "无上游";
              return `<button type="button" class="pipe-art-cell${on ? " on" : ""}" data-pipe="pick-ver" data-id="${esc(s.id)}" data-v="${spec.v}" data-m="${a.m}">
                <span class="art-img">${u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async">` : icon("sparkle", 16)}</span>
                <b>${verHTML(spec.v, a.m)}${on ? icon("fresh", 12) : ""}</b>
                <small>${prov}</small>
              </button>`;
            }).join("")}</div>`
          : `<div class="pipe-art-empty">此配方尚未运行</div>`;
        return `<div class="pipe-ver-group${isSpecActive ? " active-spec" : ""}">
          <div class="pipe-vg-head"><b>v${spec.v} ${depTags}</b><span class="pipe-vg-count">${arts.length} 张</span></div>
          <p class="pipe-vg-prompt">${esc(spec.prompt || "未填提示词")}</p>
          ${artGrid}
        </div>`;
      }).join("");
    }

    const dynThumbs = (sp.deps || []).map(did => {
      const srcStep = p.steps.find(x => x.id === did);
      if (!srcStep) return "";
      const l = laneOf.get(did) ?? 0;
      const srcArt = core.activeArtOf(srcStep);
      const u = srcArt?.asset_id ? thumbOf(p, srcArt.asset_id) : "";
      const changed = staleDeps.includes(did);
      return `<div class="pipe-ref-item dyn${changed ? " dyn-stale" : ""}">
        ${u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async">` : laneIcon(l, 16)}
        <span class="tag">${laneIcon(l, 7.5)}${esc(srcStep.id)} ${verHTML(srcStep.active_spec, srcStep.active_art || 0)}</span>
        <button type="button" class="rm" data-pipe="rm-dep" data-id="${esc(s.id)}" data-dep="${esc(did)}" aria-label="移除前置 ${esc(did)}">${icon("x", 9)}</button>
      </div>`;
    }).join("");

    const staticThumbs = (sp.static_refs || []).map(aid => {
      const u = thumbOf(p, aid);
      return `<div class="pipe-ref-item">
        ${u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async">` : icon("assets", 16)}
        <button type="button" class="rm" data-pipe="rm-static" data-id="${esc(s.id)}" data-asset="${esc(aid)}" aria-label="移除参考图">${icon("x", 9)}</button>
      </div>`;
    }).join("");

    const blocked = core.descendantsOf(p.steps, s.id);
    const candidates = p.steps.filter(x => x.id !== s.id);
    const submenuHTML = refMenuOpen ? `<div class="pipe-ref-submenu" id="pipe-ref-submenu">
      <div class="pipe-sub-head"><span>前置步骤输出（动态引用）</span><button type="button" data-pipe="toggle-ref-menu" aria-label="收起">${icon("x", 13)}</button></div>
      <div class="pipe-sub-list">${candidates.length ? candidates.map(c => {
        const on = (sp.deps || []).includes(c.id);
        const isDesc = blocked.has(c.id);
        const l = laneOf.get(c.id) ?? 0;
        const csp = core.activeSpecOf(c);
        return `<button type="button" class="pipe-sub-row${on ? " on" : ""}" data-pipe="toggle-dep" data-id="${esc(s.id)}" data-dep="${esc(c.id)}" ${isDesc ? "disabled" : ""}>
          <span class="pipe-sub-id" data-lane="${l % 4}">${laneIcon(l, 9)}${esc(c.id)}</span>
          <span class="sub-txt">${esc(snippet(csp.prompt, 16))}</span>
          <span class="sub-tag">${isDesc ? "防环" : verHTML(c.active_spec, c.active_art || 0)}</span>
          ${on ? icon("check", 13) : ""}
        </button>`;
      }).join("") : '<span class="pipe-sub-empty">暂无其他前置步骤</span>'}</div>
      <button type="button" class="pipe-sub-static" data-pipe="pick-static" data-id="${esc(s.id)}">${icon("imgplus", 14)}从资产 / 参考图库选择或上传</button>
    </div>` : "";

    const curRatio = sp.params?.ratio === "auto" || !sp.params?.ratio ? "自动" : sp.params.ratio;
    const curCount = Math.max(1, Math.min(20, Number(sp.params?.count) || 1));
    const curFactor = Number(sp.params?.factor) || 4;
    const curSize = sp.params?.size && sp.params.size !== "auto" ? sp.params.size : "自动";

    const qsHTML = s.kind === "upscale"
      ? `<div class="pipe-qs-bar">
          <div class="pipe-qs-group" role="group" aria-label="超分倍率">${FACTORS.map(f => `<button type="button" class="${curFactor === f ? "on" : ""}" data-pipe="set-param" data-id="${esc(s.id)}" data-k="factor" data-v="${f}">${f}×</button>`).join("")}</div>
        </div>`
      : `<div class="pipe-qs-bar">
          <div class="pipe-qs-group" role="group" aria-label="画幅">${RATIOS.map(r => `<button type="button" class="${curRatio === r ? "on" : ""}" data-pipe="set-param" data-id="${esc(s.id)}" data-k="ratio" data-v="${esc(r)}">${esc(r)}</button>`).join("")}</div>
          ${s.kind === "image" ? `<div class="pipe-qs-num" role="group" aria-label="数量"><span>数量</span><div class="pipe-mini-stepper"><button type="button" data-pipe="step-count" data-id="${esc(s.id)}" data-d="-1" ${curCount <= 1 ? "disabled" : ""} aria-label="减少">${icon("minus", 12)}</button><output>${curCount}张</output><button type="button" data-pipe="step-count" data-id="${esc(s.id)}" data-d="1" ${curCount >= 20 ? "disabled" : ""} aria-label="增加">${icon("plus", 12)}</button></div></div>` : ""}
          <div class="pipe-qs-group" role="group" aria-label="增强开关">
            <button type="button" class="${sp.params?.polish ? "on" : ""}" data-pipe="toggle-param" data-id="${esc(s.id)}" data-k="polish">润色</button>
            <button type="button" class="${sp.params?.transparent ? "on" : ""}" data-pipe="toggle-param" data-id="${esc(s.id)}" data-k="transparent">透明</button>
          </div>
        </div>`;

    const staleBanner = staleDeps.length ? `<div class="pipe-stale-banner">
      <b>${staleDeps.map(d => `<span class="pipe-inline-tag">${laneIcon(laneOf.get(d) ?? 0, 9.5)}${esc(d)}</span>`).join("、")} 已更新</b>
      <button type="button" class="pipe-run-btn amber sm" data-pipe="run-step" data-id="${esc(s.id)}" ${isPending ? "disabled" : ""}>${icon("play", 11)}生成 ${verHTML(s.active_spec, (sp.artifacts || []).length + 1)}</button>
    </div>` : "";

    return `<div class="pipe-editor-body">
      ${staleBanner}
      <div class="pipe-composer">
        <div class="pipe-composer-top">
          <span class="lbl">提示词</span>
          <div class="pipe-kind-seg" role="group" aria-label="步骤类型">
            ${["image", "quick", "upscale"].map(k => `<button type="button" class="${s.kind === k ? "on" : ""}" data-pipe="set-kind" data-id="${esc(s.id)}" data-v="${k}">${KIND_LABEL[k]}</button>`).join("")}
          </div>
          <button type="button" class="pipe-tpl-btn" data-pipe="load-tpl" data-id="${esc(s.id)}">${icon("book", 13)}加载模板 ${icon("chevd", 11)}</button>
        </div>
        <textarea class="pipe-ta" data-pipe-prompt="${esc(s.id)}" rows="4" maxlength="24000" placeholder="描述这一步的画面、局部参考或修改要求…">${esc(sp.prompt || "")}</textarea>
        <div class="pipe-ref-strip">
          ${dynThumbs}${staticThumbs}
          <button type="button" class="pipe-ref-add${refMenuOpen ? " open" : ""}" data-pipe="toggle-ref-menu" aria-expanded="${refMenuOpen}">${icon("plus", 15)}<span>添加</span></button>
        </div>
        ${submenuHTML}
      </div>
      ${qsHTML}
      <button type="button" class="pipe-param-row" data-pipe="step-params" data-id="${esc(s.id)}">
        <span><b>参数覆写</b><small>${esc(curSize === "自动" ? "自动尺寸" : curSize + " 长边")} · ${esc(sp.params?.image_backend?.image_model || "默认渠道与模型")}</small></span>
        <span class="pipe-chev-muted">${icon("chevr", 14)}</span>
      </button>
      <div class="pipe-derive-row">
        <button type="button" class="pipe-derive-btn" data-pipe="insert-up" data-id="${esc(s.id)}">${icon("branchup", 14)}前插参考</button>
        <button type="button" class="pipe-derive-btn" data-pipe="derive-down" data-id="${esc(s.id)}">${icon("branchdown", 14)}派生下游</button>
      </div>
      <div class="pipe-step-actions">
        <button type="button" class="pipe-run-btn grow${staleDeps.length ? " amber" : ""}" data-pipe="run-step" data-id="${esc(s.id)}" ${isPending ? "disabled" : ""}>${isPending ? '<span class="spin"></span>运行中…' : `${icon("play", 13)}运行本步 ${verHTML(s.active_spec, (sp.artifacts || []).length + 1)}`}</button>
        ${p.steps.length > 1 ? `<button type="button" class="link-btn danger" data-pipe="del-step" data-id="${esc(s.id)}">删除</button>` : ""}
      </div>
    </div>`;
  }

  function drawFloatingTrack(p, laneOf, laneCount, lin) {
    const wrap = $("#pipe-dag"), svg = $("#pipe-svg");
    if (!wrap || !svg || wrap.offsetParent === null) return;
    const isMobile = !(typeof StudioLandscape !== "undefined" && StudioLandscape.wide());
    const stepPx = isMobile ? 11.5 : 13.5, padL = isMobile ? 11.5 : 14.5;
    const trackW = Math.min(isMobile ? 58 : 74, Math.max(isMobile ? 44 : 54, padL * 2 + (laneCount - 1) * stepPx));
    wrap.style.setProperty("--track-w", trackW + "px");

    const box = wrap.getBoundingClientRect();
    const h = Math.max(1, wrap.scrollHeight);
    svg.setAttribute("viewBox", `0 0 ${trackW} ${h}`);
    svg.setAttribute("height", String(h));

    const pos = new Map();
    wrap.querySelectorAll(".pipe-card").forEach(el => {
      const s = p.steps.find(x => x.id === el.dataset.id);
      if (!s) return;
      const lane = laneOf.get(s.id) ?? 0;
      const badge = el.querySelector(".pipe-step-id");
      const r = badge ? badge.getBoundingClientRect() : el.getBoundingClientRect();
      pos.set(s.id, { x: padL + lane * stepPx, y: (r.top - box.top) + r.height / 2, s, lane });
    });

    const core = C();
    const edgeD = (from, to) => {
      if (Math.abs(to.x - from.x) < 0.5) return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
      const span = Math.min(30, Math.max(14, (to.y - from.y) * 0.42));
      return to.x > from.x
        ? `M ${from.x} ${from.y} C ${from.x} ${from.y + span * 0.6}, ${to.x} ${from.y + span * 0.4}, ${to.x} ${from.y + span} L ${to.x} ${to.y}`
        : `M ${from.x} ${from.y} L ${from.x} ${to.y - span} C ${from.x} ${to.y - span * 0.4}, ${to.x} ${to.y - span * 0.6}, ${to.x} ${to.y}`;
    };

    let basePaths = "", hiPaths = "", dots = "";
    for (const srcStep of p.steps) {
      const from = pos.get(srcStep.id);
      if (!from) continue;
      const children = p.steps.filter(t => (core.activeSpecOf(t).deps || []).includes(srcStep.id));
      for (const kid of children) {
        const to = pos.get(kid.id);
        if (!to) continue;
        const d = edgeD(from, to);
        const isUpToSel = kid.id === selectedId && lin.up.has(srcStep.id);
        const isStaleEdge = isUpToSel && lin.upStale.has(srcStep.id);
        const isDownFromSel = srcStep.id === selectedId && lin.down.has(kid.id);

        if (isStaleEdge) {
          hiPaths += `<path d="${d}" fill="none" stroke="var(--amber-ink)" stroke-width="${isMobile ? 2.2 : 2.5}" stroke-linecap="round"/>`;
        } else if (isUpToSel) {
          hiPaths += `<path d="${d}" fill="none" stroke="var(--sage-ink)" stroke-width="${isMobile ? 2.2 : 2.5}" stroke-linecap="round"/>`;
        } else if (isDownFromSel) {
          hiPaths += `<path d="${d}" fill="none" stroke="var(--sage-ink)" stroke-width="${isMobile ? 1.9 : 2.1}" stroke-linecap="round" stroke-dasharray="4 3" opacity=".78"/>`;
        } else {
          basePaths += `<path d="${d}" fill="none" stroke="${laneBg(from.lane)}" stroke-width="${isMobile ? 2.2 : 2.5}" stroke-linecap="round"/>`;
        }
      }
    }

    for (const s of p.steps) {
      const pt = pos.get(s.id);
      if (!pt) continue;
      const isStale = core.staleDepsOf(p.steps, s).length > 0;
      const isSel = s.id === selectedId;
      const isUpStale = lin.upStale.has(s.id);
      const isUpFresh = lin.up.has(s.id) && !isUpStale;
      const isDown = lin.down.has(s.id);

      let col = laneColor(pt.lane), fill = col, ring = "";
      if (isSel) {
        col = isStale ? "var(--amber-ink)" : "var(--sage-ink)";
        fill = isStale ? "var(--amber)" : col;
        ring = col;
      } else if (isUpStale) {
        col = "var(--amber-ink)"; fill = "var(--amber-ink)"; ring = "var(--amber-ink)";
      } else if (isUpFresh) {
        col = "var(--sage-ink)"; fill = "var(--sage-ink)";
      } else if (isDown) {
        col = "var(--sage-ink)"; fill = "var(--surface)";
      } else if (isStale) {
        col = "var(--amber-ink)"; fill = "var(--amber)";
      }
      const sizePx = isMobile ? (isSel ? 13.4 : 11.4) : (isSel ? 15 : 12.8);
      dots += trackNodeSVG(pt.lane, pt.x, pt.y, sizePx, fill, col, "var(--surface)", ring);
    }
    svg.innerHTML = basePaths + hiPaths + dots;
  }

  function paint() {
    if (S.tab !== "pipeline") return;
    const p = current();
    const rows = $("#pipe-rows");
    if (!rows) return;
    if (!p) {
      rows.innerHTML = '<div class="boot-state"><span class="spin"></span>正在载入编排</div>';
      return;
    }

    rows.querySelectorAll(".boot-state").forEach(el => el.remove());

    const core = C();
    p.steps = core.autoSort(p.steps || []);
    if (!selectedId || !p.steps.some(s => s.id === selectedId)) selectedId = p.steps[0]?.id || null;
    const { laneOf, laneCount } = core.assignLanes(p.steps);
    const lin = core.lineageOf(p.steps, selectedId);
    const isMobile = !(typeof StudioLandscape !== "undefined" && StudioLandscape.wide());

    const projSpan = $(".pipe-proj-btn > span");
    if (projSpan) projSpan.textContent = p.name;
    const snapSpan = $('[data-pipe="snap-list"] > span');
    if (snapSpan) snapSpan.textContent = p.snapshots?.length ? `快照 v${p.snapshots.length}` : "快照";

    syncList(rows, p.steps, s => s.id, s => cardHTML(p, s, laneOf, lin, isMobile));

    const ribbon = $("#pipe-mini-ribbon");
    if (ribbon) {
      const rHtml = p.steps.map(s => {
        const isStale = core.staleDepsOf(p.steps, s).length > 0;
        const l = laneOf.get(s.id) ?? 0;
        return `<button type="button" class="pipe-mini-node${selectedId === s.id ? " on" : ""}${isStale ? " stale" : ""}" data-lane="${l % 4}" data-pipe="select" data-id="${esc(s.id)}">${laneIcon(l, 8.5)}${esc(s.id)} ${verHTML(s.active_spec, s.active_art || 0)}</button>`;
      }).join("");
      if (ribbon.dataset.h !== rHtml) { ribbon.innerHTML = rHtml; ribbon.dataset.h = rHtml; }
    }

    const curStep = p.steps.find(s => s.id === selectedId) || p.steps[0];
    const staleList = p.steps.filter(s => core.staleDepsOf(p.steps, s).length > 0);
    const unrunList = p.steps.filter(s => !core.activeArtOf(s));
    const needRunCount = new Set([...staleList.map(x => x.id), ...unrunList.map(x => x.id)]).size;

    if (curStep) {
      const curLane = laneOf.get(curStep.id) ?? 0;
      const curStale = core.staleDepsOf(p.steps, curStep).length > 0;
      const titleEl = $("#pipe-insp-title");
      if (titleEl) titleEl.innerHTML = `<span class="pipe-step-id" data-lane="${curLane % 4}" data-tone="${curStale ? "amber" : "sage"}">${laneIcon(curLane, 9.5)}${esc(curStep.id)}</span>`;
      const verTab = $("#pipe-tab-ver");
      if (verTab) verTab.innerHTML = `版本 ${verHTML(curStep.active_spec, curStep.active_art || 0)}`;
      $$('[data-pipe="insp-tab"]').forEach(b => b.classList.toggle("on", b.dataset.v === inspTab));

      const inspBody = $("#pipe-insp-body");
      if (inspBody && (!inspBody.contains(document.activeElement) || !document.activeElement.classList?.contains("pipe-ta"))) {
        const bodyHTML = inspectorBodyHTML(p, curStep, laneOf);
        if (inspBody.dataset.h !== bodyHTML) { inspBody.innerHTML = bodyHTML; inspBody.dataset.h = bodyHTML; }
      }
      if (mobileSheet?.isConnected) {
        const mBody = $(".pipe-mobile-sheet-body", mobileSheet);
        const mVer = $(".pipe-sheet-ver-tab", mobileSheet);
        if (mVer) mVer.innerHTML = `版本 ${verHTML(curStep.active_spec, curStep.active_art || 0)}`;
        $$('[data-pipe="insp-tab"]', mobileSheet).forEach(b => b.classList.toggle("on", b.dataset.v === inspTab));
        if (mBody && (!mBody.contains(document.activeElement) || !document.activeElement.classList?.contains("pipe-ta"))) {
          const bHtml = inspectorBodyHTML(p, curStep, laneOf);
          if (mBody.dataset.h !== bHtml) { mBody.innerHTML = bHtml; mBody.dataset.h = bHtml; }
        }
      }
    }

    const summaryTitle = staleList.length
      ? `${staleList.length} 步待更新`
      : unrunList.length ? `${unrunList.length} 步待运行` : "全部最新";
    const summarySub = staleList.length
      ? staleList.map(x => x.id).join("、")
      : `共 ${p.steps.length} 步`;
    const runBtnLabel = staleList.length ? `重跑 (${staleList.length})` : needRunCount ? `运行 (${needRunCount})` : "全部最新";

    const dFoot = $("#pipe-insp-footer");
    if (dFoot) {
      dFoot.innerHTML = `<div class="pipe-budget"><b>${esc(summaryTitle)}</b><span>${esc(summarySub)}</span></div>
        <button type="button" class="pipe-run-btn${staleList.length ? " amber" : ""}" data-pipe="run-stale" ${needRunCount ? "" : "disabled"}>${icon(needRunCount ? "play" : "fresh", 13)}${esc(runBtnLabel)}</button>`;
    }
    const mBar = $("#pipe-mobile-bar");
    if (mBar) {
      mBar.innerHTML = `<button type="button" class="pipe-mobile-sum" data-pipe="open-mobile-sheet"><b>${esc(summaryTitle)}</b><span>编辑步骤 ${esc(curStep?.id || "")} · 共 ${p.steps.length} 步</span></button>
        <button type="button" class="pipe-run-btn${staleList.length ? " amber" : ""}" data-pipe="run-stale" ${needRunCount ? "" : "disabled"}>${icon(needRunCount ? "play" : "fresh", 12)}${esc(runBtnLabel)}</button>`;
    }

    requestAnimationFrame(() => drawFloatingTrack(p, laneOf, laneCount, lin));
    if (typeof updateChrome === "function") updateChrome();
  }

  function openMobileStepSheet(tab = "edit") {
    const p = current();
    if (!p) return;
    const s = p.steps.find(x => x.id === selectedId) || p.steps[0];
    if (!s) return;
    inspTab = tab;
    const { laneOf } = C().assignLanes(p.steps);
    const l = laneOf.get(s.id) ?? 0;
    const html = `<div class="pipe-sheet-subhead">
        <span class="pipe-step-id" data-lane="${l % 4}" data-tone="sage">${laneIcon(l, 9.5)}${esc(s.id)}</span>
        <div class="pipe-insp-subtabs">
          <button type="button" class="${inspTab === "edit" ? "on" : ""}" data-pipe="insp-tab" data-v="edit">编辑</button>
          <button type="button" class="pipe-sheet-ver-tab${inspTab === "versions" ? " on" : ""}" data-pipe="insp-tab" data-v="versions">版本 ${verHTML(s.active_spec, s.active_art || 0)}</button>
        </div>
      </div>
      <div class="pipe-mobile-sheet-body">${inspectorBodyHTML(p, s, laneOf)}</div>`;
    mobileSheet = openSheet({ title: `步骤 ${s.id}`, cls: "pipe-step-sheet", html });
    mobileSheet.cleanup = () => { mobileSheet = null; refMenuOpen = false; };
  }

  function openProjectsSheet() {
    const cur = current();
    const html = `<div class="pipe-sheet-stack">
      ${list.map(p => `<div class="pipe-sheet-item${p.id === cur?.id ? " on" : ""}">
        <button type="button" class="pipe-sheet-main" data-pipe="choose-proj" data-id="${esc(p.id)}">
          <b>${esc(p.name)}</b>
          <small>${(p.steps || []).length} 步 · ${(p.snapshots || []).length} 个快照</small>
        </button>
        <button type="button" class="icon-btn" data-pipe="rename-proj" data-id="${esc(p.id)}" aria-label="重命名">${icon("edit", 16)}</button>
        ${list.length > 1 ? `<button type="button" class="icon-btn" data-pipe="del-proj" data-id="${esc(p.id)}" aria-label="删除">${icon("trash", 16)}</button>` : ""}
      </div>`).join("")}
      <div class="btn-row">
        <button type="button" class="secondary pipe-sheet-btn-sec" data-pipe="fork">${icon("fork", 15)}Fork 当前</button>
        <button type="button" class="primary pipe-sheet-btn-pri" data-pipe="new-proj">${icon("plus", 15)}新建编排</button>
      </div>
    </div>`;
    openSheet({ title: "编排项目", html });
  }

  function openSnapshotsSheet() {
    const p = current();
    if (!p) return;
    const snaps = [...(p.snapshots || [])].reverse();
    const html = `<div class="pipe-sheet-stack">
      ${snaps.length ? snaps.map(sn => {
        const tags = Object.entries(sn.heads || {}).map(([sid, ptr]) => `${esc(sid)} v${ptr.v}/${ptr.m}`).join(" · ");
        return `<div class="pipe-sheet-item">
          <div class="pipe-sheet-main"><b>${esc(sn.name)}</b><small>${tags || "空快照"}</small></div>
          <button type="button" class="pill-btn" data-pipe="restore-snap" data-id="${esc(sn.id)}">恢复</button>
        </div>`;
      }).join("") : '<p class="empty pipe-sheet-empty">还没有快照，点下方保存当前全链版本</p>'}
      <button type="button" class="primary pipe-sheet-btn-full" data-pipe="snap-add">${icon("snapshot", 15)}保存当前快照</button>
    </div>`;
    openSheet({ title: "整链快照", html });
  }

  function openStepParamsSheet(stepId) {
    const p = current();
    const s = p?.steps.find(x => x.id === stepId);
    if (!s) return;
    const sp = C().activeSpecOf(s);
    const curSize = sp.params?.size && sp.params.size !== "auto" ? sp.params.size : "自动";
    const sizes = ["自动", "1K", "2K", "4K"];
    const html = `<div class="pipe-sheet-stack lg">
      <div><div class="field-label pipe-sheet-label-top">目标尺寸</div>
        <div class="opts c4">${sizes.map(sz => `<button type="button" class="opt${curSize === sz ? " on" : ""}" data-pipe="set-param-sheet" data-id="${esc(s.id)}" data-k="size" data-v="${esc(sz)}">${esc(sz)}</button>`).join("")}</div>
      </div>
      <div class="btn-row"><button type="button" class="primary pipe-sheet-btn-full" data-act="sheet-close">完成</button></div>
    </div>`;
    openSheet({ stack: true, title: `步骤 ${s.id} · 参数覆写`, html });
  }

  async function importFromComposer() {
    await load();
    const isUp = S.mode === "up";
    const prompt = isUp ? (S.upc.inj || "").trim() : (S.composer.prompt || "").trim();
    const staticRefs = isUp ? (S.upc.src ? [S.upc.src] : []) : [...(S.composer.refs || [])];
    const kind = isUp ? "upscale" : "image";
    const params = isUp
      ? { factor: Number(String(S.upc.factor || "4×").replace("×", "")) || 4 }
      : {
          ratio: S.composer.ratio === "自动" ? "auto" : S.composer.ratio,
          size: S.composer.size === "自动" ? "auto" : S.composer.size,
          count: S.composer.count || 1,
          polish: !!S.composer.polish,
          transparent: !!S.composer.transparent,
          ...(S.composer.imageBackend ? { image_backend: { ...S.composer.imageBackend } } : {}),
        };

    const cur = current();
    const firstStep = cur?.steps?.length === 1 ? cur.steps[0] : null;
    const firstEmpty = firstStep && !C().activeSpecOf(firstStep).prompt.trim() && !(C().activeSpecOf(firstStep).artifacts || []).length;

    const appendToCurrent = async () => {
      const p = current();
      if (!p) return;
      if (firstEmpty) {
        C().applyStepEdit(p, firstStep.id, { kind, prompt, static_refs: staticRefs, params });
        selectedId = firstStep.id;
      } else {
        const nid = C().appendStep(p, "tail", selectedId);
        C().applyStepEdit(p, nid, { kind, prompt, static_refs: staticRefs, params });
        selectedId = nid;
      }
      inspTab = "edit";
      await scheduleSave(true);
      await go("pipeline");
      toast(`已发送到「${p.name}」· 步骤 ${selectedId}`);
    };

    const createNew = async () => {
      const title = prompt ? prompt.slice(0, 14) : "快速编排";
      const created = await StudioService.api("/api/pipelines", {
        method: "POST",
        body: { name: title, initial_step: { kind, prompt, static_refs: staticRefs, params } },
      });
      upsertInList(created);
      activeId = created.id;
      selectedId = created.steps?.[0]?.id || "A";
      inspTab = "edit";
      await go("pipeline");
      toast(`已新建编排「${created.name}」`);
    };

    if (firstEmpty || !cur) {
      await appendToCurrent();
      return;
    }
    const L = openSheet({
      title: "发送到编排",
      html: `<div class="pipe-sheet-stack">
        <button type="button" class="menu-row" data-send-pipe="append">${icon("pipeline", 20)}<span>追加到当前编排「${esc(cur.name)}」</span><span class="rt">${cur.steps.length} 步</span></button>
        <button type="button" class="menu-row" data-send-pipe="new">${icon("plus", 20)}<span>作为新编排起点</span></button>
      </div>`,
    });
    L.addEventListener("click", async (ev) => {
      const b = ev.target.closest("[data-send-pipe]");
      if (!b) return;
      await back();
      if (b.dataset.sendPipe === "append") await appendToCurrent();
      else await createNew();
    });
  }

  async function handleAction(el) {
    const act = el.dataset.pipe;
    const p = current();
    const core = C();
    const id = el.dataset.id;

    switch (act) {
      case "select": {
        if (!p || !id) return;
        const wasSel = selectedId === id;
        selectedId = id;
        refMenuOpen = false;
        paint();
        const isWide = typeof StudioLandscape !== "undefined" && StudioLandscape.wide();
        if (!isWide && wasSel) openMobileStepSheet("edit");
        break;
      }
      case "open-mobile-sheet":
        openMobileStepSheet(inspTab);
        break;
      case "insp-tab":
        inspTab = el.dataset.v || "edit";
        refMenuOpen = false;
        paint();
        break;
      case "open-versions":
        selectedId = id;
        inspTab = "versions";
        refMenuOpen = false;
        paint();
        if (!(typeof StudioLandscape !== "undefined" && StudioLandscape.wide())) openMobileStepSheet("versions");
        break;
      case "ver-delta": {
        if (!p) return;
        const res = core.stepHeadDelta(p, id, Number(el.dataset.d));
        if (res.changed) {
          selectedId = id;
          paint();
          const pill = $(`.pipe-card[data-id="${id}"] .pipe-ver-pill`);
          if (pill && !RM) { pill.classList.remove("tick"); void pill.offsetWidth; pill.classList.add("tick"); }
          if (res.autoMatched?.length) {
            toast(`已自动匹配下游分支：${res.autoMatched.map(m => `${m.stepId} v${m.v}/${m.m}`).join("、")}`);
          }
          scheduleSave();
        }
        break;
      }
      case "pick-ver": {
        if (!p) return;
        const res = core.switchStepHead(p, id, Number(el.dataset.v), Number(el.dataset.m));
        if (res.changed) {
          paint();
          if (res.autoMatched?.length) {
            toast(`已自动匹配下游分支：${res.autoMatched.map(m => `${m.stepId} v${m.v}/${m.m}`).join("、")}`);
          }
          scheduleSave();
        }
        break;
      }
      case "toggle-ref-menu":
        refMenuOpen = !refMenuOpen;
        paint();
        break;
      case "toggle-dep": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const dep = el.dataset.dep;
        const curDeps = core.activeSpecOf(s).deps || [];
        const nextDeps = curDeps.includes(dep) ? curDeps.filter(x => x !== dep) : [...curDeps, dep];
        const res = core.applyStepEdit(p, id, { deps: nextDeps });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "rm-dep": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const dep = el.dataset.dep;
        const curDeps = core.activeSpecOf(s).deps || [];
        const res = core.applyStepEdit(p, id, { deps: curDeps.filter(x => x !== dep) });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "rm-static": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const aid = el.dataset.asset;
        const curRefs = core.activeSpecOf(s).static_refs || [];
        const res = core.applyStepEdit(p, id, { static_refs: curRefs.filter(x => x !== aid) });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "pick-static": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        refMenuOpen = false;
        const sp = core.activeSpecOf(s);
        pickerSheet({
          refs: [...(sp.static_refs || [])],
          title: `步骤 ${s.id} · 选择静态参考图`,
          onPick: (refs) => {
            const res = core.applyStepEdit(p, id, { static_refs: refs });
            if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
            paint();
            scheduleSave(true);
          },
        });
        break;
      }
      case "set-kind": {
        if (!p) return;
        const res = core.applyStepEdit(p, id, { kind: el.dataset.v });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "set-param":
      case "set-param-sheet": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const sp = core.activeSpecOf(s);
        const k = el.dataset.k;
        let v = el.dataset.v;
        if (k === "factor") v = Number(v);
        if ((k === "ratio" || k === "size") && v === "自动") v = "auto";
        const res = core.applyStepEdit(p, id, { params: { ...(sp.params || {}), [k]: v } });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        if (act === "set-param-sheet") {
          $$(`[data-pipe="set-param-sheet"][data-k="${k}"]`).forEach(b => b.classList.toggle("on", b === el));
        }
        paint();
        scheduleSave();
        break;
      }
      case "toggle-param": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const sp = core.activeSpecOf(s);
        const k = el.dataset.k;
        const res = core.applyStepEdit(p, id, { params: { ...(sp.params || {}), [k]: !sp.params?.[k] } });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "step-count": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        const sp = core.activeSpecOf(s);
        const next = Math.max(1, Math.min(20, (Number(sp.params?.count) || 1) + Number(el.dataset.d)));
        const res = core.applyStepEdit(p, id, { params: { ...(sp.params || {}), count: next } });
        if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
        paint();
        scheduleSave();
        break;
      }
      case "step-params":
        openStepParamsSheet(id);
        break;
      case "load-tpl": {
        if (!p) return;
        const s = p.steps.find(x => x.id === id);
        if (!s) return;
        await StudioService.ensureTemplates();
        const tpls = S.templates || [];
        const L = openSheet({
          stack: true,
          title: `为步骤 ${s.id} 加载模板`,
          html: tpls.length
            ? `<div class="pipe-sheet-stack">${tpls.map(t => `<button type="button" class="tpl pipe-sheet-tpl" data-pipe-tpl="${esc(t.id)}"><span class="tpl-body"><b>${esc(t.name)}</b><span class="ex">${esc(t.text)}</span></span></button>`).join("")}</div>`
            : '<p class="empty pipe-sheet-empty">还没有保存的模板</p>',
        });
        L.addEventListener("click", async (ev) => {
          const btn = ev.target.closest("[data-pipe-tpl]");
          if (!btn) return;
          const t = S.templates.find(x => x.id === btn.dataset.pipeTpl);
          if (!t) return;
          const sp = core.activeSpecOf(s);
          const mergedPrompt = sp.prompt.trim() ? `${sp.prompt.trim()}\n${t.text}` : t.text;
          const mergedRefs = [...new Set([...(sp.static_refs || []), ...(t.referenceIds || [])])].slice(0, 8);
          core.applyStepEdit(p, id, { prompt: mergedPrompt, static_refs: mergedRefs });
          await back();
          paint();
          scheduleSave(true);
          toast(`已加载模板「${t.name}」`);
        });
        break;
      }
      case "add-step": {
        if (!p) return;
        const nid = core.appendStep(p, el.dataset.mode || "tail", selectedId);
        selectedId = nid;
        inspTab = "edit";
        refMenuOpen = false;
        paint();
        scheduleSave(true);
        break;
      }
      case "insert-up": {
        if (!p) return;
        const nid = core.insertUpstreamStep(p, id);
        if (nid) { selectedId = nid; inspTab = "edit"; refMenuOpen = false; paint(); scheduleSave(true); toast(`已前插前置步骤 ${nid}`); }
        break;
      }
      case "derive-down": {
        if (!p) return;
        const nid = core.deriveDownstreamStep(p, id);
        if (nid) { selectedId = nid; inspTab = "edit"; refMenuOpen = false; paint(); scheduleSave(true); toast(`已派生下游步骤 ${nid}`); }
        break;
      }
      case "del-step": {
        if (!p) return;
        if (core.removeStep(p, id)) {
          selectedId = p.steps[0]?.id || null;
          if (mobileSheet?.isConnected) await back();
          paint();
          scheduleSave(true);
          toast(`已删除步骤 ${id}`);
        }
        break;
      }
      case "run-step": {
        if (!p) return;
        await scheduleSave(true);
        const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}/steps/${encodeURIComponent(id)}/run`, { method: "POST", body: {} });
        upsertInList(res.pipeline);
        paint();
        StudioService.refreshTasks?.().catch(() => {});
        toast(`步骤 ${id} 已提交到任务队列`);
        break;
      }
      case "run-stale": {
        if (!p) return;
        await scheduleSave(true);
        const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}/run-stale`, { method: "POST", body: {} });
        upsertInList(res.pipeline);
        paint();
        StudioService.refreshTasks?.().catch(() => {});
        if (res.dispatched?.length) {
          toast(`已提交 ${res.dispatched.map(x => x.step_id).join("、")} 到任务队列`);
        } else if (res.skipped?.length) {
          toast(res.skipped[0].reason || "当前没有可直接运行的步骤");
        }
        break;
      }
      case "projects":
        openProjectsSheet();
        break;
      case "choose-proj":
        activeId = id;
        selectedId = current()?.steps?.[0]?.id || null;
        refMenuOpen = false;
        await back();
        paint();
        break;
      case "new-proj": {
        const created = await StudioService.api("/api/pipelines", { method: "POST", body: { name: `编排 ${list.length + 1}` } });
        upsertInList(created);
        activeId = created.id;
        selectedId = created.steps?.[0]?.id || "A";
        if (topSheet()) await back();
        paint();
        toast(`已新建「${created.name}」`);
        break;
      }
      case "rename-proj": {
        const target = list.find(x => x.id === id);
        if (!target) return;
        const L = openSheet({
          stack: true,
          title: "重命名编排",
          html: `<form id="pipe-rn-form" class="pipe-sheet-stack"><input class="input" name="name" value="${esc(target.name)}" maxlength="80" required><button type="submit" class="primary pipe-sheet-btn-full">保存</button></form>`,
        });
        $("#pipe-rn-form", L).onsubmit = async (ev) => {
          ev.preventDefault();
          const name = new FormData(ev.currentTarget).get("name").toString().trim();
          if (!name) return;
          const saved = await StudioService.api(`/api/pipelines/${encodeURIComponent(id)}`, { method: "PUT", body: { name } });
          upsertInList(saved);
          await back();
          if (topSheet()) await back();
          paint();
          toast("已更新名称");
        };
        break;
      }
      case "del-proj": {
        await StudioService.api(`/api/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" });
        list = list.filter(x => x.id !== id);
        if (!list.length) await load(true);
        else if (activeId === id) activeId = list[0].id;
        selectedId = current()?.steps?.[0]?.id || null;
        if (topSheet()) await back();
        paint();
        toast("已删除编排");
        break;
      }
      case "snap-list":
        openSnapshotsSheet();
        break;
      case "snap-add": {
        if (!p) return;
        await scheduleSave(true);
        const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}/snapshots`, { method: "POST", body: {} });
        upsertInList(res.pipeline);
        if (topSheet()) await back();
        paint();
        toast(`已保存 ${res.snapshot.name}`);
        break;
      }
      case "restore-snap": {
        if (!p) return;
        const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}/snapshots/${encodeURIComponent(id)}/restore`, { method: "POST", body: {} });
        upsertInList(res);
        if (topSheet()) await back();
        paint();
        toast("已恢复整链快照");
        break;
      }
      case "fork": {
        if (!p) return;
        await scheduleSave(true);
        const forked = await StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}/fork`, { method: "POST", body: {} });
        upsertInList(forked);
        activeId = forked.id;
        selectedId = forked.steps?.[0]?.id || null;
        if (topSheet()) await back();
        paint();
        toast(`已 Fork 为「${forked.name}」`);
        break;
      }
      case "preview-asset": {
        const aid = el.dataset.asset;
        if (aid && typeof openViewer === "function") openViewer(aid, "single", { trigger: el });
        break;
      }
    }
  }

  function bindGlobalEvents() {
    if (bindGlobalEvents.done) return;
    bindGlobalEvents.done = true;

    app.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pipe]");
      if (!btn) return;
      if (btn.classList.contains("pipe-card") && e.target.closest("button[data-pipe]")) return;
      e.stopPropagation();
      handleAction(btn).catch(StudioService.report);
    });

    app.addEventListener("input", (e) => {
      const ta = e.target.closest("[data-pipe-prompt]");
      if (!ta) return;
      const p = current();
      if (!p) return;
      const sid = ta.dataset.pipePrompt;
      const res = C().applyStepEdit(p, sid, { prompt: ta.value });
      const cardPrompt = $(`.pipe-card[data-id="${sid}"] .pipe-prompt`);
      if (cardPrompt) {
        const txt = ta.value.trim();
        cardPrompt.textContent = txt || "点击编写本步提示词…";
        cardPrompt.classList.toggle("empty", !txt);
      }
      const verPill = $(`.pipe-card[data-id="${sid}"] .open-v`);
      const s = p.steps.find(x => x.id === sid);
      if (verPill && s) verPill.innerHTML = verHTML(s.active_spec, s.active_art || 0);
      if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
      scheduleSave();
    });

    addEventListener("resize", () => {
      if (S.tab === "pipeline") {
        const p = current();
        if (!p) return;
        const { laneOf, laneCount } = C().assignLanes(p.steps);
        drawFloatingTrack(p, laneOf, laneCount, C().lineageOf(p.steps, selectedId));
      }
    });
  }

  function mount() {
    bindGlobalEvents();
    if (!loaded) {
      load().catch(StudioService.report);
    }
    paint();
    const dag = $("#pipe-dag");
    if (dag && typeof ResizeObserver === "function") {
      resizeObs?.disconnect();
      resizeObs = new ResizeObserver(() => {
        const p = current();
        if (S.tab === "pipeline" && p) {
          const { laneOf, laneCount } = C().assignLanes(p.steps);
          drawFloatingTrack(p, laneOf, laneCount, C().lineageOf(p.steps, selectedId));
        }
      });
      resizeObs.observe(dag);
    }
  }

  return {
    layout,
    mount,
    paint,
    load,
    sync: syncActive,
    hasStale,
    importFromComposer,
    get active() { return current(); },
  };
})();
globalThis.StudioPipeline = StudioPipeline;
