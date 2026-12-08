"use strict";
/* One task, one detail screen. Recovery tools share one inspector. */
const StudioTasks=(()=>{
  let current=null;
  const alive=c=>c.el?.isConnected&&c.el.style.pointerEvents!=='none';
  const header=sub=>`<header class="top scr-top"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon('back')}</button><div class="ct"><h1>任务详情</h1>${sub?`<span>${esc(sub)}</span>`:''}</div><span class="grow"></span><button class="icon-btn" data-task-refresh aria-label="刷新任务">${icon('refresh',19)}</button></header>`;
  const status=j=>`<span class="task-status ${j.status==='failed'?'error':''}">${esc(j.progress?.label||({succeeded:'已完成',failed:'失败',cancelled:'已取消',queued:'等待调度',running:'进行中',retrying:'重试中'})[j.status]||j.status)}</span>`;
  function progressHTML(j,a){
    const t=a.task(j);if(t.up)return StudioProgress.html(t,{all:true,key:'task-detail'});
    if(!['queued','running','retrying','failed'].includes(j.status))return '';
    return `<ol class="task-stage-list">${(j.progress?.steps||[]).map(s=>`<li data-state="${esc(s.state||'pending')}"><span></span>${esc(s.label||s.key||'')}</li>`).join('')}</ol>`;
  }
  function errorHTML(message){
    if(!message)return '';
    return message.length>140?`<div class="task-error"><p class="task-error-summary">${esc(message)}</p><details><summary>查看完整错误</summary><pre>${esc(message)}</pre></details></div>`:`<p class="task-error">${esc(message)}</p>`;
  }
  const DIRECT_TRANSPORTS=new Set(['images','responses','api','chat_image','gemini','text_api']);
  function fmtModelDuration(ms){
    if(!Number.isFinite(ms)||ms<=0)return '';
    if(ms<1000)return Math.round(ms)+' ms';
    const sec=ms/1000;
    if(sec<60)return sec.toFixed(1)+' 秒';
    const m=Math.floor(sec/60),rem=(sec-m*60).toFixed(1);
    return `${m} 分 ${rem} 秒`;
  }
  function directModelTiming(j){
    const byId=new Map();
    for(const item of j?.generation_calls?.items||[]){if(item?.id)byId.set(item.id,item);}
    if(j?.generation?.id&&!byId.has(j.generation.id))byId.set(j.generation.id,j.generation);
    let totalMs=0,count=0;
    for(const call of byId.values()){
      if(!DIRECT_TRANSPORTS.has(call.transport)||call.status==='running')continue;
      const ms=(Number.isFinite(call.model_duration_ms)&&call.model_duration_ms>0)
        ?call.model_duration_ms
        :(Number.isFinite(call.created)&&Number.isFinite(call.updated)&&call.updated>call.created?Math.round((call.updated-call.created)*1000):0);
      if(ms>0){totalMs+=ms;count++;}
    }
    return count?{totalMs,count}:null;
  }
  function primaryImageCall(j){
    if(j?.generation?.kind==='image')return j.generation;
    return j?.generation_calls?.items?.find(call=>call.kind==='image')||null;
  }
  function quickAuditBadges(j,a){
    const call=primaryImageCall(j);
    const timing=directModelTiming(j);
    const channel=a.imageChannelSummary?.(j.options)||j.options?.generation?.api?.name||(j.options?.generation?.image_backend?.source==='api'?'第三方 API':j.options?.generation?'ChatGPT 订阅':'');
    const pills=[];
    if(channel)pills.push(`<span class="task-badge">${esc(channel)}</span>`);
    if(timing)pills.push(`<span class="task-badge">模型耗时 ${esc(fmtModelDuration(timing.totalMs))}</span>`);
    if(call){
      const rq=call.requested?.quality,pq=call.provider_reported?.quality;
      if(rq||pq){
        const mismatch=pq!==undefined&&pq!==null&&rq!==undefined&&rq!=='auto'&&String(rq)!==String(pq);
        const cls=mismatch?' warn':(pq?' ok':'');
        pills.push(`<span class="task-badge${cls}">质量 ${esc(rq||'自动')} → ${esc(pq||'未回显')}</span>`);
      }
    }
    return pills.join('');
  }
  function detailsHTML(j,a){
    const stopped=['failed','cancelled'].includes(j.status),upscale=!!j.options.stitch;
    const source=j.source_image||a.asset(j.options.source_asset_id),plan=j.upscale_plan;
    const stage=plan?.stages?.find(s=>s.status==='running'||s.status==='failed')||plan?.stages?.at(-1);
    const preview=stage?.layout_url||stage?.preview_url||source?.preview||source?.thumbnail||source?.url;
    const imageCall=primaryImageCall(j);
    const promptText=upscale?(j.options.upscale_requirements||j.options.upscale_injection||'按原图保真增强'):(j.prompt||'');
    const refIds=Array.isArray(j.refs)?j.refs:[];
    const refItems=(j.references?.length?j.references:refIds.map(rid=>a.asset(rid)).filter(Boolean));
    const channelText=a.imageChannelSummary?.(j.options)||(j.options.generation?.api?.name||(j.options.generation?.image_backend?.source==='api'?'第三方 API':'ChatGPT 订阅'));
    const ratioText=a.labelRatio?a.labelRatio(j.options.ratio):j.options.ratio;
    const sizeText=a.labelSize?a.labelSize(j.options.size):j.options.size;
    const specText=[ratioText,sizeText?sizeText+'尺寸':'',j.options.transparent&&'透明背景'].filter(Boolean).join(' · ');
    const showTextModel=a.textModelUsed?a.textModelUsed(j,imageCall):true;
    const textModelText=a.textModelSummary?a.textModelSummary(j):`${a.modelName(j.model)} · ${j.effort}`;
    const folderText=j.folder_name||(a.folderName?a.folderName(j.options?.folder_id||j.collection_id):'');
    const timing=directModelTiming(j);
    const timingText=timing?`${fmtModelDuration(timing.totalMs)}${timing.count>1?`（共 ${timing.count} 次调用）`:''}`:'';
    return `${header(fmtTime(j.created*1000))}<nav class="task-jumpbar" aria-label="任务详情分区"><div class="task-jumpbar-inner"><button type="button" data-task-jump="task-overview">概览</button><button type="button" data-task-jump="task-calls">参数回显</button><button type="button" data-task-jump="task-prompt">提示词</button><button type="button" data-task-jump="task-logs">日志</button></div></nav>
      <div class="scroll task-work-scroll"><main class="task-detail-main">
      <section class="task-section task-overview" id="task-overview">
        <div class="task-overview-head"><div data-task-status>${status(j)}</div><div class="task-overview-badges">${quickAuditBadges(j,a)}</div></div>
        <div data-task-board>${progressHTML(j,a)}</div>
        ${j.outputs?.length?`<div class="task-outputs task-overview-outputs">${j.outputs.map(im=>`<button type="button" data-act="img" data-id="${im.id}" data-list="batch:${j.batch_id}" aria-label="查看结果"><img src="${esc(im.thumbnail||im.url)}" alt=""><span>${im.width} × ${im.height}</span></button>`).join('')}</div>`:''}
        ${errorHTML(j.error)}
        ${stopped?`<button type="button" class="secondary task-recovery-entry" data-act="${upscale?'failure-job':'retry-job'}" data-id="${j.id}">${icon(upscale?'grid':'refresh',16)}${upscale?'处理失败与检查点':'重新执行任务'}</button>`:''}
      </section>
      <section class="task-section generation-workspace" id="task-calls" data-generation-workspace></section>
      <section class="task-section" id="task-prompt">
        <div class="task-sec-head"><h2>${upscale?'任务统一要求':'提示词'}</h2><button type="button" class="ghost-btn task-copy-btn" data-task-copy="raw">${icon('copy',14)}复制</button></div>
        <div class="prompt-box">${esc(promptText)}</div>
        ${j.polished_prompt?`<details class="task-disclosure"><summary class="task-polish-summary"><span>润色后的提示词</span><button type="button" class="link-btn" data-task-copy="polished">复制</button></summary><div class="prompt-box">${esc(j.polished_prompt)}</div></details>`:''}
        ${refItems.length?`<div class="task-refs-block"><span class="muted small">参考图（${refItems.length} 张）</span><div class="info-refs">${refItems.map(r=>`<button type="button" class="info-ref-thumb" data-task-ref="${esc(r.id)}" aria-label="预览参考图 ${esc(r.name||'参考图')}"><img src="${esc(r.thumbnail||r.thumb||r.url)}" alt=""></button>`).join('')}</div></div>`:''}
      </section>
      ${upscale&&j.status==='succeeded'&&plan?.stages?.some(s=>s.diagnostic_available)?`<section class="task-section"><h2>局部修复</h2>${StudioTilePlans.repairEntries(j.id,plan.stages)}</section>`:''}
      ${upscale&&!stopped?`<details class="task-section task-plan" id="task-plan"><summary>尺寸、切法与预算</summary>${preview?`<img class="up-check-image" src="${esc(preview)}" alt="本级输入与切图方案">`:''}${a.planHTML(source,j.options.stitch+'×',plan)}<p class="note">已调用 ${a.budget(plan?.calls)} · 缓存 ${a.bytes(j.cache_bytes||0)}</p></details>`:''}
      <section class="task-section" id="task-logs"><div class="task-sec-head"><h2>执行日志</h2><button type="button" class="ghost-btn task-copy-btn" data-log-refresh>${icon('refresh',14)}刷新</button></div><div class="task-log-panel" data-task-log><pre class="prompt-box task-log" data-log-content tabindex="0">正在读取日志…</pre><details class="task-disclosure"><summary>原始 JSONL</summary><pre class="prompt-box task-log" data-log-raw tabindex="0"></pre></details></div></section></main>
      <aside class="task-detail-side"><section class="task-section"><h2>任务参数</h2><dl class="kv"><dt>图片渠道</dt><dd>${esc(channelText)}</dd>${timingText?`<dt>纯模型总耗时</dt><dd>${esc(timingText)}</dd>`:''}${specText&&!upscale?`<dt>生图规格</dt><dd>${esc(specText)}</dd>`:''}${upscale?`<dt>超分倍率</dt><dd>${esc(j.options.stitch)}× 超分</dd>`:''}${showTextModel?`<dt>文本模型</dt><dd>${esc(textModelText)}</dd>`:''}${folderText?`<dt>归入</dt><dd>${esc(folderText)}</dd>`:''}<dt>尝试</dt><dd>${j.attempt} / ${j.max_attempts}</dd><dt>创建</dt><dd>${fmtTime(j.created*1000)}</dd><dt>任务 ID</dt><dd><span class="task-id-row"><code class="task-id">${esc(j.id)}</code><button type="button" class="link-btn task-id-copy" data-task-copy="id">复制</button></span></dd></dl></section><section class="task-section" data-task-prompts></section></aside></div>`;
  }
  function formatLogLine(line){
    let event;
    try{event=JSON.parse(line);}catch{return line;}
    if(!event||typeof event!=='object')return line;
    const stamp=event.timestamp||event.time||event.ts||'';
    const numeric=typeof stamp==='number'||typeof stamp==='string'?Number(stamp):NaN;
    const milliseconds=numeric<1e12?numeric*1000:numeric;
    const time=numeric>0&&milliseconds<=8.64e15?fmtTime(milliseconds):stamp;
    if(event.type==='generation_call_summary'&&event.message&&typeof event.message==='object'&&typeof StudioGeneration!=='undefined'){
      return [time,StudioGeneration.logSummary(event.message)].filter(Boolean).join(' · ');
    }
    const kind=event.type||event.event||event.level||(event.studio_attempt?`第 ${event.studio_attempt} 次尝试`:'');
    const message=event.message||event.msg||event.text||event.error||event.item?.text||event.item?.message||event.item?.error||event.item?.type||'';
    return [time,kind,typeof message==='string'?message:JSON.stringify(message)].filter(Boolean).join(' · ')||line;
  }
  async function readLog(c,button){
    if(!alive(c)||c.logPending||!c.el.querySelector('[data-log-content]'))return;
    c.logPending=true;c.lastLog=Date.now();
    try{await StudioFeedback.run('task-log:'+c.id,button||c.el.querySelector('[data-log-refresh]'),async()=>{
      const log=await c.adapter.api(`/api/jobs/${c.id}/log`);if(!alive(c))return;
      const raw=String(log.text||'');c.el.querySelector('[data-log-raw]').textContent=raw;
      c.el.querySelector('[data-log-content]').textContent=raw.trim()?raw.split('\n').map(formatLogLine).join('\n'):'暂无日志';
    });}catch(error){
      if(!alive(c))return;
      const missing=error?.status===404||/not found|不存在/i.test(String(error?.message||''));
      c.el.querySelector('[data-log-content]').textContent=missing?'本次任务未产生独立 CLI 文本日志（请求参数与回显请查看上方审计表格）。':error.message;
    }finally{c.logPending=false;}
  }
  function jump(c,target){const section=c.el.querySelector('#'+target);if(section)section.scrollIntoView({block:'start',behavior:RM?'auto':'smooth'});}
  async function copyField(c,kind){
    const j=c.job;if(!j)return;
    const upscale=!!j.options?.stitch;
    const text=kind==='id'?j.id:kind==='polished'?(j.polished_prompt||''):(upscale?(j.options.upscale_requirements||j.options.upscale_injection||''):(j.prompt||''));
    if(!text)return;
    try{await navigator.clipboard.writeText(text);toast(kind==='id'?'任务 ID 已复制':kind==='polished'?'润色后的提示词已复制':'提示词已复制');}
    catch(error){c.adapter.report(error);}
  }
  function mount(c,showLog){
    const a=c.adapter;if(c.generation&&typeof StudioGeneration!=='undefined')StudioGeneration.close(c.generation);
    c.el.innerHTML=detailsHTML(c.job,a);hydrateIcons(c.el);StudioProgress.hydrate(c.el);
    c.el.querySelector('[data-task-refresh]').onclick=e=>reload(c,e.currentTarget).catch(a.report);
    c.el.querySelectorAll('[data-task-jump]').forEach(b=>b.onclick=()=>jump(c,b.dataset.taskJump));
    c.el.querySelectorAll('[data-task-copy]').forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();copyField(c,b.dataset.taskCopy);});
    c.el.querySelectorAll('[data-task-ref]').forEach(b=>b.onclick=()=>{
      const ids=(c.job.references?.length?c.job.references.map(r=>r.id):c.job.refs)||[b.dataset.taskRef];
      if(typeof openViewer==='function')openViewer(b.dataset.taskRef,null,{reference:true,ids});
    });
    if(typeof StudioGeneration!=='undefined')c.generation=StudioGeneration.mount(c.el.querySelector('[data-generation-workspace]'),c.job,a,{hideFinalPreview:!!(c.job.outputs?.length)});
    readLog(c);c.el.querySelector('[data-log-refresh]').onclick=e=>readLog(c,e.currentTarget);
    if(showLog)requestAnimationFrame(()=>jump(c,'task-logs'));
    if(typeof StudioUpscalePrompts!=='undefined'&&c.job.options.stitch)StudioUpscalePrompts.mountTask(c.el.querySelector('[data-task-prompts]'),c.job,a.api);
  }
  async function fetchJob(c){const j=await c.adapter.api('/api/jobs/'+c.id);return j.options?.stitch?c.adapter.api('/api/upscale/jobs/'+c.id):j;}
  async function reload(c,button=null){
    if(!alive(c))return;
    return StudioFeedback.run('task-refresh:'+c.id,button||c.el.querySelector('[data-task-refresh]'),async()=>{
      const job=await fetchJob(c);if(!alive(c))return;
      c.job=job;c.adapter.accept(job);const position=c.el.querySelector('.scroll')?.scrollTop||0;mount(c,false);c.el.querySelector('.scroll').scrollTop=position;
    });
  }
  async function open(id,adapter,{showLog=false}={}){
    if(current&&alive(current)&&current.id===id){if(showLog)jump(current,'task-logs');return current.el;}
    const previous=current,c={id,adapter,job:null,el:null,logPending:false,lastLog:0};
    const el=openScreen(`${header('')}<div class="scroll"><p class="boot-state"><span class="spin"></span>正在读取任务…</p></div>`,{cls:'task-workspace task-details-workspace',onClose:()=>{if(c.generation&&typeof StudioGeneration!=='undefined')StudioGeneration.close(c.generation);if(current===c)current=previous&&alive(previous)?previous:null;}});
    c.el=el;el.dataset.taskId=id;current=c;
    try{const j=await fetchJob(c);if(!alive(c))return;c.job=j;adapter.accept(j);mount(c,showLog);}
    catch(error){if(alive(c)){$('.scroll',el).innerHTML=`<p class="form-err">${esc(error.message)}</p><button class="secondary" data-task-retry>重新读取</button>`;$('[data-task-retry]',el).onclick=e=>reload(c,e.currentTarget).catch(adapter.report);}}
    return el;
  }
  function update(){
    const c=current;if(!c?.job||!alive(c))return;const latest=c.adapter.latest(c.id);if(!latest)return;
    const previous=c.job.status;c.job={...c.job,...latest,options:{...c.job.options,...latest.options}};
    if(typeof StudioGeneration!=='undefined')StudioGeneration.update(c.el.querySelector('[data-generation-workspace]'),c.job);
    const holder=c.el.querySelector('[data-task-status]');if(holder)holder.innerHTML=status(c.job);
    const board=c.el.querySelector('[data-task-board]');if(board){setHTML(board,progressHTML(c.job,c.adapter));StudioProgress.hydrate(board);}
    if(previous!==c.job.status){reload(c).catch(c.adapter.report);return;}
    if(['queued','running','retrying'].includes(c.job.status)&&Date.now()-c.lastLog>8000)readLog(c);
  }
  return {open,update};
})();
