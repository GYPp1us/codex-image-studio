"use strict";
/* Landscape is a canvas/inspector workspace, with the existing state and history. */
const StudioLandscape=(()=>{
  const media=matchMedia('(min-width:600px) and (min-aspect-ratio:4/3)');
  let frame=0,settingsObservers=new WeakMap();
  const wide=()=>media.matches;
  function viewport({reference=false,select=false}={}){
    const W=app.offsetWidth,H=viewerHeight(),side=reference?(select?190:0):Math.round(clamp(W*.28,220,320));
    const style=getComputedStyle(app),inset=key=>parseFloat(style.getPropertyValue('--safe-'+key))||0;
    return {left:16+inset('left'),right:W-side-inset('right')-16,top:inset('top')+52,bottom:H-inset('bottom')-16};
  }
  function fit(im,options={}){
    const view=viewport(options),aw=Math.max(1,view.right-view.left),ah=Math.max(1,view.bottom-view.top),ratio=im.w/im.h;
    let w=aw,h=w/ratio;if(h>ah){h=ah;w=h*ratio;}
    return {x:view.left+(aw-w)/2,y:view.top+(ah-h)/2,w,h};
  }
  function parameters(){
    const box=$('#landscape-parameters');if(!box||!wide())return;
    const html=`<div class="landscape-panel-heading"><b>生成参数</b><span>与创作一起调整</span></div>${paramsBody()}`;
    if(box.dataset.html!==html&&!box.contains(document.activeElement)){box.innerHTML=html;box.dataset.html=html;hydrateIcons(box);}
    StudioQuickSettings.paintParameters(box);
  }
  function overviewHTML(inline=false){
    const allTasks=S.batches.flatMap(b=>b.tasks.map(t=>({b,t})));
    const active=allTasks.filter(x=>['running','queued'].includes(x.t.status));
    const running=active.filter(x=>x.t.status==='running');
    const failed=allTasks.filter(x=>x.t.status==='failed');
    const done=allTasks.filter(x=>x.t.status==='done')
      .sort((a,b)=>((b.t.raw?.finished||b.t.raw?.created||b.b.created||0)-(a.t.raw?.finished||a.t.raw?.created||a.b.created||0)))
      .slice(0,10);
    const activeCards=active.map(({b,t})=>{
      const isRunning=t.status==='running'&&!t.waitingForSlot;
      const refIm=(b.src&&img(b.src))||(t.raw?.references?.[0])||(t.raw?.refs?.[0]&&img(t.raw.refs[0]))||null;
      const thumb=refIm
        ? `<span class="ov-thumb is-active${isRunning?' is-running':''}"><img src="${src(refIm)}" alt="" loading="lazy" decoding="async"><span class="ov-thumb-badge">${isRunning?'<span class="spin"></span>':icon('clock',12)}</span></span>`
        : `<span class="ov-thumb is-active${isRunning?' is-running':''}">${isRunning?'<span class="spin"></span>':icon('clock',16)}</span>`;
      const folderName=coll(b.coll)?.name||'';
      const metaParts=[b.ratio&&b.ratio!=='自动'?b.ratio:'',folderName&&folderName!=='无模板'&&folderName!=='待整理'?folderName:''].filter(Boolean).join(' · ');
      const title=(b.prompt||'').replace(/\s+/g,' ').trim()||`${KIND[b.kind]}任务`;
      return `<article class="overview-task${isRunning?' is-running':' is-queued'}"><button type="button" class="ov-active-btn" data-act="task-info" data-id="${t.id}">${thumb}<span class="ov-active-body"><span class="ov-active-head"><span class="kind ${b.kind}">${KIND[b.kind]}</span><b class="ov-active-title">${esc(title)}</b></span><span class="ov-active-foot"><span class="ov-active-stage">${esc(taskLabel(t))}${metaParts?` · ${esc(metaParts)}`:''}</span>${taskBar(t)}</span></span></button>${t.up?`<div class="ov-active-up">${StudioProgress.html(t,{key:inline?'overview-m':'overview'})}</div>`:''}</article>`;
    }).join('');
    const doneCards=done.map(({b,t})=>{
      const im=t.img&&img(t.img);
      const stamp=t.raw?.finished?fmtTime(t.raw.finished*1000):fmtTime(b.created);
      return `<article class="overview-done-row">${im?`<button type="button" class="ov-thumb" data-act="img" data-id="${im.id}" data-list="batch:${b.id}" aria-label="查看结果图片"><img src="${src(im)}" alt="" loading="lazy" decoding="async"></button>`:`<span class="ov-thumb">${icon('check',15)}</span>`}<button type="button" class="ov-done-info" data-act="task-info" data-id="${t.id}"><b><span class="kind ${b.kind}">${KIND[b.kind]}</span>${esc(b.prompt.slice(0,80))}</b><small>${im?`${im.w} × ${im.h} · `:''}${esc(stamp)}</small></button></article>`;
    }).join('');
    const metrics=`<div class="queue-metrics"><div><b>${running.length}</b><span>进行中</span></div><div><b>${active.length-running.length}</b><span>等待调度</span></div><div><b>${failed.length}</b><span>待处理</span></div></div>`;
    const body=`${metrics}
      <div class="ov-block"><div class="ov-block-head"><h3>进行中任务</h3><span>${active.length} 项</span></div>${activeCards||'<p class="ov-empty">当前没有进行中的任务</p>'}</div>
      <div class="ov-block"><div class="ov-block-head"><h3>最近完成</h3><span>近 ${done.length} 条</span></div>${doneCards||'<p class="ov-empty">还没有已完成的任务</p>'}</div>`;
    const paused=glassDesignOn()&&S.paused;
    const pauseCopy=paused?`<small class="queue-scheduler-copy">调度已暂停。${schedulerPauseEffect}</small>`:"";
    if(inline){
      return `<details class="ov-mobile-disclosure" open><summary class="ov-mobile-summary${paused?' has-scheduler-copy':''}"><b>工作概览</b><span>进行中 ${active.length} · 近完成 ${done.length}</span>${icon('chevd',16)}${pauseCopy}</summary><div class="ov-mobile-body">${body}</div></details>`;
    }
    return `<div class="landscape-panel-heading"><b>工作概览</b><span>全部进行中 · 近 10 条已完成</span></div>${pauseCopy}${body}`;
  }
  function overview(){
    const isWide=wide();
    const slot=isWide?$('#queue-overview'):$('#queue-overview-inline');
    if(!slot)return;
    const html=overviewHTML(!isWide);
    if(slot.dataset.html!==html){
      const wasOpen=slot.querySelector('.ov-mobile-disclosure')?.open;
      slot.innerHTML=html;slot.dataset.html=html;
      if(!isWide&&wasOpen===false){const d=slot.querySelector('.ov-mobile-disclosure');if(d)d.open=false;}
      hydrateIcons(slot);
    }
    StudioProgress.hydrate(slot);
  }
  function settingsNavigation(screen){
    if(!wide()||!screen.classList.contains('settings')||screen.querySelector('.settings-navigation'))return;
    const scroll=screen.querySelector('.set-scroll');if(!scroll)return;
    const nav=document.createElement('nav');nav.className='settings-navigation';nav.setAttribute('aria-label','设置分类');
    const groups=[...scroll.querySelectorAll('.s-group')];
    // The demo's group wrapper is keyed by id; use it even when its class evolves.
    const sections=groups.length?groups:[...scroll.querySelectorAll('[id^="set-"]')];
    nav.innerHTML=sections.map(group=>`<button data-settings-section="${group.id}">${esc(group.querySelector('h2,h3,.g-title')?.textContent||group.id)}</button>`).join('');screen.append(nav);
    nav.onclick=event=>{const button=event.target.closest('[data-settings-section]');if(!button)return;const group=screen.querySelector('#'+button.dataset.settingsSection);if(group){scroll.scrollTo({top:group.offsetTop-scroll.offsetTop-12,behavior:RM?'auto':'smooth'});nav.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b===button));}};
    if(typeof IntersectionObserver==='function'){
      const observer=new IntersectionObserver(entries=>{const visible=entries.filter(e=>e.isIntersecting).sort((a,b)=>a.boundingClientRect.top-b.boundingClientRect.top)[0];if(visible)nav.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.settingsSection===visible.target.id));},{root:scroll,rootMargin:'0px 0px -60% 0px'});sections.forEach(section=>observer.observe(section));settingsObservers.set(screen,observer);
    }
  }
  function refresh(){
    app.classList.toggle('landscape-workspace',wide());app.dataset.page=S.tab;app.dataset.mode=S.mode;
    app.style.setProperty('--inspector-size',Math.round(clamp(app.offsetWidth*.28,220,320))+'px');
    overview();
    if(!wide())return;
    parameters();for(const screen of $$('#screens .screen'))settingsNavigation(screen);
  }
  function schedule(){if(frame)return;frame=requestAnimationFrame(()=>{frame=0;refresh();});}
  media.addEventListener?.('change',()=>{StudioReferences.cancel();lpCancel();cancelViewerDrag(true);selCancel();syncSurfaces();syncViewerControls();schedule();});
  addEventListener('resize',schedule);
  new MutationObserver(records=>{for(const record of records){for(const node of record.addedNodes)if(node.nodeType===1&&node.matches?.('.screen.settings'))settingsNavigation(node);for(const node of record.removedNodes)if(node.nodeType===1)settingsObservers.get(node)?.disconnect();}}).observe($('#screens'),{childList:true});
  schedule();return {wide,fit,viewport,refresh,parameters};
})();
