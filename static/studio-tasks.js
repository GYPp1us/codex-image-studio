"use strict";
/* One task, one detail screen. Recovery tools share one inspector. */
const StudioTasks=(()=>{
  let current=null;
  const alive=c=>c.el?.isConnected&&c.el.style.pointerEvents!=='none';
  const active=j=>['queued','running','retrying'].includes(j.status);
  const header=(sub='')=>`<header class="top scr-top task-folio-header"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon('back')}</button><div class="ct"><h1>任务详情</h1>${sub?`<span>${esc(sub)}</span>`:''}</div><button class="icon-btn" data-task-refresh aria-label="刷新任务">${icon('refresh',19)}</button></header>`;
  const status=j=>`<span class="task-status" data-state="${esc(j.status)}">${esc(({succeeded:'已完成',failed:'失败',cancelled:'已取消',queued:'排队中',running:'进行中',retrying:'重试中'})[j.status]||j.status||'状态未知')}</span>`;
  const taskKind=o=>o.stitch?'渐进超分':o.regions||o.region?'局部重绘':o.quick_edit?'速改':'图像生成';
  function rawPrompt(j){return j.options?.stitch?(j.options.upscale_requirements||j.options.upscale_injection||''):(j.prompt||'');}
  function progressHTML(j,a){
    const t=a.task(j),steps=j.progress?.steps||[],label=j.progress?.label;
    const caption=active(j)&&label&&!steps.some(s=>s.state==='running'&&s.label===label)?`<p class="task-stage-caption">${esc(label)}</p>`:'';
    if(t.up)return caption+StudioProgress.html(t,{all:true,key:'task-detail'});
    if(!['queued','running','retrying','failed'].includes(j.status))return '';
    return caption+`<ol class="task-stage-list">${steps.map(s=>`<li data-state="${esc(s.state||'pending')}"${s.state==='running'?' aria-current="step"':''}><span></span>${esc(s.label||s.key||'')}</li>`).join('')}</ol>`;
  }
  function errorHTML(message){
    if(!message)return '';
    return message.length>140?`<div class="task-error"><p class="task-error-summary">${esc(message)}</p><details><summary>查看完整错误</summary><pre>${esc(message)}</pre></details></div>`:`<p class="task-error">${esc(message)}</p>`;
  }
  function primaryImageCall(j){
    if(j?.generation?.kind==='image')return j.generation;
    return j?.generation_calls?.items?.find(call=>call.kind==='image')||null;
  }
  function quickAuditBadges(j,a){
    const call=primaryImageCall(j);
    const channel=a.imageChannelSummary?.(j.options)||j.options?.generation?.api?.name||(j.options?.generation?.image_backend?.source==='api'?'第三方 API':j.options?.generation?'ChatGPT 订阅':'');
    const pills=[];
    if(channel)pills.push(`<span class="task-badge">${esc(channel)}</span>`);
    if(call){
      const quality=call.provider_reported?.quality;
      if(quality&&!qualityMismatch(j))pills.push(`<span class="task-badge">回显质量 ${esc(quality)}</span>`);
    }
    pills.push(`<span data-task-status>${status(j)}</span>`);
    return pills.join('');
  }
  function qualityChanged(call){
    const requested=call?.requested?.quality,reported=call?.provider_reported?.quality;
    return !!requested&&requested!=='auto'&&!!reported&&String(requested)!==String(reported);
  }
  function qualityMismatch(j){
    const primary=primaryImageCall(j),start=j.attempts?.at(-1)?.started;
    const at=primary?.created??primary?.updated;
    if(qualityChanged(primary)&&(!start||at==null||at>=start))return primary;
    // A later successful tile must not hide a mismatch on another tile.
    // Without an attempt boundary we cannot attribute older calls to this result.
    if(!start)return null;
    return j.generation_calls?.items?.find(call=>call.kind==='image'&&call.id!==primary?.id&&
      call.status==='succeeded'&&call.created>=start&&qualityChanged(call));
  }
  function qualityNotice(j){
    const call=qualityMismatch(j);
    if(!call)return '';
    const rq=call.requested.quality,pq=call.provider_reported.quality;
    return `<button type="button" class="task-quality-note" data-task-jump="task-calls" data-task-call="${esc(call.id||'')}">${icon('info',16)}<span>图片质量：请求 <b>${esc(rq)}</b>，回显 <b>${esc(pq)}</b></span><span class="task-note-link">查看回显 ${icon('chevr',13)}</span></button>`;
  }
  function gallery(j,selected){
    const items=j.outputs||[],index=Math.max(0,items.findIndex(im=>im.id===selected)),im=items[index];
    if(!im)return '';
    const number=i=>String(i+1).padStart(2,'0'),label=i=>items.length>1?`作品 ${number(i)} / ${number(items.length-1)}`:'最终作品';
    const dim=im.width&&im.height?`${esc(im.width)} × ${esc(im.height)}`:'';
    return `<div class="task-gallery"><button type="button" class="task-plate" data-act="img" data-id="${esc(im.id)}" data-list="batch:${esc(j.batch_id)}" aria-label="查看作品：${label(index)} ${dim}"><img src="${esc(im.preview||im.thumbnail||im.url)}" alt="${esc(im.name||label(index))}"><span class="task-caption"><b>${label(index)}</b>${dim?`<span>${dim} px</span>`:''}<span class="task-plate-open">${icon('expand',15)}查看作品</span></span></button>
      ${items.length>1?`<div class="task-filmstrip" role="group" aria-label="选择预览作品">${items.map((item,i)=>`<button type="button" data-task-output="${esc(item.id)}" aria-pressed="${i===index}" aria-label="预览作品 ${i+1}"><img src="${esc(item.thumbnail||item.preview||item.url)}" loading="lazy" alt=""><span>${number(i)}</span></button>`).join('')}</div>`:''}</div>`;
  }
  function overview(j,a,selected){
    const stopped=['failed','cancelled'].includes(j.status),upscale=!!j.options.stitch;
    const title=({failed:'任务未完成',cancelled:'任务已取消',queued:'执行进度',retrying:'执行进度',running:'执行进度'})[j.status]||(upscale?'超分结果':'生成结果');
    const ambiguous=j.generation?.ambiguous===true;
    return `<section class="task-section task-overview" id="task-overview" aria-labelledby="task-result-title">
      <div class="task-overview-head"><h2 tabindex="-1" id="task-result-title">${title}</h2><div class="task-overview-badges">${quickAuditBadges(j,a)}</div></div>
      ${errorHTML(j.error)}${stopped&&ambiguous?'<p class="task-uncertain">上游是否完成尚未确认。重新执行前，请先核对调用记录。</p>':''}
      ${stopped?`<div class="task-recovery-actions"><button type="button" class="secondary task-recovery-entry" data-act="${upscale?'failure-job':'retry-job'}" data-id="${esc(j.id)}">${icon(upscale?'grid':'refresh',16)}${upscale?'查看检查点与恢复':'重新执行任务'}</button><button type="button" class="task-text-action" data-task-jump="task-calls"${j.generation?.id?` data-task-call="${esc(j.generation.id)}"`:''}>查看调用记录 ${icon('chevr',14)}</button></div>`:''}
      <div data-task-board>${progressHTML(j,a)}</div><div data-task-live></div>
      <div data-task-gallery>${gallery(j,selected)}</div>
      ${!j.outputs?.length&&j.status==='succeeded'?'<p class="task-no-result">没有可查看的最终作品。</p>':''}
      <div data-task-quality>${qualityNotice(j)}</div>
    </section>`;
  }
  function inputs(j,a){
    const o=j.options,upscale=!!o.stitch,prompt=rawPrompt(j);
    const refs=j.references?.length?j.references:(Array.isArray(j.refs)?j.refs:[]).map(id=>a.asset(id)).filter(Boolean);
    const channel=a.imageChannelSummary?.(o)||o.generation?.api?.name||(o.generation?.image_backend?.source==='api'?'第三方 API':o.generation?'ChatGPT 订阅':'');
    const ratio=a.labelRatio?a.labelRatio(o.ratio):o.ratio,size=a.labelSize?a.labelSize(o.size):o.size;
    const spec=[ratio,size&&String(size).replace(/(\d)[x×](\d)/,'$1 × $2'),o.transparent&&'透明背景'].filter(Boolean).join(' · ');
    const model=(a.textModelUsed?a.textModelUsed(j,primaryImageCall(j)):true)&&(a.textModelSummary?a.textModelSummary(j):[a.modelName(j.model),j.effort].filter(Boolean).join(' · '));
    const folder=j.folder_name||a.folderName?.(o.folder_id||j.collection_id);
    const rows=[
      ['图片渠道',channel],
      [upscale?'超分倍率':'生图规格',upscale?o.stitch+'×':spec],
      ['文本模型',model],
      ['归入',folder],
    ].filter(([,v])=>v);
    return `<section class="task-section task-inputs" id="task-prompt" aria-labelledby="task-input-title"><h2 tabindex="-1" id="task-input-title">创作输入</h2>
      <div class="task-prompt-head"><h3>${upscale?'任务统一要求':'原始提示词'}</h3>${prompt?`<button type="button" class="task-text-action" data-task-copy="raw">${icon('copy',14)}复制</button>`:''}</div>
      <div class="task-original">${esc(prompt||(upscale?'按原图保真增强':'未填写提示词'))}</div>
      ${j.polished_prompt?`<details class="task-fold" data-task-disclosure="polished"><summary>${icon('chevr',14)}润色后的提示词</summary><div class="task-polished"><div class="prompt-box">${esc(j.polished_prompt)}</div><button type="button" class="task-text-action" data-task-copy="polished">${icon('copy',14)}复制润色稿</button></div></details>`:''}
      ${refs.length?`<div class="task-refs-block"><h3>参考图 <span>${refs.length} 张</span></h3><div class="info-refs">${refs.map(r=>`<button type="button" class="info-ref-thumb" data-task-ref="${esc(r.id)}" aria-label="预览参考图 ${esc(r.name||'')}"><img src="${esc(r.thumbnail||r.thumb||r.url)}" alt=""></button>`).join('')}</div></div>`:''}
      ${rows.length?`<div class="task-input-settings"><h3>提交设置</h3><dl class="task-facts">${rows.map(([k,v])=>`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>`:''}
      ${upscale?'<div class="task-up-prompts" data-task-prompts></div>':''}</section>`;
  }
  function records(j,a){
    const o=j.options,upscale=!!o.stitch,plan=j.upscale_plan,source=j.source_image||a.asset(o.source_asset_id);
    const stage=plan?.stages?.find(s=>s.status==='running'||s.status==='failed')||plan?.stages?.at(-1);
    const preview=stage?.layout_url||stage?.preview_url||source?.preview||source?.thumbnail||source?.url;
    const total=j.generation_calls?.total;
    const recordSummary=(ic,label,meta='')=>`<span class="task-record-icon">${icon(ic,17)}</span><b>${label}</b>${meta?`<small>${esc(meta)}</small>`:''}${icon('chevd',15)}`;
    return `<section class="task-section task-records" id="task-records" aria-labelledby="task-record-title"><h2 tabindex="-1" id="task-record-title">执行记录</h2>
      <details class="task-record" data-task-disclosure="calls" id="task-calls"><summary>${recordSummary('sliders','调用参数',Number.isInteger(total)?`${total} 次调用`:'请求与回显')}</summary><div class="generation-workspace task-record-body" data-generation-workspace></div></details>
      <details class="task-record" data-task-disclosure="logs" id="task-logs" data-task-log><summary>${recordSummary('list','执行日志')}</summary><div class="task-record-body"><div class="task-log-tools"><button type="button" class="task-text-action" data-log-refresh>${icon('refresh',14)}刷新日志</button></div><pre class="prompt-box task-log" data-log-content tabindex="0">正在读取日志…</pre><details class="task-disclosure"><summary>原始 JSONL</summary><pre class="prompt-box task-log" data-log-raw tabindex="0"></pre></details></div></details>
      ${upscale&&j.status==='succeeded'&&plan?.stages?.some(s=>s.diagnostic_available)?`<details class="task-record" data-task-disclosure="repair"><summary>${recordSummary('grid','局部修复')}</summary><div class="task-record-body">${StudioTilePlans.repairEntries(j.id,plan.stages)}</div></details>`:''}
      ${upscale&&!['failed','cancelled'].includes(j.status)?`<details class="task-record" id="task-plan" data-task-disclosure="plan"><summary>${recordSummary('layers','尺寸、切法与预算')}</summary><div class="task-record-body">${preview?`<img class="up-check-image" src="${esc(preview)}" alt="本级输入与切图方案">`:''}${a.planHTML(source,o.stitch+'×',plan)}<p class="note">已调用 ${a.budget(plan?.calls)} · 缓存 ${a.bytes(j.cache_bytes||0)}</p></div></details>`:''}
      <div class="task-identifiers"><span>任务 ID <code>${esc(j.id)}</code></span><button type="button" class="task-text-action" data-task-copy="id" aria-label="复制任务 ID">${icon('copy',14)}</button>${j.attempt!=null?`<span class="task-attempt">执行尝试 ${esc(j.attempt)}${j.max_attempts?' / '+esc(j.max_attempts):''}</span>`:''}</div></section>`;
  }
  function detailsHTML(j,a,selected){
    return `${header([taskKind(j.options),j.created!=null?fmtTime(j.created*1000):''].filter(Boolean).join(' · '))}<nav class="task-jumpbar" aria-label="跳到任务详情分区"><div class="task-jumpbar-inner"><button type="button" data-task-jump="task-overview">结果与进度</button><button type="button" data-task-jump="task-prompt">创作输入</button><button type="button" data-task-jump="task-records">执行记录</button></div></nav>
      <div class="scroll task-work-scroll"><main class="task-sheet">${overview(j,a,selected)}${inputs(j,a)}${records(j,a)}</main></div>`;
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
    if(!alive(c)||c.logPending||!c.el.querySelector('[data-task-log]')?.open)return;
    c.logPending=true;c.lastLog=Date.now();
    try{await StudioFeedback.run('task-log:'+c.id,button||c.el.querySelector('[data-log-refresh]'),async()=>{
      const log=await c.adapter.api(`/api/jobs/${c.id}/log`);if(!alive(c))return;
      c.logLoaded=true;const raw=String(log.text||'');c.el.querySelector('[data-log-raw]').textContent=raw;
      c.el.querySelector('[data-log-content]').textContent=raw.trim()?raw.split('\n').map(formatLogLine).join('\n'):'暂无日志';
    });}catch(error){
      if(!alive(c))return;
      const missing=error?.status===404||/not found|不存在/i.test(String(error?.message||''));
      c.logLoaded=missing&&!active(c.job);
      c.el.querySelector('[data-log-content]').textContent=missing?'本次任务未产生独立 CLI 日志。可展开「调用参数」查看请求与回显。':error.message;
    }finally{c.logPending=false;}
  }
  function jump(c,target){
    const section=c.el.querySelector('#'+target);if(!section)return;
    if(section.tagName==='DETAILS'){
      section.open=true;section.querySelector('summary')?.focus({preventScroll:true});
      if(target==='task-logs'&&!c.logLoaded)readLog(c);
    }else section.querySelector('h2')?.focus({preventScroll:true});
    section.scrollIntoView?.({block:'start',behavior:RM?'auto':'smooth'});
  }
  async function copyField(c,kind){
    const j=c.job;if(!j)return;
    const text=kind==='id'?j.id:kind==='polished'?(j.polished_prompt||''):rawPrompt(j);
    if(!text)return;
    try{await navigator.clipboard.writeText(text);toast(kind==='id'?'任务 ID 已复制':kind==='polished'?'润色后的提示词已复制':'提示词已复制');}
    catch(error){c.adapter.report(error);}
  }
  function mount(c,showLog){
    const selected=c.generation?.selected;
    const a=c.adapter,opened=Array.from(c.el.querySelectorAll('[data-task-disclosure]')).filter(d=>d.open).map(d=>d.dataset.taskDisclosure);
    if(c.generation&&typeof StudioGeneration!=='undefined')StudioGeneration.close(c.generation);
    c.logLoaded=false;c.el.innerHTML=detailsHTML(c.job,a,c.selectedOutput);hydrateIcons(c.el);StudioProgress.hydrate(c.el);
    c.el.querySelector('[data-task-refresh]').onclick=e=>reload(c,e.currentTarget).catch(a.report);
    c.el.querySelectorAll('.task-jumpbar button').forEach(b=>b.onclick=()=>jump(c,b.dataset.taskJump));
    c.el.querySelector('#task-overview').onclick=e=>{
      const b=e.target.closest('button');if(!b)return;
      if(b.dataset.taskJump){
        if(b.dataset.taskCall)c.generation?.selectCall(b.dataset.taskCall);
        jump(c,b.dataset.taskJump);
      }
      if(b.dataset.taskOutput){
        c.selectedOutput=b.dataset.taskOutput;const holder=c.el.querySelector('[data-task-gallery]');
        const left=holder.querySelector('.task-filmstrip').scrollLeft;holder.innerHTML=gallery(c.job,c.selectedOutput);
        holder.querySelector('.task-filmstrip').scrollLeft=left;holder.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
      }
    };
    c.el.querySelectorAll('[data-task-copy]').forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();copyField(c,b.dataset.taskCopy);});
    c.el.querySelectorAll('[data-task-ref]').forEach(b=>b.onclick=()=>{
      const ids=(c.job.references?.length?c.job.references.map(r=>r.id):c.job.refs)||[b.dataset.taskRef];
      if(typeof openViewer==='function')openViewer(b.dataset.taskRef,null,{reference:true,ids});
    });
    if(typeof StudioGeneration!=='undefined')c.generation=StudioGeneration.mount(c.el.querySelector('[data-generation-workspace]'),c.job,a,{hideFinalPreview:!!c.job.outputs?.length,liveHost:c.el.querySelector('[data-task-live]')});
    if(selected)c.generation?.selectCall(selected);
    const log=c.el.querySelector('[data-task-log]');
    log.addEventListener('toggle',()=>{if(log.open&&!c.logLoaded)readLog(c);});
    c.el.querySelector('[data-log-refresh]').onclick=e=>readLog(c,e.currentTarget);
    for(const d of c.el.querySelectorAll('[data-task-disclosure]'))if(opened.includes(d.dataset.taskDisclosure))d.open=true;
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
    const holder=c.el.querySelector('.task-overview-badges');if(holder)setHTML(holder,quickAuditBadges(c.job,c.adapter));
    const quality=c.el.querySelector('[data-task-quality]');if(quality)setHTML(quality,qualityNotice(c.job));
    const board=c.el.querySelector('[data-task-board]');if(board){setHTML(board,progressHTML(c.job,c.adapter));StudioProgress.hydrate(board);}
    if(previous!==c.job.status){reload(c).catch(c.adapter.report);return;}
    if(active(c.job)&&c.el.querySelector('[data-task-log]')?.open&&Date.now()-c.lastLog>8000)readLog(c);
  }
  return {open,update};
})();
