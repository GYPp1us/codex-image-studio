"use strict";
/* Real service adapter for the PR #1 interface. UI state is never a scheduler. */
const StudioService=(()=>{
  let sessionEpoch=0,syncVersion=0,syncFlight=null,bootVersion=0,bootFlight=null,wakeQueued=false,wakeVersion=0,catalogReady=false,hasPainted=false,slept=false;
  const requests=new Set(),detailReads=new Map(),auxReads=new Map(),auxReady=new Set();
  let assetsAttempted=false;
  let csrf='',authenticated=false,authState=null,config={},account={},setup={},prefs={},models=[],polling=null,saveQueue=Promise.resolve(),draftTimer,installPrompt;
  const assets=new Map(),jobs=new Map(),batchMap=new Map(),plans=new Map(),planPending=new Map(),details=new Map(),collectionPages=new Map();
  const workPages=new Map(),composerRequests=new Map(),composerChecks=new Map();
  let templateFlight,templateLoaded=false,pendingGeneration=null;
  const network=typeof createConnection==='function'?createConnection({
    async probe(signal){
      const response=await fetch('/api/health',{signal,cache:'no-store',redirect:'error',credentials:'same-origin'});
      if(!response.ok)throw new Error('探测失败');
      return response.json();
    },
    async resync(){
      if(!authenticated||document.hidden||stopped)return;
      cancelReads();
      const view=globalThis.StudioFolders?.resume();
      const queue=sync();
      schedule();
      reconcileSubmission().catch(report);
      await Promise.all([view,queue]);
    },
    paint(value){S.network=value;S.offline=value.phase==='retrying';if(hasPainted)updateChrome();}
  }):null;
  function syncFailed(){if(network){network.check(false);return;}S.offline=true;updateChrome();}
  function acceptTemplates(ts){
    S.templates=ts.map(t=>({id:t.id,name:t.title,text:t.text,ratio:labelRatio(t.options.ratio||'auto'),refs:t.refs.length,referenceIds:t.refs,options:t.options,raw:t}));
    ts.forEach(t=>t.references.forEach(a=>rememberAsset(a)));
  }
  async function fetchTemplate(id){
    const t=await read('/api/templates/'+encodeURIComponent(id));const mapped={id:t.id,name:t.title,text:t.text,ratio:labelRatio(t.options.ratio||'auto'),refs:t.refs.length,referenceIds:t.refs,options:t.options,raw:t};
    S.templates=S.templates.filter(v=>v.id!==id).concat(mapped);t.references.forEach(a=>rememberAsset(a));return mapped;
  }
  function ensureTemplates(force=false){
    if(templateFlight)return templateFlight;
    if(templateLoaded&&!force)return Promise.resolve();
    const epoch=sessionEpoch;
    const task=read('/api/templates').then(ts=>{if(epoch===sessionEpoch&&authenticated){acceptTemplates(ts);templateLoaded=true;if(S.tab==='templates')refresh();}})
      .finally(()=>{if(templateFlight===task)templateFlight=null;});
    templateFlight=task;return task;
  }
  async function reconcileSubmission(){
    const pending=pendingGeneration;
    const checks=[...composerRequests].filter(([,entry])=>entry.uncertain&&entry.id)
      .map(([mode,entry])=>recoverComposerReceipt(mode,entry));
    if(pending)checks.push(recoverReceipt(pending.id,result=>{
      if(pendingGeneration!==pending)return;
      pendingGeneration=null;
      toast('已找回提交的生成任务',{action:'查看',run:()=>goBatch(result.batch_id)});
    }));
    await Promise.all(checks);
  }
  async function recoverReceipt(id,accept){
    try{
      const result=await read('/api/jobs/receipts/'+encodeURIComponent(id));
      if(isQueueReceipt(result))accept(result);
    }catch(error){if(error.status!==404&&error.name!=='AbortError')throw error;}
  }
  const trashRefresh=new WeakMap();
  const fieldWrites=new Map(),fieldStatus=new WeakMap();
  const workState=tab=>{if(!workPages.has(tab))workPages.set(tab,{ids:[],offset:0,total:0,ready:false,loading:false,error:false});return workPages.get(tab);};
  const workItems=tab=>workState(tab).ids.map(id=>assets.get(id)).filter(a=>a&&!a.deleted&&(tab==='favorites'?a.fav:a.kind==='reference'));
  async function loadWorks(tab,more=false){
    if(!['references','favorites'].includes(tab))return;const page=workState(tab);if(page.loading)return;const epoch=sessionEpoch,offset=more?page.offset:0;page.loading=true;page.error=false;
    if(S.tab==='works'&&!S.coll&&S.worksTab===tab)refresh();
    try{
      const d=await api(`/api/assets?kind=${tab==='references'?'reference':'all'}${tab==='favorites'?'&favorite=true':''}&limit=80&offset=${offset}`);
      if(epoch!==sessionEpoch)return;
      d.items.forEach(a=>rememberAsset(a));
      const ids=d.items.map(a=>a.id);
      const keepLoaded=!more&&page.total===d.total&&page.offset>ids.length&&ids.every((id,i)=>page.ids[i]===id);
      if(!keepLoaded){page.ids=[...new Set(more?[...page.ids,...ids]:ids)];page.offset=offset+ids.length;}
      page.total=d.total;page.ready=true;projectImages();
    }
    catch(error){page.error=true;throw error;}finally{page.loading=false;if(epoch===sessionEpoch&&S.tab==='works'&&!S.coll&&S.worksTab===tab&&!V.open)refresh();}
  }
  let batchOffset=0,batchTotal=0,historyRevision=null,stopped=false,firstSync=true,lastActive=new Set();
  const factor=v=>Number(String(v).replace('×',''))||0,ratio=v=>v==='自动'?'auto':v,size=v=>({'自动':'auto','1K':'1024','2K':'2048','4K':'4096'}[v]||v);
  const labelRatio=v=>v==='auto'?'自动':v,labelSize=v=>({auto:'自动',1024:'1K',2048:'2K',4096:'4K'}[v]||v);
  const bytes=n=>n>=1073741824?(n/1073741824).toFixed(2)+' GB':n>=1048576?(n/1048576).toFixed(1)+' MB':Math.round((n||0)/1024)+' KB';
  const state=s=>({succeeded:'done',retrying:'queued'}[s]||s);
  const active=j=>['queued','running','retrying'].includes(j.status);
  function report(error){if(error?.name==='AbortError')return;console.error(error);toast(error?.message||'操作失败，请重试',{ms:6000});}
  function uploadRequest(path,{method,body,headers,signal},progress){
    return new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest();let sent=0,received=0,finished=false;
      const clean=()=>{signal.removeEventListener('abort',cancel);xhr.onload=xhr.onerror=xhr.onabort=xhr.onreadystatechange=xhr.onprogress=null;xhr.upload.onprogress=null;};
      const settle=(error,value)=>{if(finished)return;finished=true;clean();error?reject(error):resolve(value);};
      const cancel=()=>{xhr.abort();const error=new Error('请求已取消');error.name='AbortError';settle(error);};
      xhr.open(method,path);xhr.withCredentials=true;headers.forEach((value,key)=>xhr.setRequestHeader(key,value));
      xhr.upload.onprogress=event=>{if(event.loaded>sent){sent=event.loaded;progress();}};
      xhr.onprogress=event=>{if(event.loaded>received){received=event.loaded;progress();}};
      xhr.onreadystatechange=()=>{if(xhr.readyState===2)progress();};
      xhr.onload=()=>{let data;try{data=JSON.parse(xhr.responseText);}catch{settle(new Error(`服务器返回异常（${xhr.status}）`));return;}settle(null,{response:{ok:xhr.status>=200&&xhr.status<300,status:xhr.status},data});};
      xhr.onerror=()=>{const error=new Error('上传连接中断，提交状态待确认；请刷新列表核对后再操作');error.uncertain=true;settle(error);};
      xhr.onabort=()=>{const error=new Error('请求已取消');error.name='AbortError';settle(error);};
      signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();else try{xhr.send(body);}catch(error){settle(error);}
    });
  }
  async function api(path,options={}){
    const {background=false,timeout,...requestOptions}=options;
    const epoch=sessionEpoch,headers=new Headers(options.headers||{});if(csrf)headers.set('X-CSRF-Token',csrf);
    let body=options.body;if(body&&!(body instanceof FormData)){headers.set('Content-Type','application/json');body=JSON.stringify(body);}
    const method=(options.method||'GET').toUpperCase(),controller=new AbortController(),external=options.signal;
    const aborted=()=>{const error=new Error('请求已取消');error.name='AbortError';return error;};
    if(external?.aborted||background&&method==='GET'&&document.hidden)throw aborted();
    let rejectDeadline,timer;const entry={method,background,cancel:()=>{controller.abort();rejectDeadline(aborted());}};
    const interrupt=new Promise((_,reject)=>{rejectDeadline=reject;});
    const cancel=()=>entry.cancel();external?.addEventListener('abort',cancel,{once:true});requests.add(entry);
    const duration=timeout??(method!=='GET'?45000:/^\/api\/(setup\/status|storage)(?:\?|$)/.test(path)?30000:15000);
    const armDeadline=()=>{clearTimeout(timer);timer=setTimeout(()=>{const error=new Error(method==='GET'?'网络长时间无响应，请重试':'请求长时间无进展，提交状态待确认；请刷新列表核对后再操作');error.name='TimeoutError';error.uncertain=method!=='GET';rejectDeadline(error);controller.abort();},duration);};armDeadline();
    let response,data;
    try{({response,data}=await Promise.race([interrupt,body instanceof FormData&&typeof XMLHttpRequest==='function'?uploadRequest(path,{method,body,headers,signal:controller.signal},armDeadline):(async()=>{const response=await fetch(path,{...requestOptions,signal:controller.signal,body,headers,credentials:'same-origin',cache:'no-store'});let data;try{data=await response.json();}catch(error){if(controller.signal.aborted)throw error;const malformed=new Error(`服务器返回异常（${response.status}）`);if(!response.ok)malformed.status=response.status;throw malformed;}return {response,data};})()]));}
    finally{clearTimeout(timer);requests.delete(entry);external?.removeEventListener('abort',cancel);}
    if(epoch!==sessionEpoch){const error=new Error("会话已变化");error.name="AbortError";throw error;}
    if(!response.ok){if(response.status===401&&authenticated){authenticated=false;clearTimeout(polling);login();}
      const detail=data?.detail,message=Array.isArray(detail)?detail.map(x=>x?.msg).filter(Boolean).join('；'):detail;
      const error=new Error(message||`请求失败（${response.status}）`);error.status=response.status;
      if(Array.isArray(detail))error.field=detail.find(item=>item?.loc?.[0]==='body')?.loc?.[1];
      throw error;}
    if(data.csrf)csrf=data.csrf;
    if(method==='GET'&&/^\/api\/(state\?|batches\?|library\?)/.test(path))network?.good();
    return data;
  }
  const read=(path,options={})=>api(path,{...options,background:true});
  const readState=()=>read('/api/state?compact=1');
  function cancelReads(){syncVersion++;syncFlight=null;for(const request of [...requests])if(request.method==='GET'&&request.background)request.cancel();detailReads.clear();auxReads.clear();}
  const post=(path,body={})=>api(path,{method:'POST',body});
  function bindPendingForm(form,key,send){
    const button=$('button[type="submit"]',form)||$('button',form);button.dataset.pendingKey=key;StudioFeedback.hydrate(form);
    form.onsubmit=event=>{
      event.preventDefault();if(StudioFeedback.busy(key))return;
      const values=Object.fromEntries(new FormData(form)),error=$('.form-err',form);if(error)error.textContent='';
      return StudioFeedback.run(key,button,()=>send(values)).catch(failure=>{if(error&&form.isConnected)error.textContent=failure.message;else report(failure);});
    };
  }
  function closeOwnedSheet(layer,revision){
    return traverseHistory(()=>layer?.isConnected&&layer.dataset.revision===revision&&layers.at(-1)?.surface===layer?1:0);
  }
  function rememberAsset(a,origin){if(!a)return null;const previous=assets.get(a.id)||{};
    const j=origin||jobs.get(a.job_id),cid=a.folder_id||previous.folder_id||j?.collection_id||previous.coll;
    const mapped={...previous,...a,w:a.width,h:a.height,fav:!!a.favorite,created:a.created*1000,coll:cid,
      batch:j?.batch_id||previous.batch,prompt:j?.prompt||previous.prompt||'',ratio:actualRatio(a.width,a.height),
      src:j?.options?.source_asset_id,badge:a.operation==='quick-edit'?'速改':j?.options?.stitch?j.options.stitch+'×':j?.options?.regions?'重绘×'+j.options.regions.length:j?.options?.region?'重绘':undefined};
    assets.set(a.id,mapped);return mapped;
  }
  function actualRatio(w,h){const gcd=(a,b)=>b?gcd(b,a%b):a,g=gcd(w,h)||1;return `${w/g}:${h/g}`;}
  function rememberJob(j){jobs.set(j.id,{...jobs.get(j.id),...j});for(const a of j.references||[])rememberAsset(a);for(const a of j.outputs||[])rememberAsset(a,j);}
  function projectImages(){S.images=[...assets.values()].filter(a=>!a.deleted&&a.kind==='generated'&&!jobs.get(a.job_id)?.options.system_probe).sort((a,b)=>b.created-a.created);S.library=[...assets.values()].filter(a=>!a.deleted&&a.kind==='reference').sort((a,b)=>b.created-a.created);}
  function upModel(j){const p=j.upscale_plan||details.get(j.id)?.upscale_plan,source=j.source_image||details.get(j.id)?.source_image;
    if(source?.id)rememberAsset(source);
    if(!p?.stages?.length)return null;
    const stages=p.stages.map(s=>{const history=j.progress?.timeline?.find(level=>level.index===s.index)||s.progress,children=history?.tiles?.length?history.tiles:(j.progress?.level===s.index?j.progress.children:[])||[];return {from:s.input_size,to:s.output_size,grid:[s.columns,s.rows],phase:s.status==='succeeded'?'done':history?.status==='failed'?'failed':s.status==='running'?'tiles':'pending',
      tiles:(children.length?children:Array.from({length:s.tile_count},(_,i)=>({index:i+1}))).map((t,i)=>({i:(t.index??i+1)-1,state:s.status==='succeeded'?'done':state(t.state||'queued'),stage:Math.max(0,['sending','thinking','generating','receiving'].indexOf(t.stage)),reason:t.label||'',checkpoint:!!t.checkpoint})),raw:s};});
    let cur=p.stages.findIndex(s=>s.status==='failed'||s.status==='running');if(cur<0)cur=p.stages.findIndex(s=>s.status!=='succeeded');if(cur<0)cur=stages.length-1;
    return {factor:j.options.stitch+'×',levels:stages,cur,injection:j.options.upscale_injection||'',src:source?.id||j.options.source_asset_id,plan:{},raw:p};
  }
  function task(j){const p=j.progress||{},t={id:j.id,status:state(j.status),stage:({polishing:0,sending:0,dispatching:1,thinking:1,generating:2,receiving:3,saving:3})[p.stage||j.stage]??0,err:j.error,attempt:j.attempt,img:j.outputs?.[0]?.id,raw:j};
    t.waitingForSlot=p.stage==='call_wait';
    if(j.options.stitch)t.up=upModel(j);
    if(j.options.regions)t.multi={src:j.options.source_asset_id,phase:p.label?.includes('合成')?'merge':t.status==='done'?'done':'parts',parts:j.options.regions.map((r,i)=>{const a=p.regions?.find(x=>x.index===i)||{};return {i,text:r.prompt,state:state(a.status||'queued'),stage:(({sending:0,dispatching:1,thinking:1,generating:2,receiving:3,saving:3})[a.stage]??0)};})};return t;
  }
  function projectBatches(){S.batches=[...batchMap.values()].sort((a,b)=>b.created-a.created).filter(b=>!b.jobs.every(j=>j.options.system_probe)).map(b=>{
    const js=b.jobs.map(j=>jobs.get(j.id)||j),j=js[0],o=j.options,kind=js.every(j=>j.options.stitch)?'upscale':o.regions||o.region?'redraw':o.quick_edit?'quick':'image';
    return {id:b.id,prompt:j.prompt,created:j.created*1000,coll:j.collection_id,ratio:labelRatio(o.ratio),kind,tasks:js.map(task),src:o.source_asset_id};});
  }
  function mapSettings(data){prefs=data;const d=data.defaults,q=data.quick,u=data.upscale;
    StudioUpscalePrompts.configure(data);
    for(const [k,v] of Object.entries({call:data.default_image_prompt||data.default_call_prompt,polish:data.default_polish_text_prompt||data.default_polish_prompt,tile:data.default_stitch_prompt}))DEFAULT_PROMPTS[k]=v;
    S.settings={concurrency:config.concurrency,maxAttempts:config.max_attempts,notify:data.notify,appearance:data.appearance||{mode:'system',accent:'#5d7350'},motion:['system','reduce','full'].includes(data.motion_mode)?data.motion_mode:data.motion===false?'reduce':'system',
      defaults:{...d,ratio:labelRatio(d.ratio),size:labelSize(d.size),stitch:d.stitch?d.stitch+'×':'关',effort:config.effort,model:config.model},
      quick:{...q,effort:q.effort||config.effort,keepSpec:q.keep_spec??true,useRef:q.use_ref??true,into:q.use_source_template?'same':'none',notify:q.notify??true},
      upscale:{factor:u.factor+'×',autoSelect:u.auto_select,injection:u.default_injection,appendSystem:u.append_system??true,includeSourceContext:u.include_source_context??false},quickSettings:data.quick_settings||[],providers:data.provider_profiles||[],codexAccounts:data.codex_accounts||[],outboundProxy:data.outbound_proxy||{enabled:false,url:'',codex_cli:true,first_party:true,third_party:true,bypass:[]},imageAPI:data.image_api,textAPI:data.text_api,imageBackend:{source:'subscription',transport:'images',fallback:true,image_model:'gpt-image-2.5-sunburst',quality:'max',partial_images:2,...data.image_backend},prompts:{call:data.image_prompt||data.call_prompt,polish:data.polish_text_prompt||data.polish_prompt,tile:data.stitch_prompt},cache:S.settings.cache};applyMotion();if(typeof StudioTheme!=='undefined')StudioTheme.apply(S.settings.appearance);
    confirmedPreferences=JSON.parse(JSON.stringify(settingsPayload()));
  }
  function defaultComposer(){const d=S.settings.defaults;return {prompt:'',template:null,imageBackend:null,refs:[],ratio:d.ratio,count:d.count,size:d.size,polish:d.polish,transparent:d.transparent,stitch:d.stitch,effort:config.effort,model:config.model,ack:false,upscaleRequirements:S.settings.upscale.injection||'',upscalePolicy:{append_system:S.settings.upscale.appendSystem,include_source_context:S.settings.upscale.includeSourceContext}};}
  function draftKey(){return `studio-demo-composer:${authState.cache_scope}`;}
  let lastDraftScope='',lastDraftValue='';
  function flushDraft(){
    clearTimeout(draftTimer);
    if(!authenticated||!hasPainted||!authState?.cache_scope)return;
    const key=draftKey(), value=JSON.stringify({composer:S.composer,upc:S.upc,mode:S.mode});
    if(key===lastDraftScope&&value===lastDraftValue)return;
    try{localStorage.setItem(key,value);lastDraftScope=key;lastDraftValue=value;}catch{}
  }
  function saveDraft(){if(!authenticated)return;if(S.tab==='create')paintComposerButton();clearTimeout(draftTimer);draftTimer=setTimeout(flushDraft,250);}
  function restoreDraft(){let d;try{d=JSON.parse(localStorage.getItem(draftKey())||'null');if(!d){const old=JSON.parse(localStorage.getItem('studio_draft')||'null');if(old)d={composer:{...old,ratio:labelRatio(old.ratio||'auto'),size:labelSize(old.size||'auto'),stitch:old.stitch?old.stitch+'×':'关',template:old.template?.id||null},mode:'gen'};}}catch{}

    S.composer=defaultComposer();S.upc={src:null,factor:S.settings.upscale.factor,inj:S.settings.upscale.injection,policy:{append_system:S.settings.upscale.appendSystem,include_source_context:S.settings.upscale.includeSourceContext}};
    if(d?.composer){const c=d.composer;Object.assign(S.composer,c,{refs:Array.isArray(c.refs)?c.refs:[],template:c.template||null});}
    if(d?.upc)Object.assign(S.upc,d.upc);if(['gen','up'].includes(d?.mode))S.mode=d.mode;
    reconcileModel();
  }
  function repaintHydration(){if(!authenticated||!hasPainted)return;projectImages();if(!V.open&&!topScreen())refresh();updateChrome();}
  function auxiliary(key,path,accept){
    if(auxReads.has(key))return auxReads.get(key);
    const epoch=sessionEpoch;
    const task=read(path).then(value=>{if(epoch!==sessionEpoch||auxReads.get(key)!==task||!authenticated)return;accept(value);repaintHydration();}).finally(()=>{if(auxReads.get(key)===task)auxReads.delete(key);});
    auxReads.set(key,task);return task;
  }
  function hydrateDraft(){
    if(!hasPainted||firstSync||!assetsAttempted)return Promise.resolve();
    const pending=[],ids=[...new Set([...S.composer.refs,S.upc.src].filter(Boolean))];
    for(const id of ids.filter(id=>!assets.has(id))){
      const epoch=sessionEpoch;
      pending.push(auxiliary('asset:'+id,'/api/assets/'+id+'/info',data=>{if(data.job)rememberJob(data.job);rememberAsset(data.asset,data.job);}).catch(error=>{if(epoch===sessionEpoch&&error.status===404){S.composer.refs=S.composer.refs.filter(item=>item!==id);if(S.upc.src===id)S.upc.src=null;repaintHydration();}}));
    }
    const tid=S.composer.template;
    if(tid&&!tpl(tid)){
      const epoch=sessionEpoch;
      pending.push(auxiliary('template:'+tid,'/api/templates/'+tid,t=>{if(!tpl(t.id))S.templates.push({id:t.id,name:t.title,text:t.text,ratio:labelRatio(t.options.ratio||'auto'),refs:t.refs.length,referenceIds:t.refs,options:t.options,raw:t});t.references.forEach(a=>rememberAsset(a));}).catch(error=>{if(epoch===sessionEpoch&&error.status===404&&S.composer.template===tid){S.composer.template=null;repaintHydration();}}));
    }
    return Promise.allSettled(pending);
  }
  function loadAuxiliary(){
    const definitions=[
      ['account','/api/account',value=>{
        account=value;const markup=avatar();
        for(const el of $$('[data-user-avatar]'))if(el.innerHTML!==markup)el.innerHTML=markup;
      }],
      ['setup','/api/setup/status',value=>{setup=value;S.disconnected=!value.authenticated;}],
      ['models','/api/models',value=>{models=value.items;catalogReady=true;reconcileModel();}],
      ['assets','/api/assets?kind=all&limit=80',value=>{value.items.forEach(a=>rememberAsset(a));}]
    ];
    if(globalThis.StudioFolders)assetsAttempted=true;
    const tasks=definitions.filter(([key])=>!auxReady.has(key)&&!(globalThis.StudioFolders&&key==='assets')).map(([key,path,accept])=>{
      const epoch=sessionEpoch;
      return auxiliary(key,path,value=>{accept(value);auxReady.add(key);}).finally(()=>{if(key==='assets'&&epoch===sessionEpoch){assetsAttempted=true;hydrateDraft();}});
    });
    return Promise.allSettled(tasks);
  }
  function reconcileModel(){if(!catalogReady)return;if(!models.some(model=>model.id===S.composer.model))S.composer.model=config.model;const model=models.find(model=>model.id===S.composer.model);if(model&&!model.efforts.includes(S.composer.effort))S.composer.effort=model.default_effort;}
  async function fetchBatches(offset=0,version=null,overview=false){
    const data=await read(overview?'/api/batches?overview=true&limit=3':`/api/batches?limit=30&offset=${offset}`);
    if(version!==null&&version!==syncVersion)return data;
    if(data.history_revision!==undefined&&historyRevision!==data.history_revision){
      if(offset)return fetchBatches(0,version);
      batchMap.clear();
      batchOffset=0;
      historyRevision=data.history_revision;
    }
    batchTotal=data.total;
    if(!overview)batchOffset=Math.max(batchOffset,offset+data.items.length);
    ingestBatches(data.items);
    return data;
  }
  function ingestBatches(list){for(const b of list){batchMap.set(b.id,b);b.jobs.forEach(rememberJob);}}
  async function allCollections(){const data=await read('/api/collections?limit=100');while(data.items.length<data.total){const more=await read('/api/collections?limit=100&offset='+data.items.length);if(!more.items.length)break;data.items.push(...more.items);}return data;}
  async function sync({initial=false,stateData=null}={}){if(!authenticated)return;if(syncFlight)return syncFlight;const version=++syncVersion,epoch=sessionEpoch;
    const valid=()=>version===syncVersion&&epoch===sessionEpoch&&authenticated;
    const task=(async()=>{try{const [st,cs,ts]=await Promise.all([stateData||readState(),globalThis.StudioFolders?null:allCollections(),globalThis.StudioFolders?null:read('/api/templates')]);if(!valid())return;config=st;S.paused=st.paused;
      if(cs){S.collections=cs.items.map(c=>({...c,template:c.template_id||null}));for(const c of cs.items)for(const a of c.covers||c.cover_assets||[]){const v=rememberAsset(a);if(v)v.coll=c.id;}}
      if(ts)acceptTemplates(ts);
      const overview=!!globalThis.StudioFolders&&S.tab!=='queue',statuses=overview?[]:globalThis.StudioFolders?['active']:['queued','running','retrying'];
      const [normal,...act]=await Promise.all([fetchBatches(0,version,overview),...statuses.map(status=>read(`/api/batches?status=${status}&limit=100`))]);if(!valid())return;
      globalThis.StudioFolders?.observeRevision(normal.library_revision);
      act.filter(d=>d.history_revision===normal.history_revision).forEach(d=>ingestBatches(d.items));
      // A previously running old batch can finish outside the recent page.
      const current=new Set([...batchMap.values()].flatMap(b=>b.jobs).filter(active).map(j=>j.id));
      await Promise.all([...lastActive].filter(id=>!normal.items.some(b=>b.jobs.some(j=>j.id===id))&&!act.some(d=>d.items.some(b=>b.jobs.some(j=>j.id===id)))).map(async id=>{const job=await read('/api/jobs/'+id);if(valid())rememberJob(job);}));if(!valid())return;lastActive=current;
      const ups=[...batchMap.values()].flatMap(b=>b.jobs).filter(j=>j.options.stitch);
      ups.filter(j=>!detailReads.has(j.id)&&(initial||active(j)||!details.has(j.id)||details.get(j.id).status!==j.status)).slice(0,6).forEach(j=>{const request=read('/api/upscale/jobs/'+j.id).then(d=>{if(detailReads.get(j.id)!==request||epoch!==sessionEpoch||!authenticated||stopped)return;if(jobs.get(j.id)?.status!==j.status&&d.status===j.status)return;details.set(j.id,d);rememberJob(d);projectBatches();if(!V.open&&!topScreen())refresh();StudioTasks.update();}).catch(()=>{}).finally(()=>{if(detailReads.get(j.id)===request)detailReads.delete(j.id);});detailReads.set(j.id,request);});
      projectImages();projectBatches();if(!firstSync)notifyChanges();if(hasPainted){if(!globalThis.StudioFolders&&S.coll&&!coll(S.coll)){await closeOverlays();S.coll=null;S.tab='works';renderPage();}else if(!V.open&&!topScreen())refresh();}
      if(!network)S.offline=false;updateChrome();StudioTasks.update();globalThis.StudioPipeline?.sync?.();firstSync=false;loadAuxiliary();hydrateDraft();
    }finally{if(syncFlight===task){syncFlight=null;}}})();syncFlight=task;return task;
  }
  const knownStates=new Map();
  function notifyChanges(){for(const j of jobs.values()){const old=knownStates.get(j.id);knownStates.set(j.id,j.status);if(old&&active({status:old})&&!active(j)&&S.settings.notify&&(!j.options.quick_edit||S.settings.quick.notify)){
      const output=j.outputs?.[0],text=j.status==='succeeded'?'任务已完成':j.status==='failed'?'任务失败':'任务已取消';toast(text,{action:output?'查看':'查看任务',run:()=>output?closeOverlays().then(()=>openViewer(output.id,'recent')):goBatch(j.batch_id)});}}}
  async function refreshData(){const epoch=sessionEpoch,previous=syncFlight;if(previous)await previous.catch(()=>{});if(epoch!==sessionEpoch||!authenticated)return;await sync();saveDraft();}
  function confirmTaskDeletion(id,batch=false){
    const title=batch?'删除此批任务记录':'删除任务记录';
    return confirmSheet(title,'记录将从任务列表移除，仍可从图库查看作品及来源。','删除记录',async()=>{
      const result=await api(`/api/${batch?'batches':'jobs'}/${encodeURIComponent(id)}`,{method:'DELETE'});
      const removed=new Set(result.removed_ids);
      cancelReads();
      if(historyRevision===result.previous_history_revision)historyRevision=result.history_revision;
      for(const [key,entry] of batchMap){
        entry.jobs=entry.jobs.filter(job=>!removed.has(job.id));
        if(entry.jobs.length)continue;
        batchMap.delete(key);
        S.expanded.delete(key);
        batchOffset=Math.max(0,batchOffset-1);
        batchTotal=Math.max(0,batchTotal-1);
      }
      projectBatches();
      refresh();
      toast('已删除任务记录');
      refreshData().catch(error=>{if(error.name!=='AbortError')report(error);});
    });
  }
  function schedule(){clearTimeout(polling);if(!authenticated||stopped||document.hidden)return;polling=setTimeout(async()=>{if(!document.hidden&&!StudioZoom.isInteracting()){try{await sync();}catch(error){if(authenticated&&error.name!=='AbortError')syncFailed();}}schedule();},2500);}
  function wake(){if(document.hidden||stopped||wakeQueued)return;
    if(slept){slept=false;for(const animation of document.getAnimations?.()||[]){const timing=animation.effect?.getComputedTiming?.();if(timing&&Number.isFinite(timing.endTime)){try{animation.finish();}catch{}}}}
    if(!authenticated||!hasPainted){if($('#login-form'))return;bootVersion++;bootFlight=null;cancelReads();boot().catch(report);return;}
    if(network){if(typeof resumeViewerImages==='function')resumeViewerImages();StudioZoom.resume?.();network.start(true);return;}
    wakeQueued=true;const version=++wakeVersion;cancelReads();auxReady.delete('account');auxReady.delete('setup');loadAuxiliary();
    if(typeof resumeViewerImages==='function')resumeViewerImages();StudioZoom.resume?.();
    if(!V.open&&!topScreen()){if(!$('#page .top'))renderPage();else refresh();}
    sync().catch(error=>{if(version===wakeVersion&&authenticated&&!document.hidden&&error.name!=='AbortError'){S.offline=true;updateChrome();}}).finally(()=>{if(version===wakeVersion){wakeQueued=false;schedule();}});
  }
  function suspendPage(){network?.stop();slept=true;flushDraft();wakeVersion++;wakeQueued=false;clearTimeout(polling);cancelReads();if(!hasPainted){bootVersion++;bootFlight=null;globalThis.StudioStartup?.cancel();}if(typeof suspendViewerImages==='function')suspendViewerImages();StudioZoom.suspend?.();}
  function verifyShell(startup,version,{legacy=false}={}){
    if(!/^[a-f0-9]{24}$/.test(version||''))throw new Error('界面版本暂时无法验证，请重试');
    const url=new URL(location.href);
    if(!legacy&&version===startup.version){
      if(url.searchParams.has('studio-refresh')){
        url.searchParams.delete('studio-refresh');
        history.replaceState(history.state,'',url);
      }
      return true;
    }
    if(url.searchParams.get('studio-refresh')===version)throw new Error('界面正在更新，请重新连接');
    url.searchParams.set('studio-refresh',version);
    location.replace(url);
    return false;
  }
  function warmShell(startup){
    if(!navigator.serviceWorker)return;
    navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).then(()=>{
      if(startup)return navigator.serviceWorker.ready.then(registration=>{
        registration.active?.postMessage({type:'STUDIO_SHELL_WARM',version:startup.version});
      });
    }).catch(()=>{});
  }
  async function boot(){if(bootFlight)return bootFlight;const version=++bootVersion;stopped=false;
    const valid=()=>version===bootVersion&&authenticated&&!stopped;
    const repaint=()=>{if(!valid())return;if(!V.open&&!topScreen()&&$('#page .top'))refresh();updateChrome();};
    const startup=globalThis.StudioStartup;
    const task=(async()=>{try{
      $('#tabbar').hidden=true;
      $('#page').innerHTML=`<div class="boot-state"><span class="spin"></span>${startup?.returning?'正在验证登录':'正在打开工作台'}</div>`;
      let bootstrap=null;
      if(startup){
        const initial=startup.take();
        const received=initial?await initial:await read('/api/workspace/bootstrap',{timeout:10000})
          .then(value=>({value}),error=>{if(error.status===404)return {legacy:true};throw error;});
        if(version!==bootVersion||stopped)return;
        if(received.legacy){verifyShell(startup,startup.version,{legacy:true});return;}
        if(received.error)throw new Error(received.error);
        bootstrap=received.value;
        if(!verifyShell(startup,bootstrap.version))return;
        warmShell(startup);
      }
      const auth=bootstrap?.auth||await read('/api/auth/state');
      if(version!==bootVersion||stopped)return;
      authState=auth;csrf=authState.csrf||'';authenticated=authState.authenticated;
      startup?.remember(authenticated);
      if(!authenticated)return login();
      const [st,settingsData]=bootstrap?[bootstrap.state,bootstrap.settings]:await Promise.all([readState(),read('/api/settings')]);
      if(!valid())return;config=st;S.paused=st.paused;
      if(!models.length)models=[{id:st.model,name:st.model,efforts:[st.effort],default_effort:st.effort}];
      mapSettings(settingsData);restoreDraft();renderPage();hasPainted=true;$('#tabbar').hidden=false;network?.start();schedule();
      if(!startup)warmShell();
      await Promise.allSettled([loadAuxiliary(),sync({initial:true,stateData:st}).catch(error=>{if(valid()&&error.name!=='AbortError')syncFailed();})]);await hydrateDraft();if(!valid())return;notifyChanges();repaint();
    }catch(error){if(version!==bootVersion||stopped||error.name==='AbortError')return;if(!authenticated&&authState?.authenticated===false)return login();$('#page').innerHTML=`<div class="boot-state"><p>${esc(error.message)}</p><button class="secondary" data-act="boot-retry">重新连接</button></div>`;}
    finally{if(bootFlight===task)bootFlight=null;}})();bootFlight=task;return task;
  }
  function login(){lastDraftScope='';lastDraftValue='';network?.stop();S.network=null;templateFlight=null;templateLoaded=false;pendingGeneration=null;composerRequests.clear();composerChecks.clear();composerOutcomes.gen=composerOutcomes.up=null;const announcement=$('#composer-announcement');if(announcement)announcement.textContent='';globalThis.StudioFolders?.reset();globalThis.StudioFolderActions?.reset();globalThis.StudioStartup?.remember(false);stopViewerMotion();StudioSelection.reset();StudioChrome.leaveViewer();StudioDownloads.cancel();StudioZoom.reset();clearViewerImages();workPages.clear();batchOffset=0;batchTotal=0;historyRevision=null;auxReady.clear();assetsAttempted=false;account={};setup={};sessionEpoch++;bootVersion++;authenticated=false;hasPainted=false;cancelReads();csrf="";clearTimeout(polling);assets.clear();jobs.clear();batchMap.clear();details.clear();plans.clear();planPending.clear();collectionPages.clear();knownStates.clear();lastActive=new Set();firstSync=true;catalogReady=false;models=[];S.images=[];S.library=[];S.batches=[];S.collections=[];S.templates=[];$('#tabbar').hidden=true;$('#screens').innerHTML='';$('#layers').innerHTML='';vw.classList.remove('open');V.open=false;V.gen++;layers.splice(0);syncSurfaces();history.replaceState({depth:0},'');
    $('#page').innerHTML=`<div class="auth-wrap"><div class="auth-brand">${icon('sparkle',28)}<h1>Image Studio</h1><p>${authState?.initialized?'登录私人图片工作台':'设置私人图片工作台'}</p></div><form id="login-form" class="card"><div class="field-label">用户名</div><input class="input" name="username" autocomplete="username" minlength="2" maxlength="64" required><div class="field-label">密码</div><input class="input" name="password" type="password" autocomplete="${authState?.initialized?'current-password':'new-password'}" minlength="10" maxlength="256" required>${authState?.initialized?'':'<div class="field-label">初始化密钥</div><input class="input" name="setup_token" type="password" required>'}<p class="form-err" role="alert"></p><button class="primary" type="submit">${authState?.initialized?'登录':'创建工作台'}</button></form></div>`;
    bindPendingForm($('#login-form'),'form:login',async values=>{await post('/api/auth/'+(authState.initialized?'login':'setup'),values);authState=null;$('#page').innerHTML='<div class="boot-state"><span class="spin"></span>正在打开工作台</div>';firstSync=true;await boot();});
  }
  function jobInput(){const c=S.composer;return {prompt:c.prompt,refs:[...c.refs],count:c.count,ratio:ratio(c.ratio),size:size(c.size),polish:c.polish,transparent:c.transparent,after_upscale:factor(c.stitch),upscale_requirements:c.upscaleRequirements??'',...StudioUpscalePrompts.entryValue('composer'),model:c.model||config.model,effort:c.effort,template_id:c.template||null,...(c.folderId?{folder_id:c.folderId}:{}),...(c.imageBackend&&Object.keys(c.imageBackend).length?{image_backend:{...c.imageBackend}}:{})};}
  async function submit(path,body,onAccepted){
    const tracked=network&&path==='/api/jobs';
    if(tracked){
      const signature=JSON.stringify(body);
      if(pendingGeneration?.signature!==signature)pendingGeneration={signature,id:crypto.randomUUID()};
      body={...body,operation_id:pendingGeneration.id};
    }
    let result;
    try{result=await post(path,body);}
    catch(error){if(tracked){if(error.status&&error.status<500)pendingGeneration=null;else network.check(true);}throw error;}
    if(tracked)pendingGeneration=null;holdBadge();onAccepted?.(result);try{await refreshData();}catch(error){syncFailed();toast('任务已提交，等待更新状态');}return result;}
  function isQueueReceipt(result){
    return typeof result?.batch_id==='string'&&!!result.batch_id.trim();
  }
  function operationId(){
    const crypto=globalThis.crypto;
    if(crypto?.randomUUID)return crypto.randomUUID();
    return crypto?.getRandomValues?[...crypto.getRandomValues(new Uint8Array(16))].map(n=>n.toString(16).padStart(2,'0')).join(''):null;
  }
  function composerInput(mode){
    if(mode==='gen')return {path:'/api/jobs',body:jobInput()};
    const {src,factor:f,inj}=S.upc;
    const requirements=S.tab==='create'&&S.mode==='up'?$('#cu-inj')?.value:inj;
    if(src)return {path:`/api/assets/${encodeURIComponent(src)}/upscale`,body:upscaleInput(src,f,(requirements||'').trim())};
  }
  const composerSignature=input=>input&&JSON.stringify([input.path,input.body]);
  function composerState(mode){
    const entry=composerRequests.get(mode),validation=composerChecks.get(mode);
    if(entry?.sending)return {retrying:entry.retrying};
    if(!entry&&!validation)return {};
    const signature=composerSignature(composerInput(mode));
    if(validation&&validation.signature===signature)return {issue:validation.issue};
    if(!entry||entry.signature!==signature)return {};
    return {retry:Boolean(entry.uncertain&&entry.id),blocked:Boolean(entry.uncertain&&!entry.id),issue:entry.issue};
  }
  function composerProblem(mode,error){
    const detail=error.message?.trim().slice(0,120);
    if(error.status===403)return {where:'params',text:detail&&!detail.startsWith('服务器返回异常')?detail:'当前无提交权限，请检查登录状态'};
    if(error.field==='prompt')return {where:'prompt',text:'请填写有效的提示词（最多 24000 字）'};
    if(mode==='up'&&['upscale_requirements','upscale_injection'].includes(error.field))return {where:'requirements',text:'请检查任务统一要求（最多 12000 字）'};
    if(mode==='up'&&error.status===404)return {where:'source',text:'原图不可用，请重新选择'};
    return {where:'params',text:detail||(error.status===422?'请检查创作参数':'未能提交')};
  }
  function showComposerIssue(mode,input,issue,origin){
    composerChecks.set(mode,{signature:composerSignature(input),issue});
    paintComposerButton();
    if(origin)origin.focus();
    else if(S.tab==='create'&&S.mode===mode)announceComposer(mode,issue.text);
  }
  function acceptComposer(mode,entry,result){
    if(composerRequests.get(mode)!==entry||entry.epoch!==sessionEpoch||!isQueueReceipt(result))return false;
    if(entry.receipt)return true;
    entry.receipt=result;
    if(!entry.sending)composerRequests.delete(mode);
    const ids=new Set(Array.isArray(result.ids)?result.ids.filter(id=>typeof id==='string'&&id.trim()):[]);
    setComposerOutcome(mode,{title:ids.size?`已入队 · ${ids.size} 项任务`:'已加入任务队列',batchId:result.batch_id});
    // A queue snapshot can be slow; it must never extend the submission lock.
    refreshData().catch(syncFailed);
    return true;
  }
  async function recoverComposerReceipt(mode,entry){
    if(entry.checking||entry.receipt)return;
    entry.checking=true;
    try{await recoverReceipt(entry.id,result=>acceptComposer(mode,entry,result));}
    catch{/* An unavailable lookup changes neither the receipt nor the retry action. */}
    finally{entry.checking=false;}
  }
  function submitComposer(mode,button,input){
    const key=mode==='up'?'action:up-start:':'generate';
    if(!button||button.disabled||StudioFeedback.busy(key))return;
    const signature=composerSignature(input),previous=composerRequests.get(mode);
    if(previous?.uncertain&&!previous.id&&previous.signature===signature)return;
    const retry=Boolean(previous?.uncertain&&previous.id&&previous.signature===signature);
    const entry=retry?previous:{signature,id:operationId(),epoch:sessionEpoch};
    Object.assign(entry,{sending:true,retrying:retry});
    composerChecks.delete(mode);
    composerRequests.set(mode,entry);
    paintComposerButton();
    return StudioFeedback.run(key,button,()=>{
      if(entry.receipt)return entry.receipt;
      setComposerOutcome(mode,null);
      return post(input.path,entry.id?{...input.body,operation_id:entry.id}:input.body);
    },{localStatus:true,...(retry?{pendingText:'重试中…'}:{})}).then(result=>{
      if(composerRequests.get(mode)!==entry||entry.epoch!==sessionEpoch)return entry.receipt||false;
      if(acceptComposer(mode,entry,result))return result;
      throw new Error('响应没有批次回执');
    }).catch(error=>{
      if(entry.receipt||composerRequests.get(mode)!==entry||entry.epoch!==sessionEpoch)return entry.receipt||false;
      if(error.name==='AbortError')return false;
      // Transport errors do not prove the write was rejected. A retry uses the same operation id.
      entry.sending=false;
      entry.uncertain=!error.status||error.status>=500||error.status===408;
      if(!entry.uncertain)entry.issue=composerProblem(mode,error);
      else if(!entry.id)entry.issue={where:'params',text:'提交未确认，请先到任务队列核对'};
      if(S.tab==='create'&&S.mode===mode&&entry.signature===composerSignature(composerInput(mode))){
        announceComposer(mode,entry.issue?.text||'提交未确认，可从按钮重试这次提交');
      }
      if(entry.uncertain&&entry.id)recoverComposerReceipt(mode,entry);
      if(!error.status)network?.check(false);
      return false;
    }).finally(()=>{
      if(entry.epoch!==sessionEpoch)return;
      entry.sending=false;
      if(entry.receipt&&composerRequests.get(mode)===entry)composerRequests.delete(mode);
      if(S.tab==='create'&&S.mode==='up')updateUpCreate();
      else updBp();
    });
  }
  async function generate(){
    const button=$('#gen[data-act="generate"]');if(!button||button.disabled||StudioFeedback.busy('generate'))return;
    const input=composerInput('gen');
    if(!input.body.prompt.trim()){
      showComposerIssue('gen',input,{where:'prompt',text:'先写下画面要求'},$('#prompt'));
      return;
    }
    if(StudioQuickSettings.source()==='api'&&!StudioChannels.selected()&&!StudioImageProvider.current().configured){StudioImageProvider.open();return;}
    return submitComposer('gen',button,input);
  }
  async function sendQuick(id,text){if(!text?.trim()||StudioFeedback.busy('quick:'+id))return false;return StudioFeedback.run('quick:'+id,null,async()=>{const result=await submit(`/api/assets/${id}/quick-edit`,{prompt:text.trim(),...(S.composer.imageBackend?{image_backend:S.composer.imageBackend}:{}),spec:{ratio:ratio(S.composer.ratio),size:size(S.composer.size)}});toast('速改已加入任务',{action:'查看任务',run:()=>goBatch(result.batch_id)});return true;});}
  function reroll(id,button=null){const key='reroll:'+id;if(StudioFeedback.busy(key))return false;return StudioFeedback.run(key,button,async()=>{await rerollRequest(id);return true;});}
  async function rerollRequest(id){const im=assets.get(id),data=await api('/api/assets/'+id+'/info'),j=data.job;if(!j)throw new Error('这张图片没有生成记录，请用作参考图创作');
    const o=j.options,backend={source:'subscription',...o.generation?.image_backend};
    const input={prompt:j.prompt,refs:j.refs,count:1,ratio:o.ratio,size:o.size,polish:o.polish,transparent:o.transparent,model:j.model,effort:j.effort,template_id:j.template_id||null,image_backend:backend};
    if(backend.source==='api')input.reroll_from=j.id;
    if(o.stitch){const policy=o.upscale_prompts?.policy||o.upscale_prompt_summary?.policy||{append_system:S.settings.upscale.appendSystem??true,include_source_context:S.settings.upscale.includeSourceContext??false};await startUpscale(o.source_asset_id,o.stitch+'×',o.upscale_requirements??o.upscale_injection??'',null,'reroll',{image_backend:backend,tile_layouts:o.tile_layouts||[],upscale_policy:{...policy}});return;}
    if(o.region||o.regions){const result=await submit('/api/assets/'+o.source_asset_id+'/inpaint',{prompt:j.prompt,region:o.region,regions:o.regions,model:j.model,effort:j.effort,image_backend:backend});toast('局部重绘已重新加入',{action:'查看',run:()=>goBatch(result.batch_id)});return;}
    if(o.quick_edit){const result=await submit('/api/jobs',{...input,source_asset_id:o.source_asset_id,quick_edit:true,quick_keep_spec:o.quick_keep_spec??true,quick_use_ref:o.quick_use_ref??true});toast('速改已重新加入',{action:'查看',run:()=>goBatch(result.batch_id)});return;}
    const result=await submit('/api/jobs',input);toast('已再抽一张',{action:'查看任务',run:()=>goBatch(result.batch_id)});}
  function deleteImage(id,button=null){const key='delete-image:'+id;if(StudioFeedback.busy(key))return false;const owner=button?.closest?.('.sheet-layer'),revision=owner?.dataset.revision;return StudioFeedback.run(key,button,async()=>{await closeOwnedSheet(owner,revision);if(V.open&&V.list[V.i]===id&&layers.at(-1)?.type==='viewer')await back();toast('正在移入最近删除…');await deleteImageRequest(id);return true;});}
  async function deleteImageRequest(id){await api('/api/assets/'+id,{method:'DELETE'});if(assets.has(id))assets.get(id).deleted=true;projectImages();refresh();toast('已移到最近删除',{action:'撤销',ms:5000,run:()=>post('/api/assets/'+id+'/restore').then(()=>{if(assets.has(id))assets.get(id).deleted=false;projectImages();refresh();}).catch(report)});}
  async function bulkAssets(operation,ids){
    if(!['favorite','unfavorite','delete'].includes(operation))throw new Error('不支持的批量操作');
    const result={succeeded:[],failed:[]};let cursor=0;
    await Promise.all(Array.from({length:Math.min(3,ids.length)},async()=>{while(cursor<ids.length){const id=ids[cursor++];try{const value=await api('/api/assets/'+id,operation==='delete'?{method:'DELETE'}:{method:'PATCH',body:{favorite:operation==='favorite'}});if(operation==='delete'){if(assets.has(id))assets.get(id).deleted=true;}else rememberAsset(value);result.succeeded.push(id);}catch(error){result.failed.push({id,error:error.message});}}}));
    projectImages();refresh();return result;
  }
  function editImage(input){
    const id=input.dataset.id,field=input.dataset.edit,key=id+':'+field,value=input.value;
    if(!assets.has(id)||!['name','tags'].includes(field))return Promise.reject(new Error('图片或编辑字段不存在'));
    let state=fieldWrites.get(key);if(state&&state.value===value){state.inputs.add(input);input.setAttribute('aria-busy','true');return state.tail;}
    if(!state){state={tail:Promise.resolve(),revision:0,inputs:new Set()};fieldWrites.set(key,state);}
    const revision=++state.revision;state.value=value;state.inputs.add(input);input.setAttribute('aria-busy','true');
    let status=fieldStatus.get(input);
    if(!status){status=document.createElement('button');status.type='button';status.className='field-save-state';status.setAttribute('aria-live','polite');input.insertAdjacentElement('afterend',status);fieldStatus.set(input,status);status.onclick=()=>editImage(input).catch(report);}
    status.disabled=true;status.classList.remove('error');status.dataset.savePhase='pending';status.textContent='正在保存…';
    const request=state.tail.catch(()=>{}).then(async()=>{
      try{
        const result=await api('/api/assets/'+id,{method:'PATCH',body:{[field]:value}}),asset=assets.get(id);if(asset)asset[field]=result[field];projectImages();
        if(revision===state.revision){for(const element of state.inputs){const current=element.value===value,indicator=fieldStatus.get(element);if(indicator){indicator.dataset.savePhase=current?'saved':'unsaved';indicator.textContent=current?'已保存':'尚有修改 · 点击保存';indicator.classList.remove('error');indicator.disabled=current;}if(current)element.value=result[field];}}
        return result;
      }catch(error){
        if(revision===state.revision){for(const element of state.inputs){const indicator=fieldStatus.get(element);if(indicator){indicator.dataset.savePhase='error';indicator.textContent='保存失败 · 点击重试';indicator.classList.add('error');indicator.disabled=false;}}throw error;}
      }finally{
        if(revision===state.revision){for(const element of state.inputs)element.setAttribute('aria-busy','false');if(fieldWrites.get(key)===state)fieldWrites.delete(key);}
      }
    });
    state.tail=request;return request;
  }
  async function loadTemplate(id){const t=tpl(id);if(!t)throw new Error('模板不存在');const c=S.composer,maxRef=typeof StudioChannels!=='undefined'?StudioChannels.maxReferences():8,keepPrompt=!!c.prompt.trim(),text=keepPrompt?c.prompt:t.text,refs=[...new Set([...c.refs,...t.referenceIds])],omitted=Math.max(0,refs.length-maxRef);
    Object.assign(c,{prompt:text,template:id,refs:refs.slice(0,maxRef),ack:false});
    await closeOverlays();S.mode='gen';if(S.tab==='create')renderPage();else await go('create');
    flashChip();saveDraft();toast(`已载入模板：${t.name}${keepPrompt?' · 已保留现有提示词':''}${omitted?` · 已有参考图保留，另有 ${omitted} 张超出 ${maxRef} 张上限`:''}`);}
  async function useFolderRecipe(id){
    const t=tpl(id)||await fetchTemplate(id),o=t.options||{},c=S.composer;
    Object.assign(c,{template:id,prompt:t.text,refs:[...t.referenceIds],ack:false,
      ratio:labelRatio(o.ratio||'auto'),size:labelSize(o.size||'auto'),polish:!!o.polish,transparent:!!o.transparent,
      stitch:o.stitch?o.stitch+'×':'关',model:o.model||config.model,effort:o.effort||config.effort});
    await closeOverlays();S.mode='gen';if(S.tab==='create')renderPage();else await go('create');saveDraft();
  }
  function tplSaveForm(L,editing=null){const t=editing&&tpl(editing),c=S.composer,text=t?.text??c.prompt;
    const refs=[...(t?.referenceIds||c.refs)];
    const html=`<div class="field-label">名称</div><input class="input" id="tpl-name" maxlength="100" value="${esc(t?.name||text.slice(0,10)||'新模板')}"><div class="field-label">可复用正文</div><textarea class="input" id="tpl-text" maxlength="24000" placeholder="可留空，仅复用参考图">${esc(text)}</textarea><div class="field-label">参考图 <span class="muted" id="tpl-ref-count"></span></div><p class="note">点图放大，长按图片后左右拖动排序。</p><div class="ref-strip template-refs" id="tpl-refs"></div>${t?'':`<button class="row" data-act="sw-bind" data-layout="width:100%"><span class="rl">本次创作归入该模板<small>之后用它生成的图片会进入同名列表</small></span><span class="switch on" id="bind-sw"></span></button>`}<button class="primary" data-act="tpl-save" ${t?`data-id="${t.id}"`:''}>保存模板</button>${t?`<button class="secondary danger" data-act="tpl-delete" data-id="${t.id}">删除模板</button>`:''}`;
    if(L)swapSheet(L,t?'编辑模板':'保存为模板',html);else L=openSheet({title:t?'编辑模板':'新建模板',html});L.dataset.templateRefs=JSON.stringify(refs);
    const read=()=>JSON.parse(L.dataset.templateRefs||'[]'),write=ids=>{L.dataset.templateRefs=JSON.stringify(ids);paint();};
    const paint=()=>{if(!L.isConnected)return;$('#tpl-ref-count',L).textContent=read().length+' / 8';StudioReferences.render($('#tpl-refs',L),{read,write,add:()=>pickerSheet({title:'选择模板参考图',refs:read(),onCommit:write})});};paint();}
  let templateInspector=null;
  function tplSheet(id){const t=tpl(id),c=S.collections.find(x=>x.template===id);if(!t)return;
    const html=`${globalThis.StudioFolders?`<button class="menu-row" data-dir="origin" data-id="${esc(id)}">${icon('layers',20)}查看此模板生成的作品</button><button class="menu-row" data-dir="open" data-id="${esc(t.raw?.folder_id||'tpl-'+id)}">${icon('folder',20)}打开模板文件夹</button>`:''}${t.text?.trim()?`<div class="prompt-box">${esc(t.text)}</div>`:''}<div class="chips" data-layout="margin-top:12px"><span class="chip">${t.refs} 张参考图</span></div><div class="template-preview-refs">${(t.referenceIds||[]).map(ref=>`<button data-act="tpl-preview-ref" data-id="${ref}" data-template-id="${id}" aria-label="放大参考图"><img src="${src(assets.get(ref))}" alt=""></button>`).join('')}</div><p class="note">用该模板生成的图片归入「${esc(c?.name||t.name)}」列表（${c?.image_count||0} 张）。载入时保留已有提示词和生成参数，按顺序补充参考图（最多 8 张）。可在创作页解除归属。</p><button class="primary" data-act="tpl-load" data-id="${id}">载入到创作${icon('arrow',18)}</button><div class="btn-row"><button class="secondary" data-act="tpl-edit" data-id="${id}" data-layout="flex:1;justify-content:center">${icon('edit',16)}编辑</button>${c?`<button class="secondary" data-act="open-coll" data-id="${c.id}" data-layout="flex:1;justify-content:center">${icon('layers',16)}查看作品</button>`:''}</div>`;
    if(typeof StudioLandscape!=='undefined'&&StudioLandscape.wide()){
      const content=`<header class="top scr-top"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon('back')}</button><h1>${esc(t.name)}</h1></header><div class="scroll">${html}</div>`;
      if(templateInspector?.isConnected&&templateInspector.style.pointerEvents!=='none'){templateInspector.innerHTML=content;hydrateIcons(templateInspector);}
      else templateInspector=openScreen(content,{cls:'template-inspector',onClose:()=>{templateInspector=null;S.templateFocus=null;if($('#tpls'))updateTpls();}});
      S.templateFocus=id;if($('#tpls'))updateTpls();return templateInspector;
    }
    return openSheet({title:t.name,html});
  }

  function imageChannelSummary(o){
    const gen=o?.generation;
    if(!gen)return '';
    const apiCfg=gen.api,ib=gen.image_backend||{};
    if(ib.source==='api'){
      const name=apiCfg?.name||'第三方 API';
      const mod=apiCfg?.model||ib.api_model||'';
      return mod?`${name} · ${mod}`:name;
    }
    const subName=gen.subscription?.name||'ChatGPT 订阅';
    const mod=ib.image_model||'';
    return mod?`${subName} · ${mod}`:subName;
  }
  function textModelUsed(j,imageCall){
    const o=j?.options||{};
    if(!j)return false;
    if(o.polish||o.stitch)return true;
    if(!o.generation)return true;
    if(o.generation.text_api)return true;
    const transport=imageCall?.transport||o.generation.image_backend?.transport;
    return transport==='cli'||transport==='responses';
  }
  function textModelSummary(j){
    const textApi=j?.options?.generation?.text_api;
    if(textApi?.name||textApi?.model)return [textApi.name,textApi.model].filter(Boolean).join(' · ');
    return `${modelName(j.model)} · ${j.effort}`;
  }
  function qualityEchoHTML(call){
    if(!call)return '';
    const req=call.requested||{},rep=call.provider_reported||{};
    const rq=req.quality,pq=rep.quality;
    const mismatch=pq!==undefined&&pq!==null&&rq!==undefined&&rq!=='auto'&&String(rq)!==String(pq);
    const modelText=rep.image_model||req.image_model||'';
    const qText=rq||pq?`质量：请求 ${rq||'未设置'} → 回显 ${pq||'未回显'}`:'质量：未回显';
    const cls=mismatch?' warn':(pq?' ok':'');
    return `<div class="info-audit-card"><div class="info-audit-badges">${modelText?`<span class="info-pill">${esc(modelText)}</span>`:''}<span class="info-pill${cls}">${esc(qText)}</span></div>${typeof StudioGeneration!=='undefined'?`<details class="info-audit-details"><summary>完整请求与服务端回显</summary>${StudioGeneration.comparison(call)}</details>`:''}</div>`;
  }
  function folderLabelFor(asset,folder){
    if(folder?.path?.length)return folder.path.join(' / ');
    if(folder?.name)return folder.name;
    const fid=asset?.folder_id||asset?.coll||'';
    if(fid&&fid!=='untemplated'){
      const node=globalThis.StudioFolders?.node(fid);
      if(node?.name)return node.name;
      const c=coll(fid);
      if(c?.name)return c.name;
    }
    return asset?.kind==='reference'&&!asset?.job_id?'参考图库':'待整理';
  }
  async function infoSheet(id){const im=assets.get(id);if(!im)return;const L=openSheet({title:'图片信息',html:'<p class="note">正在读取图片信息…</p>'});
    const revision=L.dataset.revision,data=await api('/api/assets/'+id+'/info');if(!L.isConnected||L.style.pointerEvents==='none'||revision!==L.dataset.revision)return;
    const j=data.job,o=j?.options||{},folder=data.folder||null,refAssets=(data.ref_assets||[]).map(a=>rememberAsset(a));
    if(j)rememberJob(j);
    if(data.asset)rememberAsset(data.asset,j);
    const current=assets.get(id)||im;
    current._infoFolder=folder;
    current._infoRefs=refAssets.length?refAssets.map(a=>a.id):(j?.refs||[]);
    const isUpscale=!!(j&&o.stitch);
    const isUploaded=!j&&(current.kind==='reference'||!current.job_id);
    const imageCall=!isUpscale?(j?.generation?.kind==='image'?j.generation:j?.generation_calls?.items?.find(call=>call.kind==='image')):null;
    const folderText=folderLabelFor(current,folder);
    const refsHTML=refAssets.length?`<div class="field-label">使用的参考图（${refAssets.length} 张）</div><div class="info-refs">${refAssets.map(r=>`<button type="button" class="info-ref-thumb" data-act="info-preview-ref" data-id="${esc(r.id)}" data-owner="${esc(id)}" aria-label="预览参考图 ${esc(r.name)}"><img src="${src(r)}" alt=""></button>`).join('')}</div>`:'';
    let topSection='',kvRows='';
    if(isUploaded){
      const usedCount=Number(data.usage_count||0);
      kvRows=`<dt>尺寸</dt><dd>${current.w} × ${current.h} · ${bytes(current.bytes)}</dd>
        <dt>归入</dt><dd>${esc(folderText)}</dd>
        <dt>引用次数</dt><dd>${usedCount?`已作为参考图使用 ${usedCount} 次`:'暂未被任务引用'}</dd>
        <dt>上传于</dt><dd>${fmtTime(current.created)}</dd>`;
    }else if(isUpscale){
      const reqText=o.upscale_requirements||o.upscale_injection||'按原图保真增强';
      const srcId=j.source_image?.id||o.source_asset_id||current.src||'';
      if(j.source_image?.id)rememberAsset(j.source_image);
      const srcAsset=srcId?assets.get(srcId):null;
      topSection=`<div class="field-label">超分统一要求</div><div class="prompt-box">${esc(reqText)}</div>
        <div class="btn-row"><button type="button" class="secondary" data-act="copy-upscale-req" data-id="${id}">${icon('copy',16)}复制要求</button>${srcAsset?`<button type="button" class="secondary" data-act="img" data-id="${esc(srcId)}" data-list="recent">${icon('layers',16)}查看原图</button>`:''}<button type="button" class="secondary" data-act="clone-upscale" data-id="${esc(j.id)}">${icon('sparkle',16)}复用此超分</button></div>`;
      const channelText=imageChannelSummary(o);
      kvRows=`<dt>最终尺寸</dt><dd>${current.w} × ${current.h} · ${bytes(current.bytes)}</dd>
        <dt>超分倍率</dt><dd>${esc(o.stitch)}× 超分</dd>
        ${channelText?`<dt>图片渠道</dt><dd>${esc(channelText)}</dd>`:''}
        <dt>验收模型</dt><dd>${esc(textModelSummary(j))}</dd>
        <dt>归入</dt><dd>${esc(folderText)}</dd>
        ${srcAsset?`<dt>原图</dt><dd>${esc(srcAsset.name)}（${srcAsset.w} × ${srcAsset.h}）</dd>`:''}
        <dt>生成于</dt><dd>${fmtTime(current.created)}</dd>
        <dt>任务</dt><dd><button type="button" class="link-btn" data-act="task-info" data-id="${j.id}">查看任务记录 ›</button></dd>`;
    }else{
      const promptText=j?.prompt||current.prompt||'';
      topSection=`${promptText?`<div class="prompt-box">${esc(promptText)}</div><div class="btn-row"><button type="button" class="secondary" data-act="copy-prompt" data-id="${id}">${icon('copy',16)}复制提示词</button><button type="button" class="secondary" data-act="use-prompt" data-id="${id}">${icon('sparkle',16)}用此提示词创作</button></div>`:''}
        ${j?.polished_prompt?`<details class="info-polish-box"><summary><span>润色后的提示词</span><button type="button" class="link-btn" data-act="copy-polished" data-id="${id}">复制</button></summary><div class="prompt-box">${esc(j.polished_prompt)}</div></details>`:''}
        ${refsHTML}
        ${imageCall?.id?qualityEchoHTML(imageCall):''}`;
      const channelText=imageChannelSummary(o);
      const specParts=[labelRatio(o.ratio),labelSize(o.size)+'尺寸',o.transparent&&'透明背景'].filter(Boolean).join(' · ');
      const showText=textModelUsed(j,imageCall);
      kvRows=`<dt>实际尺寸</dt><dd>${current.w} × ${current.h} · ${bytes(current.bytes)}</dd>
        ${j?`<dt>生图规格</dt><dd>${esc(specParts)}</dd>`:''}
        ${channelText?`<dt>图片渠道</dt><dd>${esc(channelText)}</dd>`:''}
        ${showText?`<dt>文本模型</dt><dd>${esc(textModelSummary(j))}</dd>`:''}
        <dt>归入</dt><dd>${esc(folderText)}</dd>
        ${current.src?`<dt>来源图</dt><dd>${esc(assets.get(current.src)?.name||current.src)}</dd>`:''}
        <dt>生成于</dt><dd>${fmtTime(current.created)}</dd>
        ${j?`<dt>任务</dt><dd><button type="button" class="link-btn" data-act="task-info" data-id="${j.id}">查看任务记录 ›</button></dd>`:''}`;
    }
    swapSheet(L,'图片信息',`${topSection}<dl class="kv">${kvRows}</dl><div class="field-label">名称</div><input class="input" data-edit="name" data-id="${id}" value="${esc(current.name)}" maxlength="200"><div class="field-label">标签</div><input class="input" data-edit="tags" data-id="${id}" value="${esc(current.tags)}" maxlength="200" placeholder="例如：产品，材质，构图"><p class="note">修改后自动保存。</p>`);
  }
  async function applyPromptToComposer(id){
    const im=assets.get(id);if(!im)return;
    const j=im.job_id?jobs.get(im.job_id):null;
    const c=coll(im.coll);
    const cur=S.composer;
    const shouldRestoreFolder=!cur.template||!cur.folderId||cur.folderId==='untemplated'||cur.folderName==='待整理';
    const maxRef=typeof StudioChannels!=='undefined'&&typeof StudioChannels.maxReferences==='function'?StudioChannels.maxReferences():8;
    const rawRefs=im._infoRefs?.length?im._infoRefs:(j?.refs||[]);
    const nextRefs=[...new Set(rawRefs.filter(rid=>rid&&rid!==im.id))].slice(0,maxRef);
    const next={
      prompt:j?.prompt||im.prompt||'',
      template:im.origin_template_id||c?.template||null,
      ratio:labelRatio(j?.options?.ratio||'auto'),
      ack:false,
    };
    if(j||im._infoRefs)next.refs=nextRefs;
    let restoredFolderName='';
    if(shouldRestoreFolder){
      const folderId=im._infoFolder?.id||im.folder_id||'';
      if(folderId&&folderId!=='untemplated'){
        const fname=im._infoFolder?.name||globalThis.StudioFolders?.node(folderId)?.name||coll(folderId)?.name||'';
        next.folderId=folderId;
        next.folderName=fname||null;
        restoredFolderName=fname;
      }
    }
    Object.assign(S.composer,next);
    S.mode='gen';
    await closeOverlays();
    if(S.tab==='create')renderPage();else await go('create');
    saveDraft();
    flashChip();
    const parts=['已载入提示词'];
    if(next.refs?.length)parts.push(`带回 ${next.refs.length} 张参考图`);
    if(restoredFolderName)parts.push(`保存到「${restoredFolderName}」`);
    toast(parts.join(' · '));
  }
  function modelName(id){return models.find(m=>m.id===id)?.name||id||'模型';}
  function taskAdapter(){return {api,modelName,labelRatio,labelSize,folderName:fid=>folderLabelFor({folder_id:fid},null),imageChannelSummary,textModelUsed,textModelSummary,task,planHTML,budget,bytes,report,openFailure,asset:id=>assets.get(id),latest:id=>details.get(id)||jobs.get(id),accept:j=>{if(j.upscale_plan)details.set(j.id,j);rememberJob(j);projectBatches();}};}
  function taskInfo(id,showLog=false){return StudioTasks.open(id,taskAdapter(),{showLog});}
  function planKey(im,f){return `${im.id}:${factor(f)}:${config.max_attempts}`;}
  function getPlan(im,f){const k=planKey(im,f);if(plans.has(k))return plans.get(k);if(!planPending.has(k)){const promise=api(`/api/assets/${im.id}/upscale-plan?factor=${factor(f)}`).then(p=>{plans.set(k,p);refresh();for(const L of $$('#layers .sheet-layer[data-up-source]'))if(L.dataset.upSource===im.id)paintSheetPlan(L);}).catch(error=>{plans.set(k,{error:error.message});refresh();}).finally(()=>planPending.delete(k));planPending.set(k,promise);}return null;}
  function makeUp(im,f){
    const p=getPlan(im,f);
    if(!p?.stages)return null;
    const edits=StudioTilePlans.layouts(im.id,f);
    const levels=p.stages.map(stage=>StudioTilePlans.describe(stage,edits.find(s=>s.level===stage.index)));
    return {factor:f,calls:levels.reduce((n,s)=>n+s.budget.images+s.budget.reviews,0),
      levels:levels.map(s=>({from:s.input_size,to:s.output_size}))};
  }
  function cutSvg(s,source,previous){
    if(s.custom_layout && !s.custom){
      const url=s.preview_url ? s.layout_url : picture(source);
      return url?'<img class="plan-cut" src="'+esc(url)+'" alt="'+(s.preview_url?'已执行的自定义切法':'自定义切图原图')+'">':'';
    }
    const [w,h]=s.input_size,cuts=s.cuts||{},old=previous?.cuts||{},lines=(cuts.x||[]).map(x=>`M${x} 0V${h}`).concat((cuts.y||[]).map(y=>`M0 ${y}H${w}`)).join(' '),older=(old.x||[]).map(x=>`M${x*2} 0V${h}`).concat((old.y||[]).map(y=>`M0 ${y*2}H${w}`)).join(' ');
    return `<svg class="plan-cut" viewBox="0 0 ${w} ${h}" role="img" aria-label="第 ${s.index} 级切法：${s.columns} 列 ${s.rows} 行，${s.tile_count} 块"><image href="${esc(s.preview_url||picture(source))}" width="${w}" height="${h}" preserveAspectRatio="none"/><path d="${older}" stroke="#e5a45b" stroke-dasharray="5 4" fill="none" vector-effect="non-scaling-stroke"/><path d="${s.custom?StudioTilePlans.previewPaths(s):lines}" stroke="#fffefa" stroke-width="1.5" fill="none" vector-effect="non-scaling-stroke"/></svg>`;}
  function budget(b){return b?`${b.images} 次生图 + ${b.reviews} 次验收`:'—';}
  function planHTML(im,f,provided){if(!im&&!provided)return '<p class="note">尚无可用的原图或分级检查点</p>';const p=provided||getPlan(im,f);if(!p)return '<div class="up-plan"><div><span class="muted">正在计算切法、尺寸与调用预算…</span></div></div>';if(p.error)return `<div class="up-plan"><div class="danger">${esc(p.error)}</div></div>`;
    const custom=provided?[]:StudioTilePlans.layouts(im.id,f);
    const levels=p.stages.map(s=>StudioTilePlans.describe(s,custom.find(v=>v.level===s.index)));
    const stages=levels.map((stage,index)=>{
      const local=stage.local_tile_count?`<span>${stage.local_tile_count} 块平滑背景 · 本地双线性插值</span>`:'';
      const actual=stage.actual_size?`<span>实际 ${stage.actual_size.join('×')}</span>`:'';
      return `<div class="plan-level">${cutSvg(stage,im,p.stages[index-1])}<span class="plan-level-copy"><b>第 ${stage.index} 级 · ${(stage.custom||stage.custom_layout)?'自定义':stage.columns+'×'+stage.rows} · ${stage.tile_count} 块</b><span>${stage.input_size.join('×')} → ${stage.output_size.join('×')}</span><span>${budget(stage.budget)}</span>${local}${actual}${provided?'':StudioTilePlans.entry(im.id,f,stage)}</span></div>`;
    }).join('');
    const total=levels.reduce((v,s)=>({images:v.images+s.budget.images,reviews:v.reviews+s.budget.reviews}),{images:0,reviews:0});
    return `<div class="up-plan">${stages}<div class="tot"><span>总预算</span><b>${budget(total)}</b></div><div class="tot"><span>预期最终</span><b>${p.output_size.join('×')}</b></div>${p.actual_size?`<div class="tot"><span>实际最终</span><b>${p.actual_size.join('×')}</b></div>`:''}<div><span class="muted">含重试最多 ${custom.length?total.images*config.max_attempts+total.reviews:p.budget.max_calls} 次调用 · 每级重新切图；平滑背景检测后扣除对应生图预算</span></div></div>`;
  }
  function paintSheetPlan(L){if(!$('#up-plan',L))return;const im=assets.get(L.dataset.upSource),p=im&&getPlan(im,L.dataset.f);setHTML($('#up-plan',L),planHTML(im,L.dataset.f));const btn=$('[data-act="up-go"]',L);btn.disabled=!p?.stages;}
  function upscaleSheet(id){const im=assets.get(id);if(!im)return;const f=S.settings.upscale.factor,scope=StudioUpscalePrompts.newScope();
    return openSheet({title:'发送到超分',cls:'up-entry-sheet',html:`<div class="up-entry-workspace"><main><div class="up-src"><img src="${src(im)}" alt=""><div><b>${esc(im.name)}</b><span>${im.w} × ${im.h}</span></div></div><div class="field-label">面积倍率</div><div class="opts" id="upo">${Object.keys(FACTORS).map(v=>`<button class="opt tall${v===f?' on':''}" data-act="up-f" data-v="${v}">${v}<small>宽高 ×${2**FACTORS[v]} · ${FACTORS[v]} 级</small></button>`).join('')}</div><div id="up-plan"></div></main><aside><div class="field-label">任务统一要求</div><textarea class="input" id="up-inj" rows="3" maxlength="12000" placeholder="统一细节、材质与画风；留空按原图保真增强">${esc(S.settings.upscale.injection)}</textarea>${StudioUpscalePrompts.entry(scope,{source:id})}<p class="note">每级重新切图，通过验收后进入下一级。失败会保留已完成图块。</p><button class="primary" data-act="up-go" data-id="${id}" disabled>加入任务${icon('arrow',18)}</button></aside></div>`,onMount:L=>{L.dataset.f=f;L.dataset.upSource=id;L.dataset.promptScope=scope;L.cleanup=()=>StudioUpscalePrompts.release(scope);paintSheetPlan(L);}});}
  function upscaleInput(id,f,inj,scope='upscale',promptOptions=null){
    return {factor:factor(f),...(S.composer.imageBackend?{image_backend:S.composer.imageBackend}:{}),
      tile_layouts:scope==='reroll'?(promptOptions?.tile_layouts||[]):StudioTilePlans.layouts(id,f),upscale_requirements:inj||'',
      ...(promptOptions||StudioUpscalePrompts.entryValue(scope)),model:S.composer.model,effort:S.composer.effort};
  }
  async function startUpscale(id,f,inj,onAccepted,scope='upscale',promptOptions=null){
    const result=await submit(`/api/assets/${id}/upscale`,upscaleInput(id,f,inj,scope,promptOptions),onAccepted);
    if(!onAccepted)toast(`${f} 超分已加入任务`,{action:'查看',run:()=>goBatch(result.batch_id)});
    return result;
  }
  function upDetail(id){return taskInfo(id);}
  async function cloneUpscale(id){
    const job=await api('/api/upscale/jobs/'+id),source=job.options.source_asset_id||job.source_image?.id;
    if(!source)throw new Error('原图尚未生成，请在原图可用后复制任务');
    if(job.source_image?.id)rememberAsset(job.source_image);
    S.upc={src:source,factor:job.options.stitch+'×',inj:job.options.upscale_requirements??job.options.upscale_injection??'',policy:{...(job.options.upscale_prompts?.policy||{append_system:S.settings.upscale.appendSystem,include_source_context:S.settings.upscale.includeSourceContext})}};
    await closeOverlays();if(S.coll)await back();S.mode='up';if(S.tab==='create')renderPage();else await go('create');saveDraft();toast('已复制要求与原图；新任务采用当前系统模板，不复用旧任务图块');
  }
  function setComposerRefs(refs){const maxRef=typeof StudioChannels!=='undefined'?StudioChannels.maxReferences():8;S.composer.refs=[...new Set(refs)].slice(0,maxRef);refresh();saveDraft();}
  function pickerSheet(opt={}){return StudioPicker.open(opt,{api,asset:id=>assets.get(id),remember:rememberAsset,project:projectImages,commit:setComposerRefs,report});}

  function avatar(){return account.avatar_url?`<img class="avatar-image" src="${esc(account.avatar_url)}" alt="">`:esc(account.username?.slice(0,1).toUpperCase());}
  function appearanceHTML(){return `<div class="s-row col">${lbl('主题色','选中项、开关与强调色')}<div class="accent-options">${['#5d7350','#3973bf','#8362b1','#bb5277','#b16b2d','#26807b'].map(color=>`<button class="accent-swatch" data-act="accent-set" data-color="${color}" data-layout="--swatch:${color}" aria-label="主题色 ${color}" aria-pressed="${S.settings.appearance.accent.toLowerCase()===color}">${icon('check',16)}</button>`).join('')}<label class="accent-custom">自定义<input type="color" id="accent-custom" aria-label="自定义主题色" value="${S.settings.appearance.accent}"></label></div><span class="accent-sample">已选择 · <span id="accent-value">${S.settings.appearance.accent}</span></span></div>`;}
  function materialHTML(){
    const mode=globalThis.StudioGlassDesign?.mode();
    return mode ? `<div class="s-row col">${lbl('材质预览','只影响当前地址；实体模式立即停用折射。')}<div class="material-mode" role="group" aria-label="材质预览">${[['glass','玻璃'],['solid','实体']].map(([key,label])=>`<button type="button" data-act="material-mode" data-mode="${key}" aria-pressed="${key===mode}">${label}</button>`).join('')}</div></div>`+(globalThis.StudioCardWallpaper?.controlsHTML()||'') : '';
  }
  function paintAccent(){for(const el of $$('[data-act="accent-set"]'))el.setAttribute('aria-pressed',String(el.dataset.color===S.settings.appearance.accent));const input=$('#accent-custom');if(input)input.value=S.settings.appearance.accent;const label=$('#accent-value');if(label)label.textContent=S.settings.appearance.accent;}
  function settingsHTML(){const st=S.settings,ef=(models.find(m=>m.id===config.model)?.efforts||[config.effort]).map(v=>[v,v]),qef=(models.find(m=>m.id===(st.quick.model||config.model))?.efforts||[st.quick.effort]).map(v=>[v,v]);
  return `<header class="top scr-top"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon("back")}</button><h1>设置</h1><span class="grow"></span><span class="saved" id="saved">${icon("check",14)}已保存</span></header>
<div class="scroll set-scroll">
${group("set-account","账户",`<button class="s-row" data-act="account-edit"><span class="prof"><span class="avatar" data-user-avatar>${avatar()}</span>${lbl(esc(account.username),"管理员 · 本设备已登录")}</span></button>${sLink("更换头像","","avatar-edit")}${sLink("修改密码","","password")}${sLink("退出其他设备",Math.max(0,account.session_count-1)+" 台","sessions")}`)}
${group("set-image-source","图片渠道",typeof StudioChannels!=='undefined'?StudioChannels.settingsListHTML('image'):sLink("管理图片渠道","","channels-image"),`<p class="g-foot">ChatGPT 订阅账号与第三方图片渠道统一在此管理；点行可授权、自检或编辑，已提交任务保留提交时的配置快照。</p>`)}
${group("set-text-source","语言模型",typeof StudioChannels!=='undefined'?StudioChannels.settingsListHTML('text'):sLink("管理语言模型","","channels-text"),`<p class="g-foot">启用后，润色与超分视觉验收将使用所选语言模型，不再依赖订阅文本通道。</p>`)}
${group("set-proxy","网络与出站代理",sLink("出站代理",`<span data-proxy-summary>${esc(typeof StudioChannels!=='undefined'?StudioChannels.proxySummary():'未启用（直连）')}</span>`,"outbound-proxy"),`<p class="g-foot">按需为 Codex CLI、第一方直连与第三方渠道开启代理，可配置排除列表或在单渠道高级设置中强制直连。</p>`)}
${group("set-backend","订阅与全局生成参数",sSeg("imageBackend.transport",[["images","图片直连"],["responses","Responses 流式"],["cli","CLI 兼容"]],"订阅生成通道")+sSeg("imageBackend.image_model",StudioQuickSettings.imageModels,"订阅图片模型")+sSeg("imageBackend.quality",[["auto","自动"],["low","低"],["medium","中"],["high","高"],["xhigh","极高"],["max","最大"]],"默认请求质量")+sStep("imageBackend.partial_images","显影帧数","0 为关闭；第三方渠道需开启流式显影",0,3)+sSwitch("imageBackend.fallback","允许订阅通道降级至 CLI","仅在确定未生成时切换"),`<p class="g-foot">第三方渠道的质量档与流式能力在各自渠道配置中独立管理。</p>`)}
${group("set-defaults","生成默认值",sSeg("defaults.ratio",["1:1","3:2","2:3","16:9","9:16","自动"].map(v=>[v,v]),"画幅")+sStep("defaults.count","数量","每张为独立会话",1,20)+sLink("润色 / 验收 / CLI 文本模型",esc(modelName(config.model)),"model-settings")+sSeg("defaults.effort",ef,"文本模型思考强度")+sSwitch("defaults.polish","帮我润色","默认关闭"),`<p class="g-foot">新建创作和“恢复默认值”使用这些参数；参数面板里的“设为默认”会写回这里。</p>`)}
${group("set-quick","速改",sSwitch("quick.keepSpec","保持原图规格","画幅与尺寸跟随原图")+sSwitch("quick.useRef","以原图为参考","关闭后只按文字重新生成")+sSeg("quick.into",[["same","原列表"],["none","无模板"]],"结果归入")+sLink("模型",esc(st.quick.model?modelName(st.quick.model):"跟随生成设置"),"model-quick")+sSeg("quick.effort",qef,"思考强度","速改通常不需要最高强度")+sSwitch("quick.notify","完成后提示","带“查看”按钮的提示"),`<p class="g-foot" id="qe-preview">${quickPreview()}</p>`)}
${group("set-upscale","超分",sSeg("upscale.factor",Object.keys(FACTORS).map(v=>[v,`${v} · ${FACTORS[v]} 级`]),"默认倍率")+sSwitch("upscale.autoSelect","失败时预选问题块","打开失败处理时自动勾选")+sSwitch("upscale.appendSystem","默认拼接超分系统提示","每个入口仍可单独选择")+sSwitch("upscale.includeSourceContext","默认附带原图历史描述","作为背景，不重复执行历史编辑")+sLink("默认任务统一要求",esc(st.upscale.injection.slice(0,12))+"…","inj-edit"))}
${group("set-queue","任务队列",sStep("concurrency","并发会话","生成、速改与超分子块共用",1,4)+sStep("maxAttempts","单块最多尝试","临时错误退避重试；鉴权与额度错误立即停止",1,5)+sSwitch("notify","完成与失败提示"))}
${group("set-prompts","生成与润色提示词",['call','polish'].map(k=>sLink(PROMPT_META[k][0],`<span id="pb-${k}">${promptBadge(k)}</span>`,"prompt-edit",`data-k="${k}"`)).join(""),`<p class="g-foot">只影响之后的新任务；已提交的任务保留配置快照。</p>`)}
${group("set-upscale-prompts","超分系统提示词",StudioUpscalePrompts.settingsHTML(),`<p class="g-foot">图块、拼接格式、重试反馈、验收与产物协议分别配置，提交时冻结完整版本。</p>`)}
${group("set-appearance","外观",sSeg("appearance.mode",[["system","跟随系统"],["light","浅色"],["dark","暗色"]],"颜色模式")+appearanceHTML()+materialHTML())}
${group("set-display","显示",sSeg("motion",[["system","跟随系统"],["reduce","减少动效"],["full","完整动效"]],"动效"))}
${group("set-storage","服务器存储",`<div id="server-storage"><p class="note">正在读取空间使用情况…</p></div>`)}
${group("set-portable","个人偏好",sLink("迁移偏好与提示词","JSON","portable-settings")+sLink("已固定的快捷设置",String(st.quickSettings?.length||0)+" 项","quick-review"))}
${group("set-more","其他",sLink("最近删除","","trash")+sLink("安装应用","Android / 主屏幕","install"))}
<div class="g-card" data-layout="margin-bottom:12px"><button class="s-row danger" data-act="logout">退出登录</button></div>
<p class="g-foot" data-layout="text-align:center">Image Studio</p>
</div>`;}

  function meSheet(){openSheet({html:`<div class="sheet-hd"><button class="avatar" data-user-avatar data-act="avatar-edit" aria-label="更换头像" data-layout="width:48px;height:48px;font-size:18px">${avatar()}</button><div><b>${esc(account.username)}</b><span>${setup.authenticated?'订阅已连接':'订阅未连接'} · ${S.settings.concurrency} 路并发</span></div></div><button class="menu-row" data-act="settings">${icon('sliders',20)}<span>设置</span><span class="rt">账户、默认值、调用提示词</span></button><button class="menu-row" data-act="reconnect">${icon('refresh',20)}<span>重新连接工作台</span></button><button class="menu-row" data-act="trash">${icon('archive',20)}<span>最近删除</span></button><button class="menu-row" data-act="install">${icon('phone',20)}<span>安装应用</span></button><div class="menu-sep"></div><button class="menu-row danger" data-act="logout">${icon('logout',20)}<span>退出登录</span></button>`});}
  let settingsVersion=0,confirmedPreferences={};
  function settingsPayload(){const d=S.settings.defaults,q=S.settings.quick,u=S.settings.upscale;return {
    concurrency:S.settings.concurrency,max_attempts:S.settings.maxAttempts,model:config.model,effort:d.effort,
    defaults:{...prefs.defaults,ratio:ratio(d.ratio),count:d.count,size:size(d.size),transparent:d.transparent,polish:d.polish,stitch:factor(d.stitch)},
    quick:{...prefs.quick,keep_spec:q.keepSpec,use_ref:q.useRef,use_source_template:q.into==='same',effort:q.effort,notify:q.notify},
    upscale:{...prefs.upscale,factor:factor(u.factor),auto_select:u.autoSelect,default_injection:u.injection,append_system:u.appendSystem,include_source_context:u.includeSourceContext},
    appearance:S.settings.appearance,motion:S.settings.motion!=='reduce',motion_mode:S.settings.motion,notify:S.settings.notify,image_backend:S.settings.imageBackend,image_prompt:S.settings.prompts.call,polish_text_prompt:S.settings.prompts.polish,stitch_prompt:S.settings.prompts.tile};}
  function settingChanged(p){const version=++settingsVersion,all=settingsPayload(),el=topScreen(),sv=el&&$('#saved',el);if(sv){sv.innerHTML='保存中…';sv.classList.add('on');}
    if(p==='motion')applyMotion();if(p.startsWith('appearance'))StudioTheme.apply(S.settings.appearance);if(p.startsWith('quick')){updQuickMeta();const qp=el&&$('#qe-preview',el);if(qp)qp.textContent=quickPreview();}
    const fields={concurrency:['concurrency'],maxAttempts:['max_attempts'],notify:['notify'],appearance:['appearance'],motion:['motion_mode'],imageBackend:['image_backend'],defaults:['defaults','model','effort'],quick:['quick'],upscale:['upscale'],prompts:['image_prompt','polish_text_prompt','stitch_prompt']};
    const chosen=new Set(p==='defaults'?['defaults','model','effort','image_backend']:(fields[p.split('.')[0]]||[]));
    for(const key of Object.keys(all))if(JSON.stringify(all[key])!==JSON.stringify(confirmedPreferences[key]))chosen.add(key);
    const payload=Object.fromEntries([...chosen].map(key=>[key,all[key]]));
    const promise=saveQueue.catch(()=>{}).then(()=>api('/api/settings',{method:'PATCH',body:payload}));saveQueue=promise;
    promise.then(()=>{Object.assign(confirmedPreferences,JSON.parse(JSON.stringify(payload)));prefs={...prefs,...payload};for(const key of ['effort','concurrency','max_attempts'])if(key in payload)config[key]=payload[key];if(version===settingsVersion&&sv?.isConnected){sv.innerHTML=icon('check',14)+'已保存';sv.classList.remove('save-error');setTimeout(()=>sv.classList.remove('on'),1400);}refresh();}).catch(error=>{if(sv?.isConnected){sv.textContent='保存失败 · '+error.message;sv.classList.add('save-error');}report(error);});return promise;}
  async function reloadPreferences({render=true}={}){
    await saveQueue.catch(()=>{});
    mapSettings(await api('/api/settings'));
    if(!render)return;
    const screen=Array.from(document.querySelectorAll('#screens .settings')).at(-1);
    if(screen?.isConnected){const scroll=screen.querySelector('.set-scroll')?.scrollTop||0;screen.innerHTML=settingsHTML();hydrateIcons(screen);screen.querySelector('.set-scroll').scrollTop=scroll;await refreshSettings(screen);}
    renderPage();
  }
  async function refreshSettings(el){
    if(!el?.isConnected)return;
    const local=$('#cache-txt',el)?refreshLocalCache(el).catch(report):null;
    try{
      const storage=await api('/api/storage');
      if(!el.isConnected)return;
      renderStorage(storage,el);
      renderCacheList(storage,el);
    }catch(error){report(error);}
    await local;
  }
  async function refreshLocalCache(el){
    const cache=await StudioImages.status();
    if(!el?.isConnected)return;
    S.settings.cache={mb:(cache.bytes||0)/1048576,files:cache.count||0};
    const text=$('#cache-txt',el),bar=$('#cache-bar',el);
    if(text)text.textContent=S.settings.cache.mb.toFixed(1)+' MB / 192 MB · '+S.settings.cache.files+' 个文件';
    if(bar)bar.style.width=Math.min(100,S.settings.cache.mb/192*100)+'%';
  }
  function renderStorage(st,el){
    const slot=$('#server-storage',el);
    if(!slot)return;
    const used=st.bytes||0;
    const free=st.available_bytes??Math.min(st.free_bytes||0,st.limit_bytes?Math.max(0,st.limit_bytes-used):Infinity);
    const capacity=used+free,total=st.disk_total_bytes||used+(st.free_bytes||0),other=Math.max(0,total-used-(st.free_bytes||0));
    const width=(n,d)=>Math.min(100,Math.max(0,n/Math.max(1,d)*100));
    const breakdown=st.breakdown??(used?[{key:'system',label:'工作台已用',bytes:used}]:[]);
    let collections=0;
    const parts=breakdown.map(item=>({...item,tone:item.key.startsWith('collection:')?'collection-'+ ++collections:item.key}));
    const legend=[...parts,{label:'工作台可用',tone:'available',bytes:free}];
    const tasks=st.tasks||[],clearable=tasks.filter(task=>task.clearable);
    slot.innerHTML=`<div class="storage-meter">
      <div><div class="storage-scale">服务器总空间<b>${bytes(total)}</b></div><div class="storage-track" role="img" aria-label="服务器总空间 ${bytes(total)}，其他占用 ${bytes(other)}，工作台 ${bytes(used)}，磁盘可用 ${bytes(st.free_bytes)}"><i class="other" data-layout="width:${width(other,total)}%"></i><i class="used" data-layout="width:${width(used,total)}%"></i></div></div>
      <div><div class="storage-scale">本工作台额度<b>${bytes(used)} 已用 · ${bytes(free)} 可用</b></div><div class="storage-track storage-stacked" aria-hidden="true">${legend.map(item=>`<i class="storage-part" data-tone="${esc(item.tone)}" data-layout="width:${width(item.bytes,capacity)}%"></i>`).join('')}</div></div>
      <ul class="storage-breakdown" aria-label="工作台空间占用">${legend.map(item=>`<li><i class="storage-part" data-tone="${esc(item.tone)}" aria-hidden="true"></i><span>${esc(item.label)}</span><b>${bytes(item.bytes)}</b></li>`).join('')}</ul>
      <p class="note">${st.limit_bytes?'上限 '+bytes(st.limit_bytes):'未设置工作台上限'}。可用量取剩余额度与磁盘空闲中的较小值。</p>
      <div class="storage-limit"><label for="storage-limit">上限（GB，0 为不限）</label><input class="input" id="storage-limit" type="number" min="0" step="0.1" value="${(st.limit_bytes||0)/1073741824}"><button class="pill-btn" data-act="storage-limit">保存</button></div></div>
      ${sLink('缓存管理',tasks.length?bytes(tasks.reduce((sum,task)=>sum+task.bytes,0)):'','storage-caches','','查看超分任务与本机图片缓存')}
      <button class="s-row" data-act="clear-caches" ${clearable.length?'':'disabled'}>${lbl('清空缓存',`${clearable.length} 个已结束的超分任务`)}<span class="s-r">${icon('trash',16)}</span></button>
      <button class="s-row" data-act="empty-trash">${lbl('清空回收站',`${st.trash.assets} 张图片 · ${st.trash.collections} 个列表`)}<span class="s-r">${icon('trash',16)}</span></button>`;
  }
  function renderCacheList(st,el){
    const slot=$('#task-cache-list',el);
    if(!slot)return;
    const tasks=st.tasks||[];
    slot.innerHTML=tasks.length?tasks.map(task=>`<button class="s-row" data-act="clear-task-cache" data-id="${esc(task.id)}" ${task.clearable?'':'disabled'}>${lbl(esc(task.prompt||'超分任务'),task.clearable?'点按清理中间文件':'任务进行中')}<span class="s-r">${bytes(task.bytes)}${icon('chevr',16)}</span></button>`).join(''):'<p class="empty">暂无超分任务缓存</p>';
  }
  async function openCacheScreen(){
    const el=openScreen(`<header class="top scr-top"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon('back')}</button><h1>缓存管理</h1></header><div class="scroll set-scroll">
      ${group('cache-upscale','超分任务缓存','<div id="task-cache-list"><p class="note cache-loading">正在读取缓存…</p></div>','<p class="g-foot">清理中间文件后，重试需要重新生成图块。图库作品和任务记录仍可查看。</p>')}
      ${group('cache-local','本机图片缓存',`<div class="s-row col"><div class="local-cache-row">${lbl('图片缓存','<span id="cache-txt">正在读取…</span>')}<button class="pill-btn" id="cache-btn" data-act="cache-clear">清理</button></div><div class="cache-bar"><i id="cache-bar"></i></div></div>`)}
      </div>`,{cls:'cache-screen'});
    await refreshSettings(el);
  }
  async function updateCacheViews(storage){
    try{
      const value=storage||await api('/api/storage');
      for(const screen of $$('#screens .screen')){
        if(screen.style.pointerEvents==='none')continue;
        renderStorage(value,screen);
        renderCacheList(value,screen);
      }
    }catch(error){report(error);}
    refreshData().catch(error=>{if(error.name!=='AbortError')report(error);});
  }
  function confirmSheet(title,text,label,run){const L=openSheet({title,html:`<p class="note">${esc(text)}</p><button class="primary danger-soft" id="confirm-operation">${esc(label)}</button>`}),revision=L.dataset.revision,key='confirm:'+uid('op');$('#confirm-operation',L).onclick=async()=>{const btn=$('#confirm-operation',L);if(StudioFeedback.busy(key))return;try{await StudioFeedback.run(key,btn,async()=>{await run();await closeOwnedSheet(L,revision);});}catch(e){report(e);}};return L;}
  async function trash(){const el=openScreen(`<header class="top scr-top"><button class="icon-btn" data-act="scr-back" aria-label="返回">${icon('back')}</button><h1>最近删除</h1><span class="grow"></span><button class="ghost-btn danger" data-act="empty-trash">清空</button></header><div class="scroll set-scroll" id="trash-content"><p class="note">正在读取…</p></div>`,{cls:'trash-screen'});let offset=0,loadRevision=0;const operationKey='trash:'+uid('op');
    async function load(){const revision=++loadRevision,requestedOffset=offset,[as,cs]=await Promise.all([api(`/api/assets?kind=all&deleted=true&limit=100&offset=${requestedOffset}`),api(globalThis.StudioFolders?'/api/library/trash':'/api/collections?deleted=true')]);if(!el.isConnected||revision!==loadRevision)return;const slot=$('#trash-content',el);if(!requestedOffset)slot.innerHTML=cs.items.map(c=>`<div class="s-row">${lbl(esc(c.name),'已删除的列表')}<button class="pill-btn" data-restore-coll="${c.id}">恢复</button></div>`).join('');slot.insertAdjacentHTML('beforeend',as.items.map(a=>`<div class="s-row"><img class="trash-thumb" src="${esc(a.thumbnail)}" alt="">${lbl(esc(a.name),`${a.width} × ${a.height}`)}<button class="pill-btn" data-restore-img="${a.id}">恢复</button></div>`).join(''));offset=requestedOffset+as.items.length;let more=$('[data-trash-more]',el);more?.remove();if(offset<as.total)slot.insertAdjacentHTML('beforeend','<button class="secondary load-more" data-trash-more>加载更多</button>');if(!as.total&&!cs.items.length)slot.innerHTML='<p class="empty">最近删除为空</p>';}
    trashRefresh.set(el,async()=>{offset=0;await load();});
    el.addEventListener('click',async e=>{
      const button=e.target.closest('[data-restore-img],[data-restore-coll],[data-trash-more]');if(!button||StudioFeedback.busy(operationKey))return;
      const peers=$$('[data-restore-img],[data-restore-coll],[data-trash-more],[data-act="empty-trash"]',el).filter(b=>b!==button).map(b=>[b,b.disabled]);for(const [b] of peers)b.disabled=true;
      try{await StudioFeedback.run(operationKey,button,async()=>{if(button.hasAttribute('data-trash-more')){await load();return;}
        if(globalThis.StudioFolderActions&&button.dataset.restoreColl)await StudioFolderActions.write({action:'restore',folder:button.dataset.restoreColl});else await post(button.dataset.restoreImg?`/api/assets/${button.dataset.restoreImg}/restore`:`/api/collections/${button.dataset.restoreColl}/restore`);
        try{if(button.dataset.restoreImg){const data=await api('/api/assets/'+button.dataset.restoreImg+'/info');rememberAsset(data.asset,data.job);}await refreshData();offset=0;await load();toast('已恢复');}
        catch(error){toast('已恢复，列表暂未刷新，请重新打开最近删除',{ms:5000});}
      });}catch(error){report(error);}finally{for(const [b,disabled] of peers)if(b.isConnected)b.disabled=disabled;}
    });await load();}
  function accountEditor(){const L=openSheet({title:'账户名称',html:`<form id="account-form"><div class="field-label">用户名</div><input class="input" name="username" value="${esc(account.username)}" minlength="2" maxlength="64" autocomplete="username" required><div class="field-label">当前密码</div><input class="input" name="current_password" type="password" autocomplete="current-password" required><p class="form-err"></p><button class="primary" type="submit">保存账户名称</button></form>`}),revision=L.dataset.revision;bindPendingForm($('#account-form',L),'form:account-name',async values=>{await api('/api/account',{method:'PATCH',body:values});account=await api('/api/account');await closeOwnedSheet(L,revision);renderPage();toast('账户名称已保存，其他设备已退出');});}
  function passwordSheet(){const L=openSheet({title:'修改密码',html:'<form id="password-form"><div class="field-label">当前密码</div><input class="input" name="current" type="password" autocomplete="current-password" required><div class="field-label">新密码</div><input class="input" name="password" type="password" autocomplete="new-password" minlength="10" maxlength="256" required><p class="form-err"></p><button class="primary" type="submit">保存密码</button></form>'}),revision=L.dataset.revision;bindPendingForm($('#password-form',L),'form:password',async values=>{await post('/api/auth/password',values);await closeOwnedSheet(L,revision);toast('密码已修改，其他设备已退出');});}
  async function connection(accountId=null){const L=openSheet({title:'连接 ChatGPT 订阅',stack:true,html:'<p class="note">正在检查服务器连接…</p>'});await paintConnection(L,accountId);}
  async function paintConnection(L,accountId=null){
    const query=accountId?('?account_id='+encodeURIComponent(accountId)):'';
    const initial=L.dataset.revision,d=await api('/api/setup/status'+query);
    if(!L.isConnected||L.style.pointerEvents==='none'||initial!==L.dataset.revision)return;
    if(!accountId||d.account_id===setup.account_id){setup=d;S.disconnected=!d.authenticated;updateChrome();}
    if(Array.isArray(d.codex_accounts))S.settings.codexAccounts=d.codex_accounts;
    const sheetTitle=accountId&&d.account_name?`连接订阅 · ${d.account_name}`:'连接 ChatGPT 订阅';
    swapSheet(L,sheetTitle,`<p class="note" id="connect-state">${d.authenticated?'ChatGPT 已连接':'尚未连接 ChatGPT'} · ${esc(d.version||'')}</p><div id="login-status">${loginStatusHTML(d.login)}</div><div class="btn-row"><button class="secondary" data-connect="browser">浏览器授权</button><button class="secondary" data-connect="device">设备码授权</button></div><p class="note">授权使用服务器的 Codex CLI。设备码和链接以服务器实际返回为准。</p><label class="field-label">授权回调地址</label><input class="input" id="oauth-callback" placeholder="粘贴浏览器最终跳转的完整地址"><button class="secondary" data-connect="callback">完成浏览器回调</button><div class="btn-row"><button class="secondary" data-connect="refresh">刷新状态</button><button class="secondary" data-connect="cancel">取消本次授权</button></div>`,()=>{
      let timer,generation=0;const revision=L.dataset.revision,key='subscription-action',valid=()=>L.isConnected&&L.dataset.revision===revision&&L.style.pointerEvents!=='none';L.cleanup=()=>clearTimeout(timer);
      const check=async()=>{
        if(!valid())return;if(StudioFeedback.busy(key)){timer=setTimeout(check,1000);return;}
        const observed=generation;
        try{const st=await api('/api/setup/status'+query);if(!valid()||observed!==generation)return;if(StudioFeedback.busy(key)){timer=setTimeout(check,1000);return;}
          if(!accountId||st.account_id===setup.account_id){setup=st;S.disconnected=!st.authenticated;updateChrome();}
          if(Array.isArray(st.codex_accounts))S.settings.codexAccounts=st.codex_accounts;
          $('#login-status',L).innerHTML=loginStatusHTML(st.login);$('#connect-state',L).textContent=st.authenticated?'ChatGPT 已连接':st.login.running?'正在等待官方授权':'尚未连接 ChatGPT';
          if(st.authenticated&&accountId)reloadPreferences().catch(()=>{});
          if(st.login.running)timer=setTimeout(check,2000);
        }catch(error){if(valid())report(error);}
      };
      L.onclick=async event=>{
        const button=event.target.closest('[data-connect]');if(!button||StudioFeedback.busy(key)||!valid())return;
        generation++;clearTimeout(timer);
        const mode=button.dataset.connect,callback=$('#oauth-callback',L).value,peers=$$('[data-connect]',L).filter(b=>b!==button).map(b=>[b,b.disabled]);for(const [b] of peers)b.disabled=true;
        try{await StudioFeedback.run(key,button,async()=>{
          if(mode==='browser'||mode==='device'){const body=accountId?{mode,account_id:accountId}:{mode};const result=await post('/api/setup/login',body);if(valid()){$('#login-status',L).innerHTML=loginStatusHTML(result);clearTimeout(timer);timer=setTimeout(check,1500);}}
          if(mode==='callback')await post('/api/setup/callback',{url:callback});
          if(mode==='cancel')await post('/api/setup/login/cancel');
          if(mode!=='browser'&&mode!=='device'&&valid()){await paintConnection(L,accountId);if(accountId)await reloadPreferences();}
        });}catch(error){if(valid()){report(error);timer=setTimeout(check,1500);}}finally{for(const [b,disabled] of peers)if(b.isConnected)b.disabled=disabled;}
      };
      if(d.login?.running)timer=setTimeout(check,1500);
    });
  }
  function loginStatusHTML(value){const v=value||{},url=typeof v.url==='string'&&v.url.startsWith('https://auth.openai.com/')?v.url:null;return `${v.output?`<pre class="prompt-box task-log">${esc(v.output)}</pre>`:''}${url?`<a class="primary" href="${esc(url)}" target="_blank" rel="noopener noreferrer">在浏览器中继续授权${icon('arrow',18)}</a>`:''}`;}
  async function loadCollection(cid,more=false){const offset=more?(collectionPages.get(cid)||0):0,data=await api(`/api/jobs?collection=${cid}&limit=100&offset=${offset}`);data.items.forEach(rememberJob);collectionPages.set(cid,offset+data.items.length);projectImages();if(S.coll===cid){refresh();const hint=$('#grid')?.nextElementSibling;if(hint){let button=$('[data-act="collection-more"]',hint.parentElement);if(!button){button=document.createElement('button');button.className='secondary load-more';button.dataset.act='collection-more';hint.before(button);}button.dataset.id=cid;button.textContent='加载更多作品';button.hidden=offset+data.items.length>=data.total;}}}
  async function batchOperation(bid,verb,only){const b=S.batches.find(b=>b.id===bid);if(!b)return;const tasks=b.tasks.filter(t=>!only||t.id===only).filter(t=>verb==='cancel'?['queued','running'].includes(t.status):['failed','cancelled'].includes(t.status));let failed=0;for(const t of tasks){try{await post(`/api/jobs/${t.id}/${verb}`);}catch(e){failed++;report(e);}}await refreshData();toast(failed?`${tasks.length-failed} 项已处理，${failed} 项未完成`:(verb==='cancel'?'已取消':'已重新排队'));}
  async function redraw(){
    const editor=layers.at(-1);
    const im=img(V.list[V.i]),r=V.fitRect||fitRect(im);
    const regions=V.regions.map(g=>({x:Math.round((g.x-r.x)/r.w*im.w),y:Math.round((g.y-r.y)/r.h*im.h),width:Math.round(g.w/r.w*im.w),height:Math.round(g.h/r.h*im.h),prompt:(V.shared?V.sharedText:g.text).trim()}));
    for(const q of regions){q.x=clamp(q.x,0,im.w);q.y=clamp(q.y,0,im.h);q.width=Math.min(q.width,im.w-q.x);q.height=Math.min(q.height,im.h-q.y);if(q.width<16||q.height<16)throw new Error('每个选区的原图宽高至少需要 16 像素');if(!q.prompt)throw new Error('请填写每个选区的重绘要求');}
    const result=await submit(`/api/assets/${im.id}/inpaint`,{regions,model:S.composer.model,effort:S.composer.effort,...(S.composer.imageBackend?{image_backend:S.composer.imageBackend}:{})});
    await traverseHistory(()=>editor?.type==='redraw'&&layers.at(-1)===editor?1:0);
    toast(`${regions.length} 个区域已加入重绘任务`,{action:'查看',run:()=>goBatch(result.batch_id)});
  }

  function renderFailure(bid){return StudioRecovery.render(FX.job,FX.diag,{bid,api,post,assets,planHTML,budget,bytes,report,refreshData,invalidate:id=>details.delete(id)});}
  let failureVersion=0;
  async function openFailure(id){
    const version=++failureVersion,b=S.batches.find(b=>b.id===id),jid=b?.tasks.find(t=>t.raw.options.stitch&&['failed','cancelled'].includes(t.raw.status))?.id||id;
    const wait=openSheet({title:'失败处理',html:'<p class="note"><span class="spin"></span> 正在读取检查点…</p>'}),revision=wait.dataset.revision;
    const valid=()=>version===failureVersion&&wait.isConnected&&wait.style.pointerEvents!=='none'&&wait.dataset.revision===revision;
    try{
      const d=await api('/api/upscale/jobs/'+jid);if(!valid())return;
      if(!['failed','cancelled'].includes(d.status))throw new Error('任务状态已变化，请返回详情查看当前进度。');
      details.set(jid,d);rememberJob(d);projectBatches();const u=upModel(d),stage=d.upscale_plan?.stages?.[u?.cur||0];
      let diagnostic=null,diagnosticError='';
      if(stage?.diagnostic_available){try{diagnostic=await api(`/api/upscale/jobs/${jid}/diagnostics?level=${stage.index}`);}catch(error){diagnosticError='诊断图暂不可用：'+error.message;}}
      else diagnosticError=d.upscale_plan?.cache_cleared?'中间缓存已清理，本级没有可复用的图块。':'本级尚未建立切图检查点。';
      if(!valid())return;
      if(diagnostic&&u)u.levels[u.cur].tiles=diagnostic.tiles.map(t=>({...t,i:t.index,state:{ready:'done',covered:'done'}[t.state]||t.state,stage:0}));
      Object.assign(FX,{job:d,task:{...task(d),up:u},diag:diagnostic,diagnosticError,level:stage?.index||d.recovery?.level||1,comparison:null,jid});
      await back();renderFailure(b?.id||d.batch_id);
    }catch(error){if(valid())swapSheet(wait,'失败处理',`<p class="form-err">${esc(error.message)}</p><button class="secondary" data-act="task-info" data-id="${jid}">返回任务详情</button>`);else report(error);}
  }
  function fxView(t){const lv=t.up.levels[t.up.cur],d=FX.diag,[w,h]=d.input_size;
    if(FX.cmp!==null){const x=lv.tiles.find(x=>x.i===FX.cmp),c=FX.comparison;return `<div class="cmp-bar"><button class="ghost-btn" data-act="fx-cmp-close">${icon('back',14)}全图</button><span>第 ${x.i+1} 块 · <b class="st-${x.state}">${TSTATE[x.state]}</b></span><span class="grow"></span><div class="mini-seg" data-layout="flex-wrap:nowrap"><button data-act="fx-side" data-v="input" class="${FX.side==='input'?'on':''}">输入</button><button data-act="fx-side" data-v="output" class="${FX.side==='output'?'on':''}">输出</button></div></div><div class="cmp side-${FX.side}" data-layout="aspect-ratio:${c?.input_size?.join('/')||'4/3'}"><div class="cmp-l in">${c?`<img src="${esc(c.images.input)}" alt="超分输入（含重叠）">`:'<span>正在读取对比…</span>'}</div><div class="cmp-l out">${c?.images.output?`<img src="${esc(c.images.output)}" alt="模型原始返回">`:`<span>${c?'此块尚未返回':'正在读取对比…'}</span>`}</div><span class="cmp-tag" id="cmp-tag">${FX.side==='input'?'输入（含重叠）':'模型原始返回'}</span></div><p class="fx-cap">${c?`输入 ${c.input_size.join('×')} · 输出 ${c.output_size?.join('×')||'未返回'} · `:''}${esc(x.reason)}</p>`;}
    return `<div class="fx-stage bounded-map pane-${FX.pane}" data-layout="aspect-ratio:${w}/${h}"><img src="${esc(d.images[FX.pane])}" alt="${PANE_CAP[FX.pane]}"><canvas data-failure-map tabindex="0" role="img" aria-label="诊断切图，点击图块选择"></canvas></div><p class="fx-cap">${PANE_CAP[FX.pane]} · 点击切图选择，或在下方按编号选择</p>`;}
  async function compareTile(i){const id=FX.jid,version=failureVersion;FX.cmp=i;FX.side='output';FX.comparison=null;fxRender();const d=await api(`/api/upscale/jobs/${id}/comparison?level=${FX.level}&tile=${i}`);if(FX.jid!==id||FX.cmp!==i||failureVersion!==version||!FX.screen?.isConnected||FX.screen.style.pointerEvents==='none')return;FX.comparison=d;fxRender(FX.screen);$('#fx-view',FX.screen)?.scrollIntoView({block:'start',behavior:RM?'auto':'smooth'});}
  async function fxSubmit(){const el=topScreen(),btn=$('#fx-go',el);if(!FX.sel.size)return;btn.disabled=true;try{const selected=[...FX.sel].sort((a,b)=>a-b);await post(`/api/upscale/jobs/${FX.jid}/redraw`,{level:FX.level,tiles:selected,repair_request:$('#fx-inj',el).value.trim(),repair_template_source:FX.latest?'current':'task',append_system:FX.appendSystem});const bid=FX.bid;await back();await refreshData();S.expanded.add(bid);goBatch(bid);toast(`${selected.length} 块已加入重绘，其余图块保留`);}finally{btn.disabled=false;}}
  function download(id){const im=assets.get(id);if(!im)throw new Error('图片不存在');return StudioDownloads.open(im);}
  async function performAction(k,a,e){const id=a.dataset.id;
    switch(k){
      case 'boot-retry':await boot();break;
      case 'avatar-edit':StudioAvatar.open({api,current:()=>account.avatar_url,updated:url=>{account.avatar_url=url;$$('[data-user-avatar]').forEach(el=>el.innerHTML=avatar());},report});break;
      case 'material-mode':{
        if(!globalThis.StudioGlassDesign?.setMode(a.dataset.mode))break;
        for(const button of $$('[data-act="material-mode"]',a.parentElement))
          button.setAttribute('aria-pressed',String(button===a));
        break;
      }
      case 'accent-set':S.settings.appearance.accent=a.dataset.color;paintAccent();await settingChanged('appearance.accent');break;
      case 'settings':await back();openSettings();break;
      case 'open-channel-settings':await closeOverlays();openSettings('set-image-source');break;
      case 'settings-jump':document.getElementById(a.dataset.to)?.scrollIntoView({block:'start'});break;
      case 'channels-image':case 'channels-text':await reloadPreferences();StudioChannels.manage(k==='channels-image'?'image':'text');break;
      case 'outbound-proxy':await reloadPreferences();StudioChannels.proxySheet();break;
      case 'portable-settings':StudioChannels.portable();break;
      case 'quick-review':openSheet({title:'快捷设置',html:(S.settings.quickSettings||[]).map(pin=>`<div class="s-row">${esc(pin.label||pin.key)} <span>${esc(String(pin.value))}</span></div>`).join('')+'<p class="note">在创作参数中长按选项可固定，在快捷栏长按可改名、排序或移除。</p>'});break;
      case 'image-api':StudioChannels.editCurrent('image');break;
      case 'text-api':StudioChannels.editCurrent('text');break;
      case 'params-reset':Object.assign(S.composer,defaultComposer(),{prompt:S.composer.prompt,refs:S.composer.refs,template:S.composer.template,ack:S.composer.ack});if(a.closest('.sheet-layer'))swapSheet(a.closest('.sheet-layer'),null,paramsBody());refresh();toast('已恢复默认参数');break;
      case 'params-default':{const c=S.composer;if(c.imageBackend)S.settings.imageBackend={...S.settings.imageBackend,...c.imageBackend};Object.assign(S.settings.defaults,{ratio:c.ratio,count:c.count,size:c.size,polish:c.polish,transparent:c.transparent,stitch:c.stitch,effort:c.effort});config.model=c.model;await settingChanged('defaults');toast('已设为默认',{action:'去设置',run:()=>closeOverlays().then(()=>openSettings('set-defaults'))});break;}
      case 'pe-save':{const key=a.dataset.k,text=$('#pe-text').value;if(text.trim().length<20||!text.includes('{prompt}'))throw new Error('至少 20 字符，且必须包含 {prompt}');const old=S.settings.prompts[key];S.settings.prompts[key]=text;try{await settingChanged('prompts');await back();const badge=$('#pb-'+key);if(badge)badge.innerHTML=promptBadge(key);toast('已保存，只影响之后的新任务');}catch(e){S.settings.prompts[key]=old;}break;}
      case 'inj-save':S.settings.upscale.injection=$('#inj-text').value.trim();await settingChanged('upscale.injection');await back();{const r=$('[data-act="inj-edit"] .s-r',topScreen());if(r)r.innerHTML=esc(S.settings.upscale.injection.slice(0,12))+'…'+icon('chevr',16);}break;
      case 'sessions':await post('/api/account/revoke-sessions');account=await api('/api/account');a.querySelector('.s-r').innerHTML='0 台'+icon('chevr',16);toast('其他设备已退出');break;
      case 'password':passwordSheet();break;
      case 'account-edit':accountEditor();break;
      case 'reconnect':if(network){await network.check(true);break;}await connection();break;
      case 'reconnect-set':await connection();break;
      case 'probe':confirmSheet('运行生图检查','会提交一次真实生图检查并使用额度。','开始检查',async()=>{const d=await post('/api/setup/probe');await refreshData();toast('检查已加入任务');});break;
      case 'pause':case 'unpause':await api('/api/settings',{method:'PATCH',body:{paused:k==='unpause'?false:!S.paused}});await refreshData();break;
      case 'cache-clear':if(!a.classList.contains('danger-soft')){a.classList.add('danger-soft');a.textContent='确认清理？';setTimeout(()=>{if(a.isConnected&&a.classList.contains('danger-soft')){a.classList.remove('danger-soft');a.textContent='清理';}},3000);break;}await StudioImages.clear();S.settings.cache={mb:0,files:0};await refreshLocalCache(topScreen());a.classList.remove('danger-soft');a.textContent='清理';toast('本机图片缓存已清理');break;
      case 'storage-limit':{const value=Number($('#storage-limit',topScreen()).value);if(!Number.isFinite(value)||value<0)throw new Error('请输入有效的存储上限');await api('/api/settings',{method:'PATCH',body:{storage_limit_bytes:Math.round(value*1073741824)}});await refreshSettings(topScreen());toast('存储上限已保存');break;}
      case 'empty-trash':{const parent=topScreen();confirmSheet('清空回收站','永久删除最近删除中的图片与列表，释放服务器空间。','永久清空',async()=>{await post('/api/storage/empty-trash',{confirm:'empty-trash'});await refreshData();if(parent?.isConnected){await trashRefresh.get(parent)?.();await refreshSettings(parent);}toast('回收站已清空');});break;}
      case 'storage-caches':await openCacheScreen();break;
      case 'clear-task-cache':
        confirmSheet('清理超分任务缓存','删除本任务的中间图和检查点。此后重试需要重新生成图块。','清理缓存',async()=>{
          await api(`/api/upscale/jobs/${id}/clear-cache`,{method:'POST',body:{},timeout:180000});
          details.delete(id);
          await updateCacheViews();
          toast('任务缓存已清理');
        });
        break;
      case 'clear-caches':
        confirmSheet('清空缓存','清理所有已结束超分任务的中间图和检查点。清理后重试需要重新生成图块。','清空任务缓存',async()=>{
          const result=await api('/api/storage/clear-cache',{method:'POST',body:{confirm:'clear-cache'},timeout:180000});
          [...result.cleared_ids,...result.failed_ids].forEach(jid=>details.delete(jid));
          await updateCacheViews(result.storage);
          const summary=[`已清理 ${result.cleared_ids.length} 个任务`,result.skipped_ids.length&&`跳过 ${result.skipped_ids.length} 个进行中任务`,result.failed_ids.length&&`${result.failed_ids.length} 个清理失败`];
          toast(summary.filter(Boolean).join(' · '));
        });
        break;
      case 'trash':await trash();break;
      case 'install':if(installPrompt){await installPrompt.prompt();installPrompt=null;}else openSheet({title:'安装应用',html:'<p class="note">在浏览器菜单中选择“安装应用”或“添加到主屏幕”。iPhone 请在 Safari 的分享菜单中选择“添加到主屏幕”。</p><a class="primary" href="/downloads/image-studio.apk" download>下载 Android 安装包</a>'});break;
      case 'logout':await post('/api/auth/logout');authenticated=false;clearTimeout(polling);await StudioImages.clear();assets.clear();jobs.clear();batchMap.clear();details.clear();knownStates.clear();login();break;
      case 'tpl-new':tplSaveForm(null);break;
      case 'tpl-save-form':tplSaveForm(a.closest('.sheet-layer'));break;
      case 'tpl-edit':tplSaveForm(a.closest('.sheet-layer'),id);break;
      case 'tpl-preview-ref':openViewer(id,null,{reference:true,ids:[...(tpl(a.dataset.templateId)?.referenceIds||[id])]});break;
      case 'tpl-save':{const t=id&&tpl(id),c=S.composer,L=a.closest('.sheet-layer');const data=await api('/api/templates'+(id?'/'+id:''),{method:id?'PUT':'POST',body:{title:$('#tpl-name',L).value.trim(),text:$('#tpl-text',L).value.trim(),refs:L.dataset.templateRefs?JSON.parse(L.dataset.templateRefs):(t?t.referenceIds:c.refs),options:t?t.options:{ratio:ratio(c.ratio),size:size(c.size),polish:c.polish,transparent:c.transparent,stitch:factor(c.stitch),model:c.model,effort:c.effort}}});if(!t&&$('#bind-sw',L)?.classList.contains('on')){c.template=data.id;c.ack=false;}await back();if(globalThis.StudioFolders){await ensureTemplates(true);await globalThis.StudioFolders.invalidate();}await refreshData();refresh();flashChip();toast('模板已保存');break;}
      case 'tpl-rm-ref':{const L=a.closest('.sheet-layer');L.dataset.templateRefs=JSON.stringify(JSON.parse(L.dataset.templateRefs||'[]').filter(x=>x!==id));a.closest('.ref').remove();break;}
      case 'tpl-delete':confirmSheet('删除模板','删除模板后，已有作品与任务记录仍会保留。','删除模板',async()=>{await api('/api/templates/'+id,{method:'DELETE'});if(S.composer.template===id)S.composer.template=null;if(globalThis.StudioFolders){await ensureTemplates(true);await globalThis.StudioFolders.invalidate();}await refreshData();toast('模板已删除');});break;
      case 'coll-more':{const c=coll(S.coll);openSheet({html:`<div class="sheet-hd"><div><b>${esc(c.name)}</b><span>${c.image_count} 张</span></div></div>${c.template?`<button class="menu-row" data-act="tpl-load" data-id="${c.template}">${icon('book',20)}<span>载入该模板去创作</span></button>`:''}<button class="menu-row" data-act="coll-rename" data-id="${c.id}">${icon('edit',20)}<span>重命名</span></button><div class="menu-sep"></div><button class="menu-row danger" data-act="coll-delete" data-id="${c.id}">${icon('trash',20)}<span>删除列表</span><span class="rt">进行中的任务不受影响</span></button>`});break;}
      case 'coll-rename':{const L=a.closest('.sheet-layer');swapSheet(L,'重命名列表',`<input class="input" id="coll-name" maxlength="120" value="${esc(coll(id).name)}"><button class="primary" data-act="coll-rename-save" data-id="${id}">保存</button>`);break;}
      case 'coll-rename-save':await api('/api/collections/'+id,{method:'PATCH',body:{name:$('#coll-name').value}});await back();await refreshData();if(S.coll===id)renderPage();break;
      case 'coll-delete':await api('/api/collections/'+id,{method:'DELETE'});await closeOverlays();if(S.coll)await back();await refreshData();toast('列表已移到最近删除');break;
      case 'collection-more':a.disabled=true;try{await loadCollection(id,true);}finally{a.disabled=false;}break;
      case 'batch-more':a.disabled=true;try{await fetchBatches(batchOffset);projectImages();projectBatches();refresh();}finally{a.disabled=false;}break;
      case 'retry-coll':for(const b of S.batches.filter(b=>b.coll===S.coll))await batchOperation(b.id,'retry');break;
      case 'cancel-task':await batchOperation(a.dataset.b,'cancel',a.dataset.t);break;
      case 'cancel-batch':await batchOperation(id,'cancel');break;
      case 'retry-task':await batchOperation(a.dataset.b,'retry',a.dataset.t);break;
      case 'retry-batch':await batchOperation(id,'retry');break;
      case 'retry-job':await post('/api/jobs/'+id+'/retry');await back();await refreshData();break;
      case 'log':{const jid=a.dataset.t||S.batches.find(b=>b.id===a.dataset.b)?.tasks.find(t=>t.status==='failed')?.id||id;await taskInfo(jid,true);break;}
      case 'task-info':if(topSheet())await back();await taskInfo(id);break;
      case 'im-native':await back();StudioZoom.toggleNative(true);break;
      case 'v-dl':download(V.list[V.i]);break;
      case 'im-dl':download(id);break;
      case 'works-tab':{
        const tab=a.dataset.v,previous=worksPanels.findIndex(([key])=>key===S.worksTab),next=worksPanels.findIndex(([key])=>key===tab);
        if(next<0||next===previous)break;
        if(StudioSelection.active())await StudioSelection.leave();
        if(globalThis.StudioFolders?.active())StudioFolders.saveAnchor();
        if(glassDesignOn()){
          if(S.tab!=='works'||S.coll||!a.isConnected)break;
          StudioGlassDesign.navigate(()=>{S.worksTab=tab;renderPage('#works-seg');});
          // Loading is per filter. A completed request refreshes only its own visible pane.
          if(tab!=='generated')try{await loadWorks(tab);}catch(error){if(S.tab==='works'&&!S.coll&&S.worksTab===tab)throw error;}
          break;
        }
        worksTransition(Math.sign(next-previous),()=>{S.worksTab=tab;renderPage();},previous);
        if(tab!=='generated')await loadWorks(tab);
        break;
      }
      case 'works-more':await loadWorks(S.worksTab,workState(S.worksTab).ready&&!workState(S.worksTab).error);break;
      case 'im-fav':{const layer=a.closest('.sheet-layer'),revision=layer?.dataset.revision;rememberAsset(await api('/api/assets/'+id,{method:'PATCH',body:{favorite:!assets.get(id).fav}}));projectImages();await closeOwnedSheet(layer,revision);if(S.worksTab==='favorites')await loadWorks('favorites');if(!V.open)refresh();toast(assets.get(id).fav?'已收藏':'已取消收藏');break;}
      case 'copy-prompt':await navigator.clipboard.writeText(assets.get(id)?.prompt||'');toast('提示词已复制');break;
      case 'copy-polished':{e?.preventDefault();e?.stopPropagation();const im=assets.get(id),j=im?.job_id?jobs.get(im.job_id):null;await navigator.clipboard.writeText(j?.polished_prompt||'');toast('润色后的提示词已复制');break;}
      case 'copy-upscale-req':{const im=assets.get(id),j=im?.job_id?jobs.get(im.job_id):null,o=j?.options||{};await navigator.clipboard.writeText(o.upscale_requirements||o.upscale_injection||'按原图保真增强');toast('超分要求已复制');break;}
      case 'clone-upscale':await cloneUpscale(id);break;
      case 'info-preview-ref':{const owner=assets.get(a.dataset.owner);const ids=owner?._infoRefs?.length?owner._infoRefs:[id];openViewer(id,null,{reference:true,ids});break;}
      case 'use-prompt':await applyPromptToComposer(id);break;
      case 'rd-submit':await redraw();break;
      case 'tile-plan':await StudioTilePlans.edit({asset:id=>assets.get(id),api,refresh:()=>{refresh();for(const layer of $$('#layers .sheet-layer[data-up-source]'))paintSheetPlan(layer);}},a);break;
      case 'tile-repair':await StudioTilePlans.repair({api,post,asset:id=>assets.get(id),job:id=>details.get(id)||jobs.get(id),refreshData},a);break;
      case 'up-f':{const L=a.closest('.sheet-layer');L.dataset.f=a.dataset.v;$$('#upo .opt',L).forEach(b=>b.classList.toggle('on',b===a));paintSheetPlan(L);break;}
      case 'up-go':{const L=a.closest('.sheet-layer'),revision=L.dataset.revision;await startUpscale(id,L.dataset.f,$('#up-inj',L).value.trim(),null,L.dataset.promptScope);await closeOwnedSheet(L,revision);break;}
      case 'up-start':{
        if(a.disabled||StudioFeedback.busy('action:up-start:'))return false;
        const {src,factor:f}=S.upc,img=assets.get(src);
        if(!img)throw new Error('先选择要超分的原图');
        if(!getPlan(img,f)?.stages)throw new Error('请等待切图预算计算完成');
        await submitComposer('up',a,composerInput('up'));
        break;
      }
      case 'up-detail':await upDetail(id,a.dataset.inspectOnly==='true');break;
      case 'failure':await openFailure(a.dataset.t||id);break;
      case 'failure-job':await openFailure(id);break;
      case 'fx-recover':await StudioRecovery.recover(a.dataset.v,a);break;
      case 'fx-cmp':await compareTile(+a.dataset.i);break;
      case 'fx-go':await fxSubmit();break;
      case 'model-select':{S.composer.model=id;const m=models.find(m=>m.id===id);if(!m.efforts.includes(S.composer.effort))S.composer.effort=m.default_effort;await back();const L=topSheet();if(L)swapSheet(L,null,paramsBody());refresh();break;}
      case 'model-quick':openSheet({title:'速改模型',html:`<button class="menu-row" data-act="model-quick-save" data-id="">${icon('sparkle',20)}<span>跟随生成设置</span></button>`+models.map(m=>`<button class="menu-row" data-act="model-quick-save" data-id="${m.id}">${icon('sparkle',20)}<span>${esc(m.name)}</span></button>`).join('')});break;
      case 'model-quick-save':{S.settings.quick.model=id||null;const m=models.find(m=>m.id===(id||config.model));if(!m.efforts.includes(S.settings.quick.effort))S.settings.quick.effort=m.default_effort;await settingChanged('quick.model');await back();const el=topScreen();if(el){const scroll=$('.scroll',el).scrollTop;el.innerHTML=settingsHTML();hydrateIcons(el);$('.scroll',el).scrollTop=scroll;refreshSettings(el);}break;}
      case 'model-settings':case 'model-composer':openSheet({title:'选择模型',html:models.map(m=>`<button class="menu-row" data-act="${k==='model-settings'?'model-default':'model-select'}" data-id="${m.id}">${icon('sparkle',20)}<span>${esc(m.name)}</span><span class="rt">${(k==='model-settings'?config.model:S.composer.model)===m.id?'当前':''}</span></button>`).join('')});break;
      case 'model-default':{config.model=id;const m=models.find(m=>m.id===id);if(!m.efforts.includes(S.settings.defaults.effort))S.settings.defaults.effort=m.default_effort;if(!S.settings.quick.model&&!m.efforts.includes(S.settings.quick.effort))S.settings.quick.effort=m.default_effort;await settingChanged('defaults');await back();const el=topScreen();if(el){const scroll=$('.scroll',el).scrollTop;el.innerHTML=settingsHTML();hydrateIcons(el);$('.scroll',el).scrollTop=scroll;refreshSettings(el);}break;}
      default:return false;
    }
    saveDraft();return true;
  }
  const guardedActions=new Set(['tpl-save','tpl-delete','pe-save','inj-save','storage-limit','sessions','pause','unpause','retry-task','retry-batch','retry-job','retry-coll','cancel-task','cancel-batch','coll-rename-save','coll-delete','up-go','rd-submit','fx-go','fx-cmp','fx-recover','task-info','log','up-detail','failure','failure-job','collection-more','batch-more','works-tab','works-more','im-fav','copy-prompt','cache-clear','logout','model-default','model-quick-save','params-default','accent-set']);
  const taskWaitCopy={pause:'正在暂停调度…',unpause:'正在恢复调度…','cancel-task':'正在取消任务…','cancel-batch':'正在取消该批任务…',
    'retry-task':'正在重投任务…','retry-batch':'正在重投该批任务…','retry-job':'正在重投任务…','retry-coll':'正在重投任务…',
    'task-info':'正在读取任务…',log:'正在读取日志…','up-detail':'正在读取超分记录…','batch-more':'正在读取更多任务…',
    'pe-save':'正在保存提示词…','inj-save':'正在保存提示词…','tpl-save':'正在保存模板…','up-go':'正在提交超分…',
    'rd-submit':'正在提交重绘…','cache-clear':'正在清理缓存…'};
  async function action(k,a,e){if(!guardedActions.has(k)||(k==='works-tab'&&glassDesignOn()&&!StudioSelection.active()))return performAction(k,a,e);const key=StudioFeedback.keyFor(a);if(StudioFeedback.busy(key))return true;return StudioFeedback.run(key,a,()=>performAction(k,a,e),{pendingText:k==='pause'&&S.paused?taskWaitCopy.unpause:taskWaitCopy[k]});}
  app.addEventListener('input',e=>{if(e.target.id==='accent-custom'){S.settings.appearance.accent=e.target.value;StudioTheme.apply(S.settings.appearance);paintAccent();}});
  app.addEventListener('change',e=>{if(e.target.id==='accent-custom')settingChanged('appearance.accent');});
  globalThis.studioBack=()=>{if(/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName||'')){document.activeElement.blur();return true;}if(layers.length){back();return true;}return false;};
  let keyboardBaseline={width:0,height:0};
  function keyboardViewport(){const v=globalThis.visualViewport,editing=/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName||'');if(!editing||keyboardBaseline.width!==innerWidth)keyboardBaseline={width:innerWidth,height:innerHeight};else keyboardBaseline.height=Math.max(keyboardBaseline.height,innerHeight);const keyboard=!!(v&&editing&&Math.max(innerHeight-v.height,keyboardBaseline.height-v.height,(typeof KB!=='undefined'&&KB.hold&&KB.w===app.offsetWidth?KB.h-app.offsetHeight:0))>120);app.classList.toggle('keyboard-visible',keyboard);if(keyboard){app.style.setProperty('--studio-vh',v.height+'px');app.style.setProperty('--studio-vv-top',Math.max(0,v.offsetTop)+'px');}else{app.style.removeProperty('--studio-vh');app.style.removeProperty('--studio-vv-top');}}
  if(typeof ResizeObserver==='function')new ResizeObserver(()=>requestAnimationFrame(()=>{app.classList.toggle('compact-redraw',app.offsetWidth>=600&&app.offsetHeight<=240);keyboardViewport();})).observe(app);globalThis.addEventListener('resize',()=>requestAnimationFrame(keyboardViewport));globalThis.visualViewport?.addEventListener('resize',keyboardViewport);globalThis.visualViewport?.addEventListener('scroll',keyboardViewport);document.addEventListener('focusin',keyboardViewport);document.addEventListener('focusout',()=>requestAnimationFrame(keyboardViewport));
  addEventListener('online',wake);addEventListener('pageshow',event=>{if(event.persisted)wake();});addEventListener('offline',()=>{if(network)network.check(false);else{S.offline=true;updateChrome();}});
  addEventListener('beforeinstallprompt' ,e=>{e.preventDefault();installPrompt=e;});
  app.addEventListener('input',saveDraft);app.addEventListener('click',()=>setTimeout(saveDraft,0));
  addEventListener('pagehide',suspendPage);
  document.addEventListener('freeze',suspendPage);document.addEventListener('resume',wake);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspendPage();else wake();});
  const safe=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(report);
  return {boot,api,report,action,reloadPreferences,ensureTemplates,fetchTemplate,useFolderRecipe,refreshTasks:refreshData,asset:id=>assets.get(id),ingestLibrary:list=>{list.forEach(a=>rememberAsset(a));},
    pageConnection:ok=>network?.visibleData(ok),confirmTaskDeletion,makeUp,planHTML,settingsHTML,openSettings,connection:safe(connection),avatar,setComposerRefs,saveDraft,sessionScope:()=>authState?.cache_scope||'',saveQuickSettings:items=>api('/api/settings',{method:'PATCH',body:{quick_settings:items}}),taskInfo,cloneUpscale,username:()=>account.username||"",requestedRatio:id=>labelRatio(jobs.get(assets.get(id)?.job_id)?.options.ratio||"auto"),settingChanged,refreshSettings,modelName,backendLabel:()=>{if(StudioQuickSettings.source()==='api')return (StudioChannels.selected()?.name||'第三方 API')+' · '+(StudioChannels.selectedModel()||StudioImageProvider.label());const sub=typeof StudioChannels!=='undefined'?StudioChannels.selectedSubscription():null;const subName=sub&&((S.settings.codexAccounts||[]).length>1)?sub.name+' · ':'';return `${subName}${StudioQuickSettings.backend().image_model} · ${StudioQuickSettings.quality()}`;},models:()=>models,config:()=>config,loadCollection,batchMore:()=>batchOffset<batchTotal,
    composerState,generate:safe(generate),reroll:safe(reroll),deleteImage:safe(deleteImage),loadTemplate:safe(loadTemplate),infoSheet:safe(infoSheet),applyPromptToComposer:safe(applyPromptToComposer),upscaleSheet,pickerSheet:safe(pickerSheet),meSheet,tplSheet,tplSaveForm,openFailure:safe(openFailure),fxView,fxSubmit:safe(fxSubmit),sendQuick,editImage,
    workItems,workState,loadWorks,bulkAssets,stop(){network?.stop();stopped=true;sessionEpoch++;bootVersion++;clearTimeout(polling);cancelReads();for(const request of [...requests])request.cancel();}};
})();
const studioReady=StudioService.boot();
