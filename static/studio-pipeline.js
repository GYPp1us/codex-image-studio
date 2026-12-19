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
  let refPopoverEl = null;
  let refPopoverAnchor = null;
  let loaded = false;
  let loadingPromise = null;
  let saves = null;
  let mobileSheet = null;
  let focusEditor = null;
  let resizeObs = null;
  let cardPress = null;
  let suppressCardClickUntil = 0;
  let artThumbPress = null;
  let suppressArtClickUntil = 0;
  let refDrag = null;
  let suppressRefClickUntil = 0;
  const expandedSpecs = new Set();
  const expandedSpecArts = new Set();
  let verMatchOnly = false;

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
    const tickets=new Map(list.map(p=>[p.id,editQueue().revision(p.id)]));
    loadingPromise = (async () => {
      const data = await StudioService.api("/api/pipelines", { background: true });
      const remote=Array.isArray(data?.items)?data.items:[];
      const local=new Map(list.filter(p=>!editQueue().readable(p.id,tickets.get(p.id)||0)).map(p=>[p.id,p]));
      list=remote.map(p=>local.get(p.id)||p);
      for(const [id,p] of local)if(!list.some(other=>other.id===id))list.push(p);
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
    const id=p?.id,ticket=id&&editQueue().revision(id);
    if(!id||!editQueue().readable(id,ticket))return;
    const hasPending = p && (p.steps || []).some(s => (s.pending_jobs || []).length > 0);
    if (!hasPending && S.tab !== "pipeline") return;
    try {
      const fresh = await StudioService.api(`/api/pipelines/${encodeURIComponent(id)}`, { background: true });
      if(current()?.id!==id||!editQueue().readable(id,ticket))return;
      const activeEl = document.activeElement;
      const typingInPipe = activeEl && activeEl.classList?.contains("pipe-ta");
      if (!typingInPipe) {
        upsertInList(fresh);
        if (S.tab === "pipeline") paint();
      }
    } catch {}
  }

  function editQueue(){
    if(saves)return saves;
    saves=C().createEditQueue({
      write:p=>StudioService.api(`/api/pipelines/${encodeURIComponent(p.id)}`,{method:"PUT",
        body:{steps:p.steps,next_step_seq:p.next_step_seq}}),
      accept:saved=>{
        if(document.activeElement?.classList?.contains("pipe-ta"))return;
        upsertInList(saved);if(S.tab==="pipeline")paint();
      },report:err=>StudioService.report(err),
    });
    return saves;
  }
  function scheduleSave(immediate=false){return editQueue().edit(current(),immediate);}

  function layout() {
    const p = current();
    const snapCount = p?.snapshots?.length || 0;
    const title = p ? esc(p.name) : "编排";
    return `<header class="top pipe-top">
      <button class="avatar" data-user-avatar data-act="me" aria-label="账户">${StudioService.avatar()}</button>
      <button type="button" class="pipe-proj-btn" data-pipe="projects" aria-label="切换或管理编排"><span>${title}</span>${icon("chevd", 14)}</button>
      <div class="pipe-top-actions">
        <button type="button" class="pipe-chip-btn" data-pipe="snap-list">${icon("snapshot", 13)}<span>${snapCount ? `快照 v${snapCount}` : "快照"}</span></button>
        <button type="button" class="pipe-chip-btn desktop-only" data-pipe="snap-add" data-pending-key="pipe:snap-add">${icon("plus", 12)}快照</button>
        <button type="button" class="pipe-chip-btn desktop-only" data-pipe="fork" data-pending-key="pipe:fork">${icon("fork", 13)}Fork</button>
      </div>
    </header>
    <div class="banner-slot"></div>
    <div class="pipe-shell" id="pipe-shell">
      <div class="pipe-mini-ribbon" id="pipe-mini-ribbon"></div>
      <div class="pipe-left-col" id="pipe-left-col">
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
        <footer class="pipe-ctl-bar" id="pipe-ctl-bar"></footer>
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
      </aside>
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
    const specArts = [...(sp.artifacts || [])].reverse(); // newest first
    const MAX_CARD_THUMBS = 12;
    let shownArts = specArts.slice(0, MAX_CARD_THUMBS);
    if (art && !shownArts.some(a => a.m === art.m)) {
      shownArts = [art, ...shownArts.slice(0, MAX_CARD_THUMBS - 1)];
    }
    const extraArtCount = Math.max(0, specArts.length - shownArts.length);
    const thumbUrl = art?.asset_id ? thumbOf(p, art.asset_id) : "";
    const thumbEl = thumbUrl
      ? `<button type="button" class="pipe-thumb picked" data-pipe="preview-asset" data-pipe-art="1" data-id="${esc(s.id)}" data-v="${sp.v}" data-m="${art.m}" data-asset="${esc(art.asset_id)}" aria-label="预览产物 v${sp.v}/${art.m}">${`<img src="${esc(thumbUrl)}" alt="" draggable="false" loading="lazy" decoding="async">`}</button>`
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
      stateEl = `<button type="button" class="pipe-state stale" data-pipe="run-step" data-id="${esc(s.id)}" data-pending-key="pipe:run-step:${esc(s.id)}">${icon("stale", 12)}重跑</button>`;
    } else if (art?.asset_id) {
      metaEl = `<div class="pipe-out-meta"><b>${esc(art.dims || "已生成")}</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<div class="pipe-foot-acts"><span class="pipe-state ok">${icon("fresh", 13)}最新</span><button type="button" class="pipe-state reroll" data-pipe="run-step" data-id="${esc(s.id)}" data-pending-key="pipe:run-step:${esc(s.id)}" aria-label="重抽本步">${icon("refresh", 11.5)}重抽</button></div>`;
    } else if (s.last_error) {
      metaEl = `<div class="pipe-out-meta err"><b>${esc(s.last_error)}</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<button type="button" class="pipe-state stale" data-pipe="run-step" data-id="${esc(s.id)}" data-pending-key="pipe:run-step:${esc(s.id)}">${icon("play", 11)}重试</button>`;
    } else {
      metaEl = `<div class="pipe-out-meta"><b>待运行</b><span>${esc(metaSub)}</span></div>`;
      stateEl = `<button type="button" class="pipe-state idle" data-pipe="run-step" data-id="${esc(s.id)}" data-pending-key="pipe:run-step:${esc(s.id)}">${icon("play", 11)}运行</button>`;
    }

    const footHTML = specArts.length > 1
      ? `<div class="pipe-foot multi">
          <div class="pipe-foot-strip" role="list" aria-label="当前配方抽卡结果：短按放大，长按选取">
            ${shownArts.map(a => {
              const isPicked = a.m === s.active_art;
              const u = a.asset_id ? thumbOf(p, a.asset_id) : "";
              return `<button type="button" class="pipe-thumb${isPicked ? " picked" : ""}" data-pipe="preview-asset" data-pipe-art="1" data-id="${esc(s.id)}" data-v="${sp.v}" data-m="${a.m}" data-asset="${esc(a.asset_id || "")}" title="短按放大 · 长按选取 v${sp.v}/${a.m}" aria-label="抽卡 v${sp.v}/${a.m}${isPicked ? "（当前选中）" : ""}，短按放大，长按选取">
                ${u ? `<img src="${esc(u)}" alt="" draggable="false" loading="lazy" decoding="async">` : icon("sparkle", 14)}
                <span class="thumb-m">/${a.m}</span>
              </button>`;
            }).join("")}
            ${extraArtCount ? `<button type="button" class="pipe-thumb-more" data-pipe="open-versions" data-id="${esc(s.id)}" aria-label="查看其余 ${extraArtCount} 张抽卡">+${extraArtCount}</button>` : ""}
          </div>
          <div class="pipe-foot-bar">${metaEl}${stateEl}</div>
        </div>`
      : `<div class="pipe-foot">${thumbEl}${metaEl}${stateEl}</div>`;

    const linCls = isUpStale ? " lineage-stale" : (isUpFresh ? " lineage-up" : "");
    const promptTxt = (sp.prompt || "").trim();
    return `<article class="pipe-card${isSel ? " selected" : ""}${isStale ? " stale" : ""}${linCls}" data-pipe="select" data-id="${esc(s.id)}">
      <div class="pipe-card-in">
        <div class="pipe-card-head">
          <span class="pipe-step-id" ${badgeAttr}>${laneIcon(lane, 9.5)}${esc(s.id)}${kindSuffix}</span>
          <p class="pipe-prompt${promptTxt ? "" : " is-empty"}">${esc(promptTxt || "点击编写本步提示词…")}</p>
          ${verControl}
        </div>
        ${depsHTML}
        ${footHTML}
      </div>
    </article>`;
  }

  function refStripInnerHTML(p, s, laneOf) {
    const core = C();
    const sp = core.activeSpecOf(s);
    const staleDeps = core.staleDepsOf(p.steps, s);
    const ordered = core.normalizeRefOrder(sp.deps || [], sp.static_refs || [], sp.ref_order);
    // The image preview and the destructive corner are siblings. A single
    // button wrapping both would hide the Remove action from assistive tech.
    const preview=(asset,token,label)=>asset?`<button type="button" class="pipe-ref-preview" data-pipe-preview="${esc(token)}" data-axia-ignore aria-label="${esc(label)}，Alt 加左右键排序"></button>`:"";
    const itemsHTML = ordered.map((tok, idx) => {
      if (tok.startsWith("dep:")) {
        const did = tok.slice(4);
        const srcStep = p.steps.find(x => x.id === did);
        if (!srcStep) return "";
        const l = laneOf.get(did) ?? 0;
        const srcArt = core.activeArtOf(srcStep);
        const u = srcArt?.asset_id ? thumbOf(p, srcArt.asset_id) : "";
        const changed = staleDeps.includes(did);
        return `<div class="pipe-ref-item dyn${changed ? " dyn-stale" : ""}" data-pipe-ref="${esc(tok)}" data-step-id="${esc(s.id)}" ${srcArt?.asset_id ? `data-asset-id="${esc(srcArt.asset_id)}"` : ""} role="group" tabindex="${srcArt?.asset_id ? "-1" : "0"}" aria-label="前置参考 ${esc(srcStep.id)} 第 ${idx + 1} 位，长按或 Alt 加左右键排序">
          ${u ? `<img src="${esc(u)}" alt="" draggable="false" loading="lazy" decoding="async">` : laneIcon(l, 20)}
          <span class="pipe-ref-idx">${idx + 1}</span>
          <span class="tag">${laneIcon(l, 8)}${esc(srcStep.id)} ${verHTML(srcStep.active_spec, srcStep.active_art || 0)}</span>
          ${preview(srcArt?.asset_id,tok,`预览前置参考 ${srcStep.id}，第 ${idx+1} 位`)}
          <button type="button" class="rm" data-pipe="rm-dep" data-id="${esc(s.id)}" data-dep="${esc(did)}" aria-label="移除前置 ${esc(did)}">${icon("x", 10)}</button>
        </div>`;
      }
      if (tok.startsWith("static:")) {
        const aid = tok.slice(7);
        const u = thumbOf(p, aid);
        return `<div class="pipe-ref-item" data-pipe-ref="${esc(tok)}" data-step-id="${esc(s.id)}" data-asset-id="${esc(aid)}" role="group" tabindex="-1" aria-label="参考图第 ${idx + 1} 位，长按或 Alt 加左右键排序">
          ${u ? `<img src="${esc(u)}" alt="" draggable="false" loading="lazy" decoding="async">` : icon("assets", 20)}
          <span class="pipe-ref-idx">${idx + 1}</span>
          ${preview(aid,tok,`预览参考图，第 ${idx+1} 位`)}
          <button type="button" class="rm" data-pipe="rm-static" data-id="${esc(s.id)}" data-asset="${esc(aid)}" aria-label="移除参考图">${icon("x", 10)}</button>
        </div>`;
      }
      return "";
    }).join("");
    return `${itemsHTML}<button type="button" class="pipe-ref-add" data-pipe="toggle-ref-menu" data-id="${esc(s.id)}" aria-haspopup="dialog" aria-expanded="false">${icon("plus", 18)}<span>添加</span></button>`;
  }

  let popFrame=0,descopePopover=null;
  function visibleRefAnchor(id){
    const fits=b=>{
      if(!b?.isConnected||b.closest('[inert],[hidden]'))return false;
      const a=b.getBoundingClientRect();
      return a.width>0&&a.height>0&&a.right>0&&a.bottom>0&&a.left<window.innerWidth&&a.top<window.innerHeight;
    };
    if(refPopoverAnchor?.dataset.id===id&&fits(refPopoverAnchor))return refPopoverAnchor;
    const selector='[data-pipe="toggle-ref-menu"]';
    for(const host of [focusEditor,mobileSheet,app])if(host){
      const button=[...host.querySelectorAll(selector)].find(b=>b.dataset.id===id&&fits(b));if(button)return button;
    }
    return null;
  }
  function activeRefAnchor(id){
    let anchor=visibleRefAnchor(id);
    if(anchor||!refMenuOpen||mobileSheet?.isConnected||S.tab!=="pipeline")return anchor;
    // The desktop inspector disappears at the compact breakpoint. Carry the
    // selected step and the open control into the real compact editor instead
    // of stranding focus on BODY. Normal scrolling never opens another sheet.
    const inspector=refPopoverAnchor?.closest?.(".pipe-inspector");
    if(!inspector?.isConnected||inspector.getClientRects().length||typeof StudioLandscape==="undefined"||StudioLandscape.wide())return null;
    const focus=refPopoverEl?.contains(document.activeElement)?document.activeElement:null;
    openMobileStepSheet("edit",true);
    if(!mobileSheet?.isConnected)return null;
    globalThis.StudioGlass?.settleEntry?.(mobileSheet);
    anchor=visibleRefAnchor(id);
    if(anchor&&focus?.isConnected)focus.focus({preventScroll:true});
    return anchor;
  }
  function ownRefAnchor(anchor){
    refPopoverAnchor=anchor;
    for(const b of $$('[data-pipe="toggle-ref-menu"]')){
      const on=b===anchor;
      b.classList.toggle("open",on);b.setAttribute("aria-expanded",String(on));
      if(on)b.setAttribute("aria-controls",refPopoverEl.id);else b.removeAttribute("aria-controls");
    }
  }
  function closeRefPopover(repaintBtn=true,restoreFocus=false) {
    const anchor=restoreFocus&&visibleRefAnchor(selectedId);
    refMenuOpen=false;refPopoverAnchor=null;
    if(popFrame){cancelAnimationFrame(popFrame);popFrame=0;}
    descopePopover?.();descopePopover=null;
    if(refPopoverEl){refPopoverEl.remove();refPopoverEl=null;}
    if(repaintBtn)for(const b of $$('[data-pipe="toggle-ref-menu"]')){
      b.classList.remove("open");b.setAttribute("aria-expanded","false");b.removeAttribute("aria-controls");
    }
    if(anchor)anchor.focus({preventScroll:true});
  }
  function positionRefPopover(pop,anchor) {
    if(!pop||!anchor?.isConnected)return;
    const ar=anchor.getBoundingClientRect(),vis=window.visualViewport;
    const x=vis?.offsetLeft||0,y=vis?.offsetTop||0,vw=vis?.width||window.innerWidth,vh=vis?.height||window.innerHeight;
    const pad=12,w=Math.min(312,Math.max(1,vw-2*pad));
    pop.style.width=w+"px";
    // Dynamic viewports shrink with a virtual keyboard or pinch zoom, even
    // on older engines without dvh. Keep the close control reachable.
    const available=Math.max(1,Math.floor(vh-2*pad));pop.style.maxHeight=Math.min(300,available)+"px";
    pop.style.overflowY=available<172?"auto":"";
    const h=pop.offsetHeight||220;
    const left=clamp(ar.left,x+pad,Math.max(x+pad,x+vw-pad-w));
    const below=ar.bottom+8,above=ar.top-8-h;
    const top=below+h<=y+vh-pad?below:above>=y+pad?above:clamp(below,y+pad,Math.max(y+pad,y+vh-pad-h));
    pop.style.left=Math.round(left)+"px";pop.style.top=Math.round(top)+"px";
  }
  function watchRefPopover(pop){
    const update=event=>{
      if(popFrame||!refMenuOpen||event?.target?.nodeType&&pop.contains(event.target))return;
      popFrame=requestAnimationFrame(()=>{
        popFrame=0;const anchor=activeRefAnchor(selectedId);
        if(anchor){if(refPopoverAnchor!==anchor)ownRefAnchor(anchor);positionRefPopover(pop,anchor);}else closeRefPopover();
      });
    };
    const key=e=>{
      if(e.isComposing||e.defaultPrevented)return;
      if(e.key==="Escape"){e.preventDefault();e.stopPropagation();closeRefPopover(true,true);return;}
      if(e.key!=="Tab"||e.ctrlKey||e.altKey||e.metaKey)return;
      const items=[...pop.querySelectorAll('button:not([disabled])')],i=items.indexOf(document.activeElement);
      if(items.length&&((e.shiftKey&&i<=0)||(!e.shiftKey&&i===items.length-1))){
        e.preventDefault();(e.shiftKey?items.at(-1):items[0]).focus({preventScroll:true});
      }
    };
    pop.addEventListener('keydown',key);document.addEventListener('scroll',update,true);
    const visual=window.visualViewport;visual?.addEventListener?.('resize',update);visual?.addEventListener?.('scroll',update);
    descopePopover=()=>{pop.removeEventListener('keydown',key);document.removeEventListener('scroll',update,true);
      visual?.removeEventListener?.('resize',update);visual?.removeEventListener?.('scroll',update);};
  }
  function syncRefPopover() {
    if (!refMenuOpen) {
      if(refPopoverEl)closeRefPopover(false);
      return;
    }
    const p = current();
    const s = p?.steps.find(x => x.id === selectedId);
    if (!p || !s) { closeRefPopover(false); return; }
    const core = C();
    const sp = core.activeSpecOf(s);
    const { laneOf } = core.assignLanes(p.steps);
    const blocked = core.descendantsOf(p.steps, s.id);
    const depsSet = new Set(sp.deps || []);
    const candidates = p.steps.filter(x => x.id !== s.id).sort((a, b) => {
      const ra = depsSet.has(a.id) ? 0 : (blocked.has(a.id) ? 2 : 1);
      const rb = depsSet.has(b.id) ? 0 : (blocked.has(b.id) ? 2 : 1);
      return ra - rb || (a.manual_order || 0) - (b.manual_order || 0);
    });
    const inner = `<div class="pipe-sub-head"><span>前置步骤输出（动态引用）</span><button type="button" data-pipe="close-ref-menu" aria-label="收起">${icon("x", 13)}</button></div>
      <div class="pipe-sub-list">${candidates.length ? candidates.map(c => {
        const on = (sp.deps || []).includes(c.id);
        const isDesc = blocked.has(c.id);
        const l = laneOf.get(c.id) ?? 0;
        const csp = core.activeSpecOf(c);
        return `<button type="button" class="pipe-sub-row${on ? " on" : ""}" data-pipe="toggle-dep" data-id="${esc(s.id)}" data-dep="${esc(c.id)}" aria-pressed="${on}" ${isDesc ? 'disabled title="此步骤依赖当前步骤，不能选为前置"' : ""}>
          <span class="pipe-sub-id" data-lane="${l % 4}">${laneIcon(l, 9)}${esc(c.id)}</span>
          <span class="sub-txt">${esc(snippet(csp.prompt, 16))}</span>
          <span class="sub-tag">${isDesc ? "后续步骤" : verHTML(c.active_spec, c.active_art || 0)}</span>
          ${on ? icon("check", 13) : ""}
        </button>`;
      }).join("") : '<span class="pipe-sub-empty">暂无其他前置步骤</span>'}</div>
      <button type="button" class="pipe-sub-static" data-pipe="pick-static" data-id="${esc(s.id)}">${icon("imgplus", 14)}从资产 / 参考图库选择或上传</button>`;

    const fresh=!refPopoverEl||!refPopoverEl.isConnected;
    if(fresh){
      refPopoverEl=document.createElement("div");
      refPopoverEl.className="pipe-ref-submenu pipe-ref-popover";refPopoverEl.id="pipe-ref-submenu";
      refPopoverEl.setAttribute("role","dialog");refPopoverEl.setAttribute("aria-label","添加参考图或前置步骤");
      app.append(refPopoverEl);watchRefPopover(refPopoverEl);
    }
    const oldFocus=refPopoverEl.contains(document.activeElement)?document.activeElement:null;
    if(refPopoverEl.studioHTML!==inner){
      refPopoverEl.innerHTML=inner;refPopoverEl.studioHTML=inner;hydrateIcons(refPopoverEl);
    }
    const anchor=activeRefAnchor(s.id);
    if(!anchor){closeRefPopover();return;}
    ownRefAnchor(anchor);
    positionRefPopover(refPopoverEl,anchor);
    if(fresh){
      refPopoverEl.querySelector('[data-pipe="close-ref-menu"]')?.focus({preventScroll:true});
    }else if(oldFocus&&!oldFocus.isConnected){
      const same=[...refPopoverEl.querySelectorAll('button:not([disabled])')].find(el=>el.dataset.pipe===oldFocus.dataset.pipe&&el.dataset.dep===oldFocus.dataset.dep);
      (same||refPopoverEl.querySelector('button'))?.focus({preventScroll:true});
    }
  }

  function inspectorBodyHTML(p, s, laneOf) {
    const core = C();
    const sp = core.activeSpecOf(s);
    const staleDeps = core.staleDepsOf(p.steps, s);
    const isPending = (s.pending_jobs || []).length > 0;

    if (inspTab === "versions") {
      const allSpecs = [...(s.specs || [])].reverse();
      const totalArts = allSpecs.reduce((n, spec) => n + (spec.artifacts || []).length, 0);
      const byId = new Map(p.steps.map(x => [x.id, x]));
      const curUpHeads = {};
      for (const d of (sp.deps || [])) {
        const up = byId.get(d);
        const hk = up ? core.headKey(up) : "";
        if (hk) curUpHeads[d] = hk;
      }
      const hasUpFilter = Object.keys(curUpHeads).length > 0 && totalArts > 4;
      const matchesCurrentUp = (a) => {
        const bo = a.based_on || {};
        return Object.entries(curUpHeads).every(([k, v]) => bo[k] === v);
      };
      const matchedCount = hasUpFilter
        ? allSpecs.reduce((n, spec) => n + (spec.artifacts || []).filter(matchesCurrentUp).length, 0)
        : totalArts;

      const filterBar = hasUpFilter ? `<div class="pipe-ver-toolbar">
        <button type="button" class="pipe-ver-filter${!verMatchOnly ? " on" : ""}" data-pipe="ver-filter" data-v="all">全部 (${totalArts})</button>
        <button type="button" class="pipe-ver-filter${verMatchOnly ? " on" : ""}" data-pipe="ver-filter" data-v="match">匹配当前上游 (${matchedCount})</button>
      </div>` : "";

      const groupsHTML = allSpecs.map(spec => {
        const isSpecActive = spec.v === s.active_spec;
        const specKey = `${s.id}:${spec.v}`;
        const isExpanded = isSpecActive || expandedSpecs.has(specKey);
        const depTags = (spec.deps || []).length
          ? spec.deps.map(d => `<span class="pipe-vg-tag" data-lane="${(laneOf.get(d) ?? 0) % 4}">${laneIcon(laneOf.get(d) ?? 0, 8.5)}${esc(d)}</span>`).join("")
          : '<span class="pipe-vg-tag">起始</span>';
        const rawArts = [...(spec.artifacts || [])].reverse(); // Newest draws first!
        const arts = (hasUpFilter && verMatchOnly) ? rawArts.filter(matchesCurrentUp) : rawArts;
        const PREVIEW_LIMIT = 12;
        const showAllArts = expandedSpecArts.has(specKey) || arts.length <= PREVIEW_LIMIT;
        let visibleArts = showAllArts ? arts : arts.slice(0, PREVIEW_LIMIT);
        if (!showAllArts && isSpecActive && s.active_art) {
          const activeItem = arts.find(a => a.m === s.active_art);
          if (activeItem && !visibleArts.some(a => a.m === s.active_art)) {
            visibleArts = [activeItem, ...visibleArts.slice(0, PREVIEW_LIMIT - 1)];
          }
        }
        const hiddenCount = arts.length - visibleArts.length;
        const artGrid = arts.length
          ? `<div class="pipe-art-grid">${visibleArts.map(a => {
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
                <span class="art-img">${u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async">` : icon("sparkle", 18)}</span>
                <b>${verHTML(spec.v, a.m)}${on ? icon("fresh", 12) : ""}</b>
                <small>${prov}</small>
              </button>`;
            }).join("")}</div>${arts.length > PREVIEW_LIMIT ? `<button type="button" class="pipe-ver-more" data-pipe="toggle-spec-arts" data-key="${esc(specKey)}">${showAllArts ? "收起历史抽卡" : `展开其余 ${hiddenCount} 张（共 ${arts.length} 张）`}${icon(showAllArts ? "chevu" : "chevd", 12)}</button>` : ""}`
          : `<div class="pipe-art-empty">${(hasUpFilter && verMatchOnly && rawArts.length) ? "此配方下暂无匹配当前上游的抽卡" : "此配方尚未运行"}</div>`;

        return `<div class="pipe-ver-group${isSpecActive ? " active-spec" : ""}${isExpanded ? " open" : " collapsed"}">
          <button type="button" class="pipe-vg-head-btn" data-pipe="toggle-spec-group" data-key="${esc(specKey)}" aria-expanded="${isExpanded}">
            <b>v${spec.v} ${depTags}</b>
            <span class="pipe-vg-right"><span class="pipe-vg-count">${arts.length} 张</span>${isSpecActive ? "" : icon(isExpanded ? "chevu" : "chevd", 12)}</span>
          </button>
          <p class="pipe-vg-prompt">${esc(spec.prompt || "未填提示词")}</p>
          ${isExpanded ? artGrid : ""}
        </div>`;
      }).join("");
      return `${filterBar}${groupsHTML}`;
    }

    const curSize = sp.params?.size && sp.params.size !== "auto" ? sp.params.size : "自动";
    const promptLen = (sp.prompt || "").length;
    const staleBanner = staleDeps.length ? `<div class="pipe-stale-banner">
      <b>${staleDeps.map(d => `<span class="pipe-inline-tag">${laneIcon(laneOf.get(d) ?? 0, 9.5)}${esc(d)}</span>`).join("、")} 已更新</b>
      <button type="button" class="pipe-run-btn amber sm" data-pipe="run-step" data-id="${esc(s.id)}" data-pending-key="pipe:run-step:${esc(s.id)}" ${isPending ? "disabled" : ""}>${icon("play", 11)}生成 ${verHTML(s.active_spec, (sp.artifacts || []).length + 1)}</button>
    </div>` : "";

    return `<div class="pipe-editor-body">
      ${staleBanner}
      <div class="pipe-composer">
        <div class="pipe-composer-top">
          <span class="lbl">提示词</span>
          <button type="button" class="icon-btn pipe-prompt-expand" data-pipe="prompt-full" data-id="${esc(s.id)}" aria-label="全屏编辑提示词">${icon("expand", 16)}</button>
          <span class="pipe-prompt-len" data-pipe-len="${esc(s.id)}"${promptLen ? "" : " hidden"}>${promptLen ? `${promptLen} 字` : ""}</span>
          <div class="pipe-kind-seg" role="group" aria-label="步骤类型">
            ${["image", "quick", "upscale"].map(k => `<button type="button" class="${s.kind === k ? "on" : ""}" data-pipe="set-kind" data-id="${esc(s.id)}" data-v="${k}">${KIND_LABEL[k]}</button>`).join("")}
          </div>
          <button type="button" class="pipe-tpl-btn" data-pipe="load-tpl" data-id="${esc(s.id)}">${icon("book", 13)}加载模板 ${icon("chevd", 11)}</button>
        </div>
        <textarea class="pipe-ta" data-pipe-prompt="${esc(s.id)}" rows="4" maxlength="24000" placeholder="描述这一步的画面、局部参考或修改要求…">${esc(sp.prompt || "")}</textarea>
        <div class="pipe-ref-strip" data-pipe-ref-strip="${esc(s.id)}">
          ${refStripInnerHTML(p, s, laneOf)}
        </div>
      </div>
      <div class="quick-strip pipe-quick-strip" data-quick-scope="pipeline" data-pipe-qs="${esc(s.id)}" role="group" aria-label="步骤快捷设置"></div>
      <button type="button" class="pipe-param-row" data-pipe="step-params" data-id="${esc(s.id)}">
        <span><b>参数覆写</b><small>${esc(curSize === "自动" ? "自动尺寸" : curSize + " 长边")} · ${esc(sp.params?.image_backend?.image_model || "默认渠道与模型")}</small></span>
        <span class="pipe-chev-muted">${icon("chevr", 14)}</span>
      </button>
    </div>`;
  }

  function drawFloatingTrack(p, laneOf, laneCount, lin) {
    const wrap = $("#pipe-dag"), svg = $("#pipe-svg");
    if (!wrap || !svg || wrap.offsetParent === null) return;
    const isMobile = !(typeof StudioLandscape !== "undefined" && StudioLandscape.wide());
    const baseStep = isMobile ? 11.5 : 13.5, padL = isMobile ? 11.5 : 14.5;
    const maxTrackW = isMobile ? 60 : 78;
    const stepPx = laneCount > 1 ? Math.min(baseStep, (maxTrackW - padL * 2) / (laneCount - 1)) : baseStep;
    const trackW = Math.min(maxTrackW, Math.max(isMobile ? 44 : 54, padL * 2 + Math.max(0, laneCount - 1) * stepPx));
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

  function hydrateStepEditors(root, p, curStep) {
    if (!root || !curStep) return;
    const core = C();
    const sp = core.activeSpecOf(curStep);
    const qsBox = $(`[data-pipe-qs="${curStep.id}"]`, root);
    if (qsBox && typeof StudioQuickSettings !== "undefined" && StudioQuickSettings.renderStepBar) {
      StudioQuickSettings.renderStepBar(qsBox, {
        kind: curStep.kind,
        params: sp.params || {},
        onChange: (nextParams) => {
          const res = core.applyStepEdit(p, curStep.id, { params: nextParams });
          if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
          paint();
          scheduleSave();
        },
      });
    }
    const ta = $(`[data-pipe-prompt="${curStep.id}"]`, root);
    if (ta && !ta.closest(".composer-prompt-editor") && typeof autoSizePrompt === "function") {
      autoSizePrompt(ta);
    }
  }

  function stepControlBarHTML(p, curStep, staleList, unrunList) {
    const core = C();
    const needRunCount = new Set([...staleList.map(x => x.id), ...unrunList.map(x => x.id)]).size;
    let selBtn = "";
    if (curStep) {
      const curPending = (curStep.pending_jobs || []).length > 0;
      const curStale = core.staleDepsOf(p.steps, curStep).length > 0;
      const curArt = core.activeArtOf(curStep);
      if (curPending) {
        selBtn = `<button type="button" class="pipe-ctl-btn cta" disabled><span class="spin"></span>${esc(curStep.id)} 运行中</button>`;
      } else if (curStale) {
        selBtn = `<button type="button" class="pipe-ctl-btn amber" data-pipe="run-step" data-id="${esc(curStep.id)}" data-pending-key="pipe:run-step:${esc(curStep.id)}">${icon("stale", 13)}重跑选中 ${esc(curStep.id)}</button>`;
      } else if (curArt?.asset_id) {
        selBtn = `<button type="button" class="pipe-ctl-btn tone-sec" data-pipe="run-step" data-id="${esc(curStep.id)}" data-pending-key="pipe:run-step:${esc(curStep.id)}">${icon("refresh", 13)}重抽选中 ${esc(curStep.id)}</button>`;
      } else {
        selBtn = `<button type="button" class="pipe-ctl-btn cta" data-pipe="run-step" data-id="${esc(curStep.id)}" data-pending-key="pipe:run-step:${esc(curStep.id)}">${icon("play", 13)}运行选中 ${esc(curStep.id)}</button>`;
      }
    }
    let batchBtn = "";
    if (staleList.length) {
      batchBtn = `<button type="button" class="pipe-ctl-btn amber" data-pipe="run-stale" data-pending-key="pipe:run-stale">${icon("play", 13)}重跑待更新 (${staleList.length})</button>`;
    } else if (needRunCount) {
      batchBtn = `<button type="button" class="pipe-ctl-btn cta" data-pipe="run-stale" data-pending-key="pipe:run-stale">${icon("play", 13)}继续全部 (${needRunCount})</button>`;
    } else {
      batchBtn = `<button type="button" class="pipe-ctl-btn done" data-pipe="run-stale" data-pending-key="pipe:run-stale" disabled>${icon("fresh", 13)}全部最新</button>`;
    }
    const deriveBtn = curStep
      ? `<button type="button" class="pipe-ctl-btn subtle" data-pipe="derive-down" data-id="${esc(curStep.id)}">${icon("branchdown", 13)}派生下游</button>`
      : "";
    return `${selBtn}${batchBtn}${deriveBtn}`;
  }

  // A server event can repopulate an inspector while its user is navigating it.
  // Cache generated content outside the DOM and retain the same business action,
  // not the same stale button object. Never chase focus into a different panel.
  const renderedPanels=new WeakMap();
  const actionSelector="[data-pipe],[data-pipe-ref],[data-pipe-preview]";
  const focusKey=["pipe","id","v","dep","asset","pipeRef","pipePreview","stepId","assetId"];
  function paintPanel(host,markup){
    if(!host||renderedPanels.get(host)===markup)return false;
    const active=document.activeElement;
    const mark=host.contains(active)&&active.matches?.(actionSelector)?active:null;
    const removing=mark?.matches('[data-pipe="rm-dep"],[data-pipe="rm-static"]')?mark.closest(".pipe-ref-item"):null;
    const place=removing?[...removing.parentElement.querySelectorAll(".pipe-ref-item")].indexOf(removing):-1;
    host.innerHTML=markup;renderedPanels.set(host,markup);
    if(mark&&!mark.isConnected&&document.activeElement===document.body){
      const same=[...host.querySelectorAll(actionSelector)].find(el=>el.tagName===mark.tagName&&
        !el.disabled&&!el.closest("[hidden],[inert],[aria-hidden=true]")&&
        focusKey.every(key=>el.dataset[key]===mark.dataset[key]));
      // If the focused control vanished with its reference, go to the next
      // preview, not the next Remove button. Rapid Enter cannot delete twice.
      let target=same;
      if(!target&&place>=0){
        const items=[...host.querySelectorAll(".pipe-ref-item")].filter(el=>el.dataset.stepId===mark.dataset.id);
        const next=items[Math.min(place,items.length-1)];
        target=next?.querySelector("[data-pipe-preview]")||next||[...host.querySelectorAll('[data-pipe="toggle-ref-menu"]')].find(el=>el.dataset.id===mark.dataset.id);
      }
      target?.focus({preventScroll:true});
    }
    return true;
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
        return `<button type="button" class="pipe-mini-node${selectedId === s.id ? " on" : ""}${isStale ? " stale" : ""}" data-lane="${l % 4}" data-pipe="select-only" data-id="${esc(s.id)}">${laneIcon(l, 8.5)}${esc(s.id)} ${verHTML(s.active_spec, s.active_art || 0)}</button>`;
      }).join("");
      if (ribbon.dataset.h !== rHtml) { ribbon.innerHTML = rHtml; ribbon.dataset.h = rHtml; }
    }

    const curStep = p.steps.find(s => s.id === selectedId) || p.steps[0];
    const staleList = p.steps.filter(s => core.staleDepsOf(p.steps, s).length > 0);
    const unrunList = p.steps.filter(s => !core.activeArtOf(s));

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
        paintPanel(inspBody,bodyHTML);
      }
      hydrateStepEditors(inspBody, p, curStep);

      if (mobileSheet?.isConnected) {
        const mBody = $(".pipe-mobile-sheet-body", mobileSheet);
        const mVer = $(".pipe-sheet-ver-tab", mobileSheet);
        if (mVer) mVer.innerHTML = `版本 ${verHTML(curStep.active_spec, curStep.active_art || 0)}`;
        $$('[data-pipe="insp-tab"]', mobileSheet).forEach(b => b.classList.toggle("on", b.dataset.v === inspTab));
        if (mBody && (!mBody.contains(document.activeElement) || !document.activeElement.classList?.contains("pipe-ta"))) {
          const bHtml = inspectorBodyHTML(p, curStep, laneOf);
          paintPanel(mBody,bHtml);
        }
        hydrateStepEditors(mBody, p, curStep);
      }

      if (focusEditor?.isConnected) {
        const fStrip = $("[data-focus-pipe-refs]", focusEditor);
        if (fStrip && !refDrag) {
          const sHtml = refStripInnerHTML(p, curStep, laneOf);
          if(paintPanel(fStrip,sHtml))hydrateIcons(fStrip);
        }
      }
    }

    const ctlHTML = stepControlBarHTML(p, curStep, staleList, unrunList);
    const ctlBar = $("#pipe-ctl-bar");
    if (ctlBar && ctlBar.dataset.h !== ctlHTML) {
      ctlBar.innerHTML = ctlHTML;
      ctlBar.dataset.h = ctlHTML;
    }
    if (typeof StudioFeedback !== "undefined") StudioFeedback.hydrate($("#page"));

    syncRefPopover();
    requestAnimationFrame(() => drawFloatingTrack(p, laneOf, laneCount, lin));
    if (typeof updateChrome === "function") updateChrome();
  }

  function openMobileStepSheet(tab = "edit",carryRef=false) {
    const p = current();
    if (!p) return;
    const s = p.steps.find(x => x.id === selectedId) || p.steps[0];
    if (!s) return;
    inspTab = tab;
    if(!carryRef)closeRefPopover(false);
    const { laneOf } = C().assignLanes(p.steps);
    const l = laneOf.get(s.id) ?? 0;
    const bodyHTML=inspectorBodyHTML(p,s,laneOf);
    const html = `<div class="pipe-sheet-subhead">
        <span class="pipe-step-id" data-lane="${l % 4}" data-tone="sage">${laneIcon(l, 9.5)}${esc(s.id)}</span>
        <div class="pipe-insp-subtabs">
          <button type="button" class="${inspTab === "edit" ? "on" : ""}" data-pipe="insp-tab" data-v="edit">编辑</button>
          <button type="button" class="pipe-sheet-ver-tab${inspTab === "versions" ? " on" : ""}" data-pipe="insp-tab" data-v="versions">版本 ${verHTML(s.active_spec, s.active_art || 0)}</button>
        </div>
      </div>
      <div class="pipe-mobile-sheet-body">${bodyHTML}</div>`;
    mobileSheet = openSheet({ title: `步骤 ${s.id}`, cls: "pipe-step-sheet", html });
    const body=$(".pipe-mobile-sheet-body",mobileSheet);
    if(body)renderedPanels.set(body,bodyHTML);
    hydrateStepEditors(mobileSheet, p, s);
    mobileSheet.cleanup = () => { mobileSheet = null; closeRefPopover(false); };
  }

  function openCardActionMenu(stepId) {
    const p = current();
    const s = p?.steps.find(x => x.id === stepId);
    if (!p || !s) return;
    const core = C();
    const sp = core.activeSpecOf(s);
    const isPending = (s.pending_jobs || []).length > 0;
    const isStale = core.staleDepsOf(p.steps, s).length > 0;
    const hasArt = !!core.activeArtOf(s)?.asset_id;
    const runLabel = isPending ? "正在运行…" : isStale ? `重跑本步 v${s.active_spec}/${(sp.artifacts || []).length + 1}` : hasArt ? `重抽本步 v${s.active_spec}/${(sp.artifacts || []).length + 1}` : `运行本步 v${s.active_spec}/1`;
    const runIcon = isStale ? "stale" : hasArt ? "refresh" : "play";
    const L = openSheet({
      title: `步骤 ${s.id} · ${KIND_LABEL[s.kind] || "生图"}`,
      cls: "pipe-card-menu",
      html: `<div class="pipe-sheet-stack">
        <button type="button" class="menu-row" data-card-act="run-step" data-pending-key="pipe:run-step:${esc(s.id)}" ${isPending ? "disabled" : ""}>${icon(runIcon, 20)}<span>${esc(runLabel)}</span></button>
        <button type="button" class="menu-row" data-card-act="insert-up">${icon("branchup", 20)}<span>前插参考</span><span class="rt">前置步骤</span></button>
        <button type="button" class="menu-row" data-card-act="derive-down">${icon("branchdown", 20)}<span>派生下游</span><span class="rt">后续步骤</span></button>
        <button type="button" class="menu-row" data-card-act="open-versions">${icon("layers", 20)}<span>查看版本栈</span><span class="rt">v${s.active_spec}/${s.active_art || 0}</span></button>
        ${p.steps.length > 1 ? `<div class="menu-sep"></div><button type="button" class="menu-row danger" data-card-act="del-step">${icon("trash", 20)}<span>删除步骤 ${esc(s.id)}</span></button>` : ""}
      </div>`,
    });
    L.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-card-act]");
      if (!btn || btn.disabled) return;
      const act = btn.dataset.cardAct;
      await back();
      handleAction({ dataset: { pipe: act, id: stepId } }).catch(StudioService.report);
    });
  }

  function openPipelinePromptFull(stepId, trigger) {
    const p = current();
    const s = p?.steps.find(x => x.id === stepId);
    if (!p || !s) return;
    closeRefPopover(false);
    const core = C();
    const sp = core.activeSpecOf(s);
    const { laneOf } = core.assignLanes(p.steps);
    const l = laneOf.get(s.id) ?? 0;
    app.classList.add("prompt-focus");
    const screen = openScreen(`<header class="top scr-top">
      <button class="icon-btn" data-act="scr-back" aria-label="返回">${icon("back")}</button>
      <h1>编辑提示词</h1>
      <span class="pipe-step-id" data-lane="${l % 4}" data-tone="sage">${laneIcon(l, 9.5)}${esc(s.id)}</span>
      <span class="pipe-prompt-len" data-pipe-len="${esc(s.id)}"${(sp.prompt || "").length ? "" : " hidden"}>${(sp.prompt || "").length ? `${(sp.prompt || "").length} 字` : ""}</span>
      <span class="grow"></span>
      <button class="pill-btn strong" data-act="scr-back">完成</button>
    </header>
    <div class="prompt-editor-body prompt-focus-panel">
      <div class="prompt-focus-card">
        <textarea aria-label="步骤 ${esc(s.id)} 提示词" data-pipe-prompt="${esc(s.id)}" maxlength="24000" placeholder="描述这一步的画面、局部参考或修改要求…">${esc(sp.prompt || "")}</textarea>
        <div class="pipe-ref-strip" data-pipe-ref-strip="${esc(s.id)}" data-focus-pipe-refs="1">${refStripInnerHTML(p, s, laneOf)}</div>
      </div>
    </div>`, {
      cls: "composer-prompt-editor pipe-prompt-editor",
      motion: "focus",
      onClose: () => {
        focusEditor = null;
        closeRefPopover(false);
        app.classList.remove("prompt-focus");
        trigger?.focus({ preventScroll: true });
        paint();
        scheduleSave();
      },
    });
    focusEditor = screen;
    const editor = $("textarea", screen);
    const inlineTa = $(`#pipe-insp-body [data-pipe-prompt="${s.id}"]`) || $(`.pipe-step-sheet [data-pipe-prompt="${s.id}"]`);
    if (inlineTa) {
      editor.selectionStart = inlineTa.selectionStart;
      editor.selectionEnd = inlineTa.selectionEnd;
    }
    editor.focus({ preventScroll: true });
    return screen;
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
        ${list.length > 1 ? `<button type="button" class="icon-btn" data-pipe="del-proj" data-id="${esc(p.id)}" data-pending-key="pipe:del-proj:${esc(p.id)}" aria-label="删除">${icon("trash", 16)}</button>` : ""}
      </div>`).join("")}
      <div class="btn-row">
        <button type="button" class="secondary pipe-sheet-btn-sec" data-pipe="fork" data-pending-key="pipe:fork">${icon("fork", 15)}Fork 当前</button>
        <button type="button" class="primary pipe-sheet-btn-pri" data-pipe="new-proj" data-pending-key="pipe:new-proj">${icon("plus", 15)}新建编排</button>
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
          <button type="button" class="pill-btn" data-pipe="restore-snap" data-id="${esc(sn.id)}" data-pending-key="pipe:restore-snap:${esc(sn.id)}">恢复</button>
        </div>`;
      }).join("") : '<p class="empty pipe-sheet-empty">还没有快照，点下方保存当前全链版本</p>'}
      <button type="button" class="primary pipe-sheet-btn-full" data-pipe="snap-add" data-pending-key="pipe:snap-add">${icon("snapshot", 15)}保存当前快照</button>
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

  function runLocked(key, triggerEl, fn, { cooldown = 0, flyToQueue = false } = {}) {
    if (typeof StudioFeedback !== "undefined") {
      if (StudioFeedback.busy(key)) return Promise.resolve();
      const target = triggerEl instanceof Element ? triggerEl : null;
      return StudioFeedback.run(key, target, async () => {
        const res = await fn();
        if (flyToQueue && res !== false && typeof flyDot === "function") {
          const origin = target?.isConnected ? target : $(`[data-pending-key="${key}"]`);
          const queueTab = $('.tab[data-tab="queue"] .ti');
          if (origin && queueTab) flyDot(origin, queueTab);
          if (typeof holdBadge === "function") holdBadge();
        }
        if (cooldown > 0 && res !== false) {
          await new Promise(r => setTimeout(r, cooldown));
        }
        return res;
      });
    }
    return Promise.resolve().then(fn);
  }

  async function importFromComposer() {
    if (typeof StudioFeedback !== "undefined" && StudioFeedback.busy("pipe:import")) return;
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
      if(!await scheduleSave(true))return;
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
      await runLocked("pipe:import", $('[data-act="send-to-pipeline"]'), appendToCurrent);
      return;
    }
    const L = openSheet({
      title: "发送到编排",
      html: `<div class="pipe-sheet-stack">
        <button type="button" class="menu-row" data-send-pipe="append" data-pending-key="pipe:import">${icon("pipeline", 20)}<span>追加到当前编排「${esc(cur.name)}」</span><span class="rt">${cur.steps.length} 步</span></button>
        <button type="button" class="menu-row" data-send-pipe="new" data-pending-key="pipe:import">${icon("plus", 20)}<span>作为新编排起点</span></button>
      </div>`,
    });
    L.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-send-pipe]");
      if (!b) return;
      runLocked("pipe:import", b, async () => {
        await back();
        if (b.dataset.sendPipe === "append") await appendToCurrent();
        else await createNew();
      }).catch(StudioService.report);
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
        selectedId = id;
        closeRefPopover(false);
        paint();
        const isWide = typeof StudioLandscape !== "undefined" && StudioLandscape.wide();
        if (!isWide) openMobileStepSheet("edit");
        break;
      }
      case "select-only": {
        if (!p || !id) return;
        selectedId = id;
        closeRefPopover(false);
        paint();
        $(`.pipe-card[data-id="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: RM ? "auto" : "smooth" });
        break;
      }
      case "ver-filter":
        verMatchOnly = el.dataset.v === "match";
        paint();
        break;
      case "toggle-spec-group": {
        const k = el.dataset.key;
        if (k) {
          if (expandedSpecs.has(k)) expandedSpecs.delete(k);
          else expandedSpecs.add(k);
          paint();
        }
        break;
      }
      case "toggle-spec-arts": {
        const k = el.dataset.key;
        if (k) {
          if (expandedSpecArts.has(k)) expandedSpecArts.delete(k);
          else expandedSpecArts.add(k);
          paint();
        }
        break;
      }
      case "prompt-full":
        openPipelinePromptFull(id || selectedId, el);
        break;
      case "open-mobile-sheet":
        openMobileStepSheet(inspTab);
        break;
      case "insp-tab":
        inspTab = el.dataset.v || "edit";
        closeRefPopover(false);
        paint();
        break;
      case "open-versions":
        selectedId = id;
        inspTab = "versions";
        closeRefPopover(false);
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
      case "toggle-ref-menu": {
        if (refMenuOpen && refPopoverAnchor === el) {
          closeRefPopover();
        } else {
          if (id) selectedId = id;
          refMenuOpen = true;
          refPopoverAnchor = el;
          syncRefPopover();
        }
        break;
      }
      case "close-ref-menu":
        closeRefPopover(true,true);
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
        const origin=refPopoverAnchor?.closest(".sheet-layer,.prompt-focus-card,#pipe-insp-body");
        closeRefPopover();
        const sp = core.activeSpecOf(s),prior=new Set(sp.static_refs||[]);
        let returned=null;
        pickerSheet({
          refs: [...prior],
          title: `步骤 ${s.id} · 选择静态参考图`,
          returnFocus:()=>{
            const hosts=[origin,focusEditor,mobileSheet,app].filter(el=>el?.isConnected&&!el.closest("[hidden],[inert]"));
            for(const host of hosts){
              const anchor=[...host.querySelectorAll('[data-pipe="toggle-ref-menu"]')].find(el=>el.dataset.id===id&&!el.closest("[hidden],[inert]")&&el.getBoundingClientRect().width>0);
              if(!anchor)continue;
              const strip=anchor.closest(".pipe-ref-strip");
              const target=returned&&[...(strip?.querySelectorAll("[data-pipe-preview]")||[])].find(el=>el.dataset.pipePreview==="static:"+returned)||anchor;
              target.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
              return target;
            }
            return null;
          },
          onCommit: (refs) => {
            const curP = current();
            if (!curP) return;
            returned=refs.find(asset=>!prior.has(asset))||null;
            const res = core.applyStepEdit(curP, id, { static_refs: refs });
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
        closeRefPopover(false);
        paint();
        scheduleSave(true);
        break;
      }
      case "insert-up": {
        if (!p) return;
        const nid = core.insertUpstreamStep(p, id);
        if (nid) { selectedId = nid; inspTab = "edit"; closeRefPopover(false); paint(); scheduleSave(true); toast(`已前插前置步骤 ${nid}`); }
        break;
      }
      case "derive-down": {
        if (!p) return;
        const nid = core.deriveDownstreamStep(p, id);
        if (nid) { selectedId = nid; inspTab = "edit"; closeRefPopover(false); paint(); scheduleSave(true); toast(`已派生下游步骤 ${nid}`); }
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
        if (!p || !id) return;
        await runLocked(`pipe:run-step:${id}`, el, async () => {
          const curP = current();
          if (!curP) return false;
          if(!await scheduleSave(true))return;
          const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(curP.id)}/steps/${encodeURIComponent(id)}/run`, { method: "POST", body: {} });
          upsertInList(res.pipeline);
          paint();
          StudioService.refreshTasks?.().catch(() => {});
          toast(`步骤 ${id} 已提交到任务队列`);
          return true;
        }, { cooldown: 450, flyToQueue: true });
        break;
      }
      case "run-stale": {
        if (!p) return;
        await runLocked("pipe:run-stale", el, async () => {
          const curP = current();
          if (!curP) return false;
          if(!await scheduleSave(true))return;
          const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(curP.id)}/run-stale`, { method: "POST", body: {} });
          upsertInList(res.pipeline);
          paint();
          StudioService.refreshTasks?.().catch(() => {});
          if (res.dispatched?.length) {
            toast(`已提交 ${res.dispatched.map(x => x.step_id).join("、")} 到任务队列`);
            return true;
          }
          if (res.skipped?.length) {
            toast(res.skipped[0].reason || "当前没有可直接运行的步骤");
          }
          return false;
        }, { cooldown: 450, flyToQueue: true });
        break;
      }
      case "projects":
        openProjectsSheet();
        break;
      case "choose-proj":
        activeId = id;
        selectedId = current()?.steps?.[0]?.id || null;
        closeRefPopover(false);
        await back();
        paint();
        break;
      case "new-proj": {
        await runLocked("pipe:new-proj", el, async () => {
          const created = await StudioService.api("/api/pipelines", { method: "POST", body: { name: `编排 ${list.length + 1}` } });
          upsertInList(created);
          activeId = created.id;
          selectedId = created.steps?.[0]?.id || "A";
          if (topSheet()) await back();
          paint();
          toast(`已新建「${created.name}」`);
        });
        break;
      }
      case "rename-proj": {
        const target = list.find(x => x.id === id);
        if (!target) return;
        const L = openSheet({
          stack: true,
          title: "重命名编排",
          html: `<form id="pipe-rn-form" class="pipe-sheet-stack"><input class="input" name="name" value="${esc(target.name)}" maxlength="80" required><button type="submit" class="primary pipe-sheet-btn-full" data-pending-key="pipe:rename-proj:${esc(id)}">保存</button></form>`,
        });
        $("#pipe-rn-form", L).onsubmit = (ev) => {
          ev.preventDefault();
          const form = ev.currentTarget;
          const name = new FormData(form).get("name").toString().trim();
          if (!name) return;
          runLocked(`pipe:rename-proj:${id}`, $('button[type="submit"]', form), async () => {
            if(!await editQueue().settle(id))return;
            const saved = await StudioService.api(`/api/pipelines/${encodeURIComponent(id)}`, { method: "PUT", body: { name } });
            editQueue().confirm(id);
            upsertInList(saved);
            await back();
            if (topSheet()) await back();
            paint();
            toast("已更新名称");
          }).catch(StudioService.report);
        };
        break;
      }
      case "del-proj": {
        await runLocked(`pipe:del-proj:${id}`, el, async () => {
          await StudioService.api(`/api/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" });
          editQueue().retire(id);list = list.filter(x => x.id !== id);
          if (!list.length) await load(true);
          else if (activeId === id) activeId = list[0].id;
          selectedId = current()?.steps?.[0]?.id || null;
          if (topSheet()) await back();
          paint();
          toast("已删除编排");
        });
        break;
      }
      case "snap-list":
        openSnapshotsSheet();
        break;
      case "snap-add": {
        if (!p) return;
        await runLocked("pipe:snap-add", el, async () => {
          const curP = current();
          if (!curP) return;
          if(!await scheduleSave(true))return;
          const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(curP.id)}/snapshots`, { method: "POST", body: {} });
          upsertInList(res.pipeline);
          if (topSheet()) await back();
          paint();
          toast(`已保存 ${res.snapshot.name}`);
        });
        break;
      }
      case "restore-snap": {
        if (!p) return;
        await runLocked(`pipe:restore-snap:${id}`, el, async () => {
          const curP = current();
          if (!curP) return;
          if(!await editQueue().settle(curP.id))return;
          const res = await StudioService.api(`/api/pipelines/${encodeURIComponent(curP.id)}/snapshots/${encodeURIComponent(id)}/restore`, { method: "POST", body: {} });
          editQueue().confirm(curP.id);
          upsertInList(res);
          if (topSheet()) await back();
          paint();
          toast("已恢复整链快照");
        });
        break;
      }
      case "fork": {
        if (!p) return;
        await runLocked("pipe:fork", el, async () => {
          const curP = current();
          if (!curP) return;
          if(!await scheduleSave(true))return;
          const forked = await StudioService.api(`/api/pipelines/${encodeURIComponent(curP.id)}/fork`, { method: "POST", body: {} });
          upsertInList(forked);
          activeId = forked.id;
          selectedId = forked.steps?.[0]?.id || null;
          if (topSheet()) await back();
          paint();
          toast(`已 Fork 为「${forked.name}」`);
        });
        break;
      }
      case "preview-asset": {
        const aid = el.dataset.asset;
        if (!aid || typeof openViewer !== "function") break;
        let ids = null;
        if (el.dataset.pipeArt && p && id) {
          const st = p.steps.find(x => x.id === id);
          const sp = st && core.activeSpecOf(st);
          const listIds = [...(sp?.artifacts || [])].reverse().map(a => a.asset_id).filter(Boolean);
          if (listIds.length > 1) ids = [...new Set(listIds)];
        }
        openViewer(aid, "single", ids ? { trigger: el, ids } : { trigger: el });
        break;
      }
    }
  }

  function commitPipeRefOrder(stepId, orderedTokens) {
    const p = current();
    if (!p) return;
    const nextDeps = orderedTokens.filter(t => t.startsWith("dep:")).map(t => t.slice(4));
    const nextStatic = orderedTokens.filter(t => t.startsWith("static:")).map(t => t.slice(7));
    const res = C().applyStepEdit(p, stepId, { deps: nextDeps, static_refs: nextStatic, ref_order: orderedTokens });
    if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
    paint();
    scheduleSave();
  }

  function bindGlobalEvents() {
    if (bindGlobalEvents.done) return;
    bindGlobalEvents.done = true;

    const cancelCardPress = () => {
      if (!cardPress) return;
      clearTimeout(cardPress.timer);
      cardPress.el.classList.remove("pipe-card-holding");
      cardPress = null;
    };

    const cancelArtThumbPress = () => {
      if (!artThumbPress) return;
      clearTimeout(artThumbPress.timer);
      artThumbPress.el.classList.remove("pipe-thumb-holding");
      artThumbPress = null;
    };

    const finishRefDrag = (discard = false) => {
      const d = refDrag;
      if (!d) return;
      refDrag = null;
      clearTimeout(d.timer);
      cancelAnimationFrame(d.frame);
      d.el.classList.remove("reference-pressing", "reference-dragging");
      d.box.classList.remove("reference-ordering");
      if (d.active) {
        suppressRefClickUntil = performance.now() + 550;
        StudioLayout.releasePointer(d.box,d.pointer);
        const target = d.el.getBoundingClientRect();
        const ghost = d.ghost;
        if (!discard && ghost?.isConnected && !RM) {
          ghost.animate(
            [{ transform: ghost.style.transform }, { transform: `translate3d(${target.left - d.left}px,${target.top - d.top}px,0) scale(1)` }],
            { duration: D(180), easing: E.emph, fill: "forwards" }
          ).finished.catch(() => {}).finally(() => ghost.remove());
        } else {
          ghost?.remove();
        }
        if (!discard && d.order.join("|") !== d.initialOrder.join("|")) {
          commitPipeRefOrder(d.stepId, d.order);
        }
      }
    };

    const paintRefDrag = () => {
      const d = refDrag;
      if (!d?.active) return;
      d.frame = 0;
      if (!d.box.isConnected || !d.el.isConnected) { finishRefDrag(true); return; }
      const r = d.box.getBoundingClientRect();
      const edge = 36;
      const speed = d.clientX < r.left + edge ? -1 : d.clientX > r.right - edge ? 1 : 0;
      if (speed) d.box.scrollLeft += speed * 6;
      d.dx = clamp(d.clientX - d.startX, r.left - d.left - d.width * 0.25, r.right - d.left - d.width * 0.75);
      d.ghost.style.transform = `translate3d(${d.dx}px,0,0) scale(1.04)`;
      const others = [...d.box.querySelectorAll("[data-pipe-ref]")].filter(el => el !== d.el);
      const center = d.left + d.width / 2 + d.dx;
      const next = others.find(el => {
        const rect = el.getBoundingClientRect();
        return center < rect.left + rect.width / 2;
      });
      const order = others.map(el => el.dataset.pipeRef);
      const insertAt = next ? order.indexOf(next.dataset.pipeRef) : order.length;
      order.splice(insertAt, 0, d.tok);
      if (order.join("|") !== d.order.join("|")) {
        const before = new Map(others.map(el => [el, el.getBoundingClientRect().left]));
        d.box.insertBefore(d.el, next || d.box.querySelector(".pipe-ref-add"));
        d.order = order;
        order.forEach((tok, idx) => {
          const item = d.box.querySelector(`[data-pipe-ref="${CSS.escape ? CSS.escape(tok) : tok}"]`);
          const badge = item?.querySelector(".pipe-ref-idx");
          if (badge) badge.textContent = String(idx + 1);
        });
        for (const el of others) {
          const off = before.get(el) - el.getBoundingClientRect().left;
          if (off && !RM) el.animate([{ transform: `translateX(${off}px)` }, { transform: "none" }], { duration: D(180), easing: E.emph });
        }
      }
      if (speed) d.frame = requestAnimationFrame(paintRefDrag);
    };

    app.addEventListener("pointerdown", (e) => {
      if (e.button > 0) return;

      // 1. Pipeline reference strip drag-to-reorder
      const refItem = e.target.closest(".pipe-ref-item[data-pipe-ref]");
      if (refItem && !e.target.closest(".rm")) {
        const box = refItem.closest(".pipe-ref-strip");
        if (box) {
          finishRefDrag(true);
          refItem.classList.add("reference-pressing");
          const initialOrder = [...box.querySelectorAll("[data-pipe-ref]")].map(el => el.dataset.pipeRef);
          const holdMs = e.pointerType === "mouse" ? 180 : 380;
          const d = {
            box,
            el: refItem,
            tok: refItem.dataset.pipeRef,
            stepId: refItem.dataset.stepId,
            pointer: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            clientX: e.clientX,
            initialOrder,
            order: [...initialOrder],
            active: false,
            frame: 0,
            timer: null,
          };
          refDrag = d;
          d.timer = setTimeout(() => {
            if (refDrag !== d || !d.box.isConnected || !d.el.isConnected) return finishRefDrag(true);
            const rect = d.el.getBoundingClientRect();
            if(!StudioLayout.claimPointer(d.box,d.pointer))return finishRefDrag(true);
            Object.assign(d, { left: rect.left, top: rect.top, width: rect.width, dx: 0, active: true });
            const ghost = StudioLayout.dragPreview(d.el);
            ghost.classList.add("reference-drag-ghost", "pipe-ref-ghost");
            ghost.classList.remove("reference-pressing");
            ghost.setAttribute("aria-hidden", "true");
            Object.assign(ghost.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px", transform: "translate3d(0,0,0) scale(1.04)" });
            document.body.append(ghost);
            d.ghost = ghost;
            d.el.classList.remove("reference-pressing");
            d.el.classList.add("reference-dragging");
            d.box.classList.add("reference-ordering");
            navigator.vibrate?.(8);
            paintRefDrag();
          }, holdMs);
          return;
        }
      }

      // 2. Step card artifact thumbnail long-press -> pick draw (short tap zooms!)
      const artThumb = e.target.closest(".pipe-thumb[data-pipe-art]");
      if (artThumb) {
        cancelArtThumbPress();
        artThumb.classList.add("pipe-thumb-holding");
        const ap = {
          el: artThumb,
          id: artThumb.dataset.id,
          v: Number(artThumb.dataset.v),
          m: Number(artThumb.dataset.m),
          pointer: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          timer: setTimeout(() => {
            if (artThumbPress !== ap || !artThumb.isConnected) return cancelArtThumbPress();
            cancelArtThumbPress();
            suppressArtClickUntil = performance.now() + 650;
            navigator.vibrate?.(10);
            const p = current();
            if (!p) return;
            const res = C().switchStepHead(p, ap.id, ap.v, ap.m);
            selectedId = ap.id;
            paint();
            if (res.changed) {
              const pill = $(`.pipe-card[data-id="${ap.id}"] .pipe-ver-pill`);
              if (pill && !RM) { pill.classList.remove("tick"); void pill.offsetWidth; pill.classList.add("tick"); }
              if (res.autoMatched?.length) {
                toast(`已选取 ${ap.id} v${ap.v}/${ap.m}，自动匹配下游：${res.autoMatched.map(x => `${x.stepId} v${x.v}/${x.m}`).join("、")}`);
              } else {
                toast(`已选取步骤 ${ap.id} · v${ap.v}/${ap.m}`);
              }
              scheduleSave();
            } else {
              toast(`当前已是 ${ap.id} · v${ap.v}/${ap.m}`);
            }
          }, 380),
        };
        artThumbPress = ap;
        return;
      }

      // 3. Pipeline card long-press action menu
      const card = e.target.closest(".pipe-card[data-id]");
      if (card && !e.target.closest("button")) {
        cancelCardPress();
        card.classList.add("pipe-card-holding");
        const cp = {
          el: card,
          id: card.dataset.id,
          pointer: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          timer: setTimeout(() => {
            if (cardPress !== cp || !card.isConnected) return cancelCardPress();
            cancelCardPress();
            suppressCardClickUntil = performance.now() + 650;
            navigator.vibrate?.(10);
            openCardActionMenu(cp.id);
          }, 420),
        };
        cardPress = cp;
      }
    });

    document.addEventListener("pointermove", (e) => {
      if (artThumbPress && artThumbPress.pointer === e.pointerId) {
        if (Math.hypot(e.clientX - artThumbPress.startX, e.clientY - artThumbPress.startY) > 8) cancelArtThumbPress();
      }
      if (cardPress && cardPress.pointer === e.pointerId) {
        if (Math.hypot(e.clientX - cardPress.startX, e.clientY - cardPress.startY) > 8) cancelCardPress();
      }
      if (refDrag && refDrag.pointer === e.pointerId) {
        if (!refDrag.active) {
          if (Math.hypot(e.clientX - refDrag.startX, e.clientY - refDrag.startY) > 8) finishRefDrag(true);
          return;
        }
        e.preventDefault();
        refDrag.clientX = e.clientX;
        if (!refDrag.frame) refDrag.frame = requestAnimationFrame(paintRefDrag);
      }
    }, { passive: false });

    document.addEventListener("touchmove", (e) => {
      if (refDrag?.active) e.preventDefault();
    }, { passive: false });

    document.addEventListener("pointerup", (e) => {
      if (artThumbPress && artThumbPress.pointer === e.pointerId) cancelArtThumbPress();
      if (cardPress && cardPress.pointer === e.pointerId) cancelCardPress();
      if (refDrag && refDrag.pointer === e.pointerId) {
        if (Number.isFinite(e.clientX)) refDrag.clientX = e.clientX;
        finishRefDrag(false);
      }
    });
    document.addEventListener("pointercancel", () => { cancelArtThumbPress(); cancelCardPress(); finishRefDrag(true); });

    app.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".pipe-thumb[data-pipe-art]")) {
        e.preventDefault();
        return;
      }
      const card = e.target.closest(".pipe-card[data-id]");
      if (card && !e.target.closest("button")) {
        e.preventDefault();
        cancelCardPress();
        openCardActionMenu(card.dataset.id);
        return;
      }
      if (e.target.closest(".pipe-ref-item[data-pipe-ref]")) {
        e.preventDefault();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (refDrag) { e.preventDefault(); finishRefDrag(true); return; }
        if (refMenuOpen) { e.preventDefault(); closeRefPopover(true,true); return; }
      }
      const refItem = e.target.closest?.(".pipe-ref-item[data-pipe-ref]");
      if (refItem && e.altKey && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
        const box = refItem.closest(".pipe-ref-strip");
        if (!box) return;
        e.preventDefault();
        const order = [...box.querySelectorAll("[data-pipe-ref]")].map(el => el.dataset.pipeRef);
        const i = order.indexOf(refItem.dataset.pipeRef);
        const j = clamp(i + (e.key === "ArrowLeft" ? -1 : 1), 0, order.length - 1);
        if (i >= 0 && i !== j) {
          [order[i], order[j]] = [order[j], order[i]];
          commitPipeRefOrder(refItem.dataset.stepId, order);
          toast(`已移到第 ${j + 1} 位`);
        }
      }
    });

    app.addEventListener("click", (e) => {
      if (refMenuOpen && refPopoverEl && !e.target.closest("#pipe-ref-submenu") && !e.target.closest('[data-pipe="toggle-ref-menu"]')) {
        closeRefPopover();
      }
      const refItem = e.target.closest(".pipe-ref-item[data-pipe-ref]");
      if (refItem && !e.target.closest(".rm")) {
        if (performance.now() < suppressRefClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
        const aid = refItem.dataset.assetId;
        if (aid && typeof openViewer === "function") {
          e.stopPropagation();
          const {pipeRef,stepId}=refItem.dataset;
          const trigger=refItem.querySelector("[data-pipe-preview]")||refItem;
          const scope=refItem.closest(".sheet-layer,.prompt-focus-card,#pipe-insp-body");
          openViewer(aid,"single",{trigger,sourceImage:refItem.querySelector("img"),
            resolveTrigger:()=>[...(scope?.querySelectorAll("[data-pipe-preview]")||[])].find(el=>
              el.dataset.pipePreview===pipeRef&&el.closest("[data-step-id]")?.dataset.stepId===stepId)});
        }
        return;
      }
      const btn = e.target.closest("[data-pipe]");
      if (!btn) return;
      if (btn.hasAttribute("data-pipe-art") && performance.now() < suppressArtClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (btn.classList.contains("pipe-card")) {
        if (performance.now() < suppressCardClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
        if (e.target.closest("button[data-pipe]")) return;
      }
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
      if (!ta.closest(".composer-prompt-editor") && typeof autoSizePrompt === "function") {
        autoSizePrompt(ta);
      }
      $$(`[data-pipe-prompt="${sid}"]`).forEach(other => {
        if (other !== ta && other.value !== ta.value) {
          other.value = ta.value;
          if (!other.closest(".composer-prompt-editor") && typeof autoSizePrompt === "function") autoSizePrompt(other);
        }
      });
      $$(`[data-pipe-len="${sid}"]`).forEach(badge => {
        const n = ta.value.length;
        badge.textContent = n ? `${n} 字` : "";
        badge.hidden = !n;
      });
      const cardPrompt = $(`.pipe-card[data-id="${sid}"] .pipe-prompt`);
      if (cardPrompt) {
        const txt = ta.value.trim();
        cardPrompt.textContent = txt || "点击编写本步提示词…";
        cardPrompt.classList.toggle("is-empty", !txt);
      }
      const verPill = $(`.pipe-card[data-id="${sid}"] .open-v`);
      const s = p.steps.find(x => x.id === sid);
      if (verPill && s) verPill.innerHTML = verHTML(s.active_spec, s.active_art || 0);
      if (res.reusedSpec) toast(`配方哈希匹配，已复用 v${res.v}`);
      scheduleSave();
    });

    addEventListener("resize", () => {
      cancelCardPress();
      finishRefDrag(true);
      if (refMenuOpen && refPopoverEl && refPopoverAnchor?.isConnected) {
        positionRefPopover(refPopoverEl, refPopoverAnchor);
      }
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
