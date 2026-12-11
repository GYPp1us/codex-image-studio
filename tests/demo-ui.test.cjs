const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const vm=require('node:vm');const {parseHTML}=require('linkedom');
const html=fs.readFileSync('static/index.html','utf8');
const prompt='Generate an image using {prompt}, preserving the requested native dimensions.';
const baseAsset={id:'asset',width:900,height:1200,name:'山色.png',kind:'generated',bytes:1234,created:1000,job_id:'job',url:'/media/asset',thumbnail:'/media/asset?thumbnail=1',preview:'/media/asset?preview=1',favorite:0,tags:''};
function makeJob(id,extra={}){return {id,batch_id:'batch',prompt:'静谧山色',status:'queued',created:1000,collection_id:'untemplated',template_id:'',refs:[],references:[],outputs:[],attempt:0,max_attempts:3,error:'',model:'gpt-test',effort:'high',options:{ratio:'1:1',size:'auto',model:'gpt-test',effort:'high',stitch:0},progress:{stage:'queued',label:'等待调度'},...extra};}
async function fixture({unauth=false,failQuick=false,huge=false,delayInfo=null,redrawGate=null,failSync=false,legacyDraft=null,gallery=false,paginated=false,systemReduce=true,motion='reduce',legacyMotion=false,systemDark=false,avatarURL='',blockedPaths=[],failOncePaths=[],skipReady=false,savedDraft=null,storageFixture=null}={}){
 const {window}=parseHTML(html),{document}=window;const stored=new Map(savedDraft?[["studio-demo-composer:fixture",JSON.stringify(savedDraft)]]:[]);const requests=[],timers=new Map();let timerId=0,stateReads=0,clock=0;
 const asset=huge?{...baseAsset,width:12000,height:8000,tile_template:'/api/assets/asset/tiles/{level}/{x}/{y}'}:baseAsset;
 const dataJobs=[makeJob('job',{status:'succeeded',outputs:[asset]}),...Array.from({length:19},(_,i)=>makeJob('job'+i))];
 const plan={factor:4,input_size:[900,1200],output_size:[1800,2400],budget:{images:3,reviews:1,max_calls:10},stages:[{index:1,input_size:[900,1200],output_size:[1800,2400],columns:1,rows:3,tile_count:3,status:'failed',cuts:{x:[],y:[400,800]},budget:{images:3,reviews:1,max_calls:10},diagnostic_available:true}]};
 const up=makeJob('up',{batch_id:'upbatch',status:'failed',options:{stitch:4,source_asset_id:'asset'},source_image:asset,upscale_plan:plan,error:'图块验收失败'});
 const batches=[{id:'batch',created:1000,jobs:dataJobs},{id:'upbatch',created:999,jobs:[up]}];
 const prefs={defaults:{ratio:'3:2',size:'auto',count:3,transparent:false,polish:false,stitch:0},quick:{keep_spec:true,use_ref:true,use_source_template:true,effort:'high',notify:true},upscale:{factor:4,auto_select:true,default_injection:''},motion:legacyMotion,motion_mode:motion,notify:false,call_prompt:prompt,polish_prompt:prompt,stitch_prompt:prompt,default_call_prompt:prompt,default_polish_prompt:prompt,default_stitch_prompt:prompt};
 const state={model:'gpt-test',effort:'high',concurrency:2,max_attempts:3,paused:true,preferences:prefs};
 const storage=storageFixture||{bytes:1024,limit_bytes:0,free_bytes:1e9,groups:{database:512},tasks:[],trash:{assets:0,collections:0}};
 const failedOnce=new Set();const fetch=async(path,opt={})=>{requests.push({path,method:opt.method||'GET',body:typeof opt.body==='string'?JSON.parse(opt.body):opt.body,headers:opt.headers});let d;
  if(failOncePaths.includes(path)&&!failedOnce.has(path)){failedOnce.add(path);return {ok:false,status:503,json:async()=>({detail:'fixture temporary failure'})};}
  if(blockedPaths.includes(path))await new Promise(()=>{});
  if(path==='/api/auth/state')d={initialized:true,authenticated:!unauth,csrf:'csrf-fixture',cache_scope:'fixture'};
  else if(path==='/api/state?compact=1'){if(failSync&&stateReads++>0)return {ok:false,status:503,json:async()=>({detail:'poll unavailable'})};d=state;}
  else if(path==='/api/settings'){
    if(opt.method==='PATCH'&&typeof JSON.parse(opt.body).paused==='boolean')state.paused=JSON.parse(opt.body).paused;
    d=opt.method?{ok:true}:prefs;
  }
  else if(path==='/api/account/avatar')d={avatar_url:opt.method==='DELETE'?'':'/api/account/avatar?v=new'};
  else if(path==='/api/account')d={username:'tester',session_count:1,avatar_url:avatarURL};
  else if(path==='/api/setup/status')d={authenticated:true,version:'fixture'};
  else if(path==='/api/models')d={items:[{id:'gpt-test',name:'Fixture model',efforts:['low','high'],default_effort:'low'}]};
  else if(path.startsWith('/api/collections'))d={items:[{id:'untemplated',name:'无模板',image_count:1,active:19,covers:[asset]}],total:1};
  else if(path==='/api/templates')d=[{id:'template',title:'模板',text:'可复用提示词',refs:['asset'],references:[asset],options:{ratio:'9:16',size:'2048',transparent:true,polish:true,stitch:16,model:'gpt-test',effort:'low'}}];
  else if(path.startsWith('/api/assets?')){const query=new URL(path,'http://fixture').searchParams;let items=gallery?[asset,{...asset,id:'neighbor',name:'相邻作品.png',job_id:null},{...asset,id:'reference',kind:'reference',name:'参考图.png',job_id:null},{...asset,id:'old-favorite',name:'旧收藏.png',job_id:null,favorite:1}]:[asset];if(paginated)items.push(...Array.from({length:80},(_,i)=>({...asset,id:'reference-'+i,kind:'reference',job_id:null})));if(query.get('kind')==='reference')items=items.filter(a=>a.kind==='reference');if(query.get('kind')==='generated')items=items.filter(a=>a.kind==='generated');if(query.get('favorite')==='true')items=items.filter(a=>a.favorite);else items=items.filter(a=>a.id!=='old-favorite');const total=items.length,offset=Number(query.get('offset')||0),limit=Number(query.get('limit')||100);d={items:items.slice(offset,offset+limit),total};}
  else if(path==='/api/batches/upbatch'&&opt.method==='DELETE')d={removed_ids:['up'],previous_history_revision:0,history_revision:1};
  else if(path.startsWith('/api/batches'))d={items:batches,total:2};
  else if(path==='/api/upscale/jobs/up')d=up;
  else if(path.includes('/upscale-plan'))d=plan;
  else if(path.includes('/diagnostics?'))d={input_size:[900,1200],images:{source:'/source.webp',raw:'/raw.webp',affine:'/affine.webp'},tiles:[{index:4,core:[0,0,900,400],state:'ready',reason:'几何正常'},{index:7,core:[0,400,900,800],state:'coverage',reason:'配准后缺失'},{index:8,core:[0,800,900,1200],state:'missing',reason:'尚未返回'}]};
  else if(path.includes('/comparison?'))d={input_size:[600,400],output_size:[1024,768],images:{input:'/input.webp',output:'/output.webp'}};
  else if(path.endsWith('/redraw'))d={ok:true};
  else if(path.endsWith('/inpaint')){if(redrawGate)await redrawGate;d={batch_id:'batch',ids:['queued-job']};}
  else if(path.endsWith('/quick-edit')){if(failQuick)return {ok:false,status:503,json:async()=>({detail:'模拟临时失败'})};d={batch_id:'batch',ids:['queued-job']};}
  else if(path==='/api/jobs'&&opt.method)d={batch_id:'batch',ids:['queued-job']};
  else if(path==='/api/storage')d=storage;
  else if(path==='/api/storage/clear-cache')d={cleared_ids:['up'],skipped_ids:['active'],failed_ids:[],storage};
  else if(path.includes('/assets/asset/info')){if(delayInfo)await delayInfo;d={asset:asset,job:dataJobs[0]};}
  else if(path==='/api/assets/missing-draft/info')d={asset:{...asset,id:'missing-draft',name:'补读参考图.png',job_id:null},job:null};
  else if(path.startsWith('/api/jobs?'))d={items:dataJobs,total:20};
  else d={ok:true};
  return {ok:true,status:200,json:async()=>structuredClone(d)};
 };
 const eventListeners={};const addEventListener=(name,fn)=>{(eventListeners[name]??=[]).push(fn);};
 const history={state:{depth:0},pushState(value){this.state=value;},replaceState(value){this.state=value;},back(){this.go(-1);},go(delta){this.state={depth:Math.max(0,this.state.depth+delta)};queueMicrotask(()=>eventListeners.popstate?.forEach(fn=>fn({state:this.state})));}};
 Object.defineProperties(window.HTMLElement.prototype,{offsetWidth:{configurable:true,get(){return parseFloat(this.style.width)||390;}},offsetHeight:{configurable:true,get(){return parseFloat(this.style.height)||844;}},offsetLeft:{configurable:true,get(){return 0;}}});
 window.HTMLElement.prototype.getBoundingClientRect=function(){return {x:0,y:0,left:0,top:0,right:390,bottom:844,width:390,height:844};};
 window.HTMLElement.prototype.getAnimations=function(){return [];};window.HTMLElement.prototype.animate=function(){return {finished:Promise.resolve({cancel(){}}),cancel(){}};};window.HTMLElement.prototype.scrollIntoView=function(){};window.HTMLElement.prototype.scrollTo=function(){};
 window.HTMLElement.prototype.setPointerCapture=function(){};window.HTMLElement.prototype.blur=function(){};
 const mediaListeners=[],media={matches:systemReduce,addEventListener:(type,listener)=>{if(type==='change')mediaListeners.push(listener);}};
 const context=vm.createContext({document,window,console,Headers,FormData,AbortController,DOMException,crypto:require('node:crypto').webcrypto,fetch,history,location:{href:'http://fixture/'},navigator:{clipboard:{writeText:async()=>{}},vibrate(){}},localStorage:{getItem:key=>stored.get(key)??(key==='studio_draft'&&legacyDraft?JSON.stringify(legacyDraft):null),setItem:(key,value)=>stored.set(key,value)},matchMedia:query=>query.includes('color-scheme')?{matches:systemDark,addEventListener(){}}:query.includes('min-aspect-ratio')?{matches:false,addEventListener(){}}:media,performance,addEventListener,requestAnimationFrame:fn=>setImmediate(()=>fn(performance.now())),cancelAnimationFrame:clearImmediate,setTimeout(fn,ms){timers.set(++timerId,{fn,ms,at:clock+ms});return timerId;},clearTimeout:id=>timers.delete(id),MutationObserver:window.MutationObserver,getComputedStyle:()=>({opacity:'1',getPropertyValue:()=> '0px'}),StudioImages:{status:async()=>({bytes:0,count:0}),clear:async()=>{}},Image:function(){const image=document.createElement("img");Object.defineProperty(image,"src",{get(){return image.getAttribute("src")||"";},set(value){image.setAttribute("src",value);queueMicrotask(()=>image.onload?.());}});Object.defineProperty(image,"naturalWidth",{value:512});Object.defineProperty(image,"naturalHeight",{value:512});image.decode=()=>Promise.resolve();return image;},devicePixelRatio:1,visualViewport:null});
 for(const file of ['tile-geometry.js','studio-tile-editor.js','studio-tile-plans.js','studio-theme.js','studio-layout.js','studio-feedback.js','studio-progress.js','studio-ui.js','studio-chrome.js','studio-zoom.js','studio-native-download.js','studio-download.js','studio-references.js','studio-picker.js','studio-avatar.js','studio-selection.js','studio-tasks.js','studio-upscale-prompts.js','studio-landscape.js','studio-failure-map.js','studio-recovery.js','studio-quick-settings.js','studio-image-provider.js','studio-service.js'])vm.runInContext(fs.readFileSync('static/'+file,'utf8'),context,{filename:file});
 if(skipReady){for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));}else await vm.runInContext('studioReady',context);
 return {context,document,requests,stored,emit(name,event={}){eventListeners[name]?.forEach(fn=>fn(event));},advance(ms){clock+=ms;for(const [id,t] of [...timers])if(t.at<=clock){timers.delete(id);t.fn();}},setSystemReduce(value){media.matches=value;mediaListeners.forEach(fn=>fn({matches:value}));},flushTimers(ms){let count=0;for(const [id,t] of [...timers])if(t.ms===ms){count++;timers.delete(id);t.fn();}return count;},run:code=>vm.runInContext(code,context),service:vm.runInContext('StudioService',context),prefs,plan};
}

function previewLoads(f,{decode=true}={}){
 const loads=[];
 f.context.Image=function(){let resolve,reject;const ready=new Promise((yes,no)=>{resolve=yes;reject=no;});const loader={fetchPriority:'auto'};if(decode)loader.decode=()=>ready;loads.push({loader,resolve,reject});return loader;};
 return loads;
}
const previewTick=()=>new Promise(resolve=>setImmediate(resolve));
function actionButton(f,dataset={}){const b=f.document.createElement('button');Object.assign(b.dataset,dataset);return b;}
async function clickPersonal(f,selector){const el=f.document.querySelector(selector);assert.ok(el,selector);el.dispatchEvent(new f.context.window.Event('click',{bubbles:true,cancelable:true}));await previewTick();await f.run('historyQueue');await previewTick();}

test('reference folders use only the first receipt, retain their name on image failure and still navigate',async()=>{
 const f=await fixture();
 const folders=[
   {id:'template',name:'作品模板',template_id:'t',image_count:17,covers:['z first','a-second','b-third']},
   {id:'empty',name:'空文件夹',image_count:0,covers:[]}
 ];
 f.context.coverStore={
   api:async uri=>{
     const q=new URL(uri,'https://fixture.invalid').searchParams,opened=q.get('folder');
     if(q.get('part')==='folders')return {folders:opened?[]:folders,path:opened?[folders[0]]:[]};
     return {items:[],assets:[],asset_total:0,total:0};
   },
   asset(){},remember(){},project(){},report(error){throw error;}
 };
 await f.run('StudioPicker.open({single:true},coverStore)');
 const first=f.document.querySelector('#pk-folder-cards [data-id="template"]'),empty=f.document.querySelector('#pk-folder-cards [data-id="empty"]');
 const art=first.querySelector('img');
 assert.equal(first.querySelectorAll('img').length,1);assert.equal(art.getAttribute('src'),'/media/z%20first?thumbnail=1');
 assert.equal(art.getAttribute('alt'),'');assert.equal(art.getAttribute('loading'),'lazy');
 assert.equal(empty.querySelector('img'),null);assert.ok(empty.querySelector('.pk-folder-cover svg'));
 assert.match(first.textContent,/作品模板.*17 张/s);assert.match(empty.textContent,/空文件夹.*0 张/s);
 art.dispatchEvent(new f.document.defaultView.Event('error',{bubbles:true}));
 assert.equal(first.querySelector('img'),null);assert.ok(first.querySelector('.pk-folder-cover svg'));
 first.click();await new Promise(resolve=>setImmediate(resolve));
 assert.match(f.document.querySelector('#pk-crumbs').textContent,/作品模板/);
 assert.equal(f.document.querySelector('#pk-folders-sec').hidden,true);
});
test('legacy works cover uses the first returned asset only; unrelated suffix updates preserve its decoded node',async()=>{
 const f=await fixture();
 f.run(`S.tab='works';S.worksTab='generated';S.coll=null;S.images=[];
   S.collections=[{id:'c',name:'模板目录',template:'t',image_count:12,active:2,covers:[{thumbnail:'/first'},{thumbnail:'/second'},{thumbnail:'/third'}]},
     {id:'e',name:'空目录',image_count:0,covers:[]}];renderPage();`);
 const root=f.document.querySelector('#colls'),card=root.querySelector('[data-id="c"]'),art=card.querySelector('img');
 assert.equal(root.querySelectorAll('img').length,1);assert.equal(art.getAttribute('src'),'/first');
 assert.match(card.textContent,/模板目录.*12 张.*2 生成中/s);assert.ok(root.querySelector('[data-id="e"] .cover svg'));
 f.run(`S.collections[0].covers[1]={thumbnail:'/replacement'};updateWorks();`);
 assert.equal(card.querySelector('img'),art);
 art.dispatchEvent(new f.document.defaultView.Event('error',{bubbles:true}));
 assert.equal(card.querySelector('img'),null);assert.ok(card.querySelector('.cover svg'));
});
for(const material of ['glass','solid']){
 test(`reference picker tracks both choices without pinning the indicator to measured pixels in ${material} mode`,async()=>{
  const f=await fixture({gallery:true});f.document.documentElement.dataset.material=material;
  await f.service.pickerSheet();
  const seg=f.document.querySelector('#pk-seg'),indicator=seg.querySelector('.ind');
  for(const value of ['works','lib']){
   await clickPersonal(f,`#pk-seg [data-v="${value}"]`);
   assert.equal(seg.querySelector('button.on').dataset.v,value);
   assert.equal(seg.querySelector('button[aria-pressed=true]').dataset.v,value);
   assert.equal(seg.querySelectorAll('button[aria-pressed=false]').length,1);
   assert.equal(indicator.style.width||'','');
   assert.equal(indicator.style.transform||'','');
  }
 });
}
test('reference picker appends pages without replacing decoded images or losing selection',async()=>{
 const f=await fixture({gallery:true,paginated:true});await f.service.pickerSheet();assert.equal(f.document.querySelectorAll('#pk-grid .pick').length,40);
 const image=f.document.querySelector('#pk-grid img');await clickPersonal(f,'[data-pk="select"][data-id="reference"]');assert.equal(f.document.querySelector('#pk-grid img'),image);
 await clickPersonal(f,'[data-pk="more"]');assert.equal(f.document.querySelectorAll('#pk-grid .pick').length,80);assert.equal(f.document.querySelector('#pk-grid img'),image);
 await clickPersonal(f,'[data-pk="more"]');assert.equal(f.document.querySelectorAll('#pk-grid .pick').length,81);assert.equal(f.document.querySelector('.pick[data-id="reference"] .ck').getAttribute('aria-pressed'),'true');
 await clickPersonal(f,'#pk-ok');assert.deepEqual(Array.from(f.run('S.composer.refs')),['reference']);
});
test('workbench status keeps subscription actionable and explains scheduling inside the existing task overview',async()=>{
 const f=await fixture();
 f.run('globalThis.StudioGlassDesign={active:()=>true}; S.tab="queue"; S.disconnected=true; renderPage();');
 const el=selector=>f.document.querySelector(selector),control=el('[data-act=pause]'), summary=()=>el('.ov-mobile-summary');
 const notice=el('#page>.banner-slot>.banner');
 assert.equal(notice.dataset.noticeKind,'subscription');
 assert.equal(notice.querySelector('[data-act=reconnect-set]').textContent,'连接订阅');
 assert.equal(el('#paused-note .paused-note'),null);
 assert.equal(control.getAttribute('role'),'switch');
 assert.equal(control.getAttribute('aria-checked'),'true');
 assert.equal(control.getAttribute('aria-describedby'),'paused-note');
 assert.match(summary().querySelector('.queue-scheduler-copy').textContent,/进行中的任务会完成，等待中的不会开始/);
 assert.match(el('#paused-note[role=status]').textContent,/等待中的不会开始/);
 el('.ov-mobile-disclosure').open=false;
 await f.service.action('pause',control);
 assert.equal(el('[data-act=pause]'),control);
 assert.equal(control.getAttribute('aria-checked'),'false');
 assert.equal(control.getAttribute('aria-describedby'),null);
 assert.equal(el('.queue-scheduler-copy'),null);
 assert.equal(el('.ov-mobile-disclosure').open,false);
 assert.equal(el('#paused-note').textContent,'已恢复调度。');
 assert.equal(el('[data-act=reconnect-set]'),notice.querySelector('button'));
 f.run('S.disconnected=false; updateChrome();');
 assert.equal(el('#page>.banner-slot').children.length,0);
 await f.service.action('pause',control);
 assert.equal(control.getAttribute('aria-checked'),'true');
 assert.match(summary().querySelector('.queue-scheduler-copy').textContent,/等待中的不会开始/);
 assert.equal(el('.ov-mobile-disclosure').open,false);
 assert.deepEqual(f.requests.filter(r=>r.path==='/api/settings'&&r.method==='PATCH').slice(-2).map(r=>r.body),[{paused:false},{paused:true}]);
 f.run('S.tab="works"; S.disconnected=true; renderPage();');
 assert.equal(el('#page>.banner-slot>.banner').dataset.noticeKind,'subscription');
 assert.equal(el('[data-act=reconnect-set]').textContent,'连接订阅');
 assert.equal(el('.queue-scheduler-copy'),null);
});
test('legacy queue keeps its original paused strip and visible subscription recovery',async()=>{
 const f=await fixture();
 f.run('S.tab="queue"; S.disconnected=true; renderPage();');
 assert.match(f.document.querySelector('#paused-note .paused-note').textContent,/调度已暂停.*等待中的不会开始/);
 assert.equal(f.document.querySelector('.studio-notice'),null);
 assert.ok(f.document.querySelector('#page>.banner-slot [data-act=reconnect-set]'));
});
test('picker preview exposes only reference choice and returns to the same scroll and draft selection',async()=>{
 const f=await fixture({gallery:true});await f.service.pickerSheet();f.document.querySelector('.pk-scroll').scrollTop=123;
 await clickPersonal(f,'[data-pk="preview"][data-id="reference"]');assert.equal(f.run('V.open'),true);assert.equal(f.document.querySelector('#viewer').classList.contains('reference-preview'),true);assert.equal(f.document.querySelector('[data-act="reference-select"]').textContent,'选择本图');
 await clickPersonal(f,'[data-act="reference-select"]');assert.equal(f.run('V.open'),false);assert.equal(f.document.querySelector('.pk-scroll').scrollTop,123);assert.equal(f.document.querySelector('.pick[data-id="reference"] .ck').getAttribute('aria-pressed'),'true');assert.equal(f.run('S.composer.refs.length'),0);
 await f.run('back()');assert.equal(f.run('S.composer.refs.length'),0);assert.equal(f.requests.some(r=>r.path==='/api/jobs'&&r.method==='POST'),false);
});
test('empty reference searches do not reserve a gallery row on engines without :has',async()=>{
 const f=await fixture({gallery:true});await f.service.pickerSheet();
 const gallery=f.document.querySelector('.pk-gallery-section');
 assert.equal(gallery.hidden,false);
 await clickPersonal(f,'[data-pk="lib-filter"][data-v="fav"]');
 assert.equal(gallery.hidden,true);
 assert.equal(f.document.querySelector('#pk-empty').hidden,false);
 await clickPersonal(f,'[data-pk="lib-filter"][data-v="all"]');
 assert.equal(gallery.hidden,false);
});

test('template picker is stacked and cancel preserves title, text and reference draft',async()=>{
 const f=await fixture({gallery:true});f.service.tplSaveForm(null,'template');const form=f.document.querySelector('.sheet-layer');f.document.querySelector('#tpl-name').value='修改中的名称';f.document.querySelector('#tpl-text').value='尚未保存的提示词';
 await clickPersonal(f,'#tpl-refs [data-reference="add"]');assert.equal(f.document.querySelectorAll('.sheet-layer').length,2);await clickPersonal(f,'[data-pk="select"][data-id="reference"]');await f.run('back()');await previewTick();
 assert.equal(f.document.querySelector('#tpl-name').value,'修改中的名称');assert.equal(f.document.querySelector('#tpl-text').value,'尚未保存的提示词');assert.deepEqual(JSON.parse(form.dataset.templateRefs),['asset']);
 await clickPersonal(f,'#tpl-refs [data-reference="add"]');await clickPersonal(f,'[data-pk="select"][data-id="reference"]');await clickPersonal(f,'#pk-ok');assert.deepEqual(JSON.parse(form.dataset.templateRefs),['asset','reference']);assert.equal(f.document.querySelector('#tpl-name').value,'修改中的名称');
 await clickPersonal(f,'[data-act="tpl-save"]');const request=f.requests.find(r=>r.path==='/api/templates/template'&&r.method==='PUT');assert.deepEqual(request.body.refs,['asset','reference']);assert.equal(request.body.text,'尚未保存的提示词');
});
test('reference-only template detail omits the empty prompt box',async()=>{const f=await fixture();f.run('tpl("template").text="  ";StudioService.tplSheet("template")');assert.equal(f.document.querySelector('.sheet-body .prompt-box'),null);assert.ok(f.document.querySelector('[data-act="tpl-load"]'));});
test('reference strip long press drag commits and pointer cancellation discards order',async()=>{
 const f=await fixture({gallery:true});f.run('StudioService.setComposerRefs(["asset","neighbor","reference"])');const box=f.document.querySelector('#refs');
 for(const el of box.children)el.getBoundingClientRect=()=>{const i=[...box.children].indexOf(el);return {left:i*88,right:i*88+80,top:0,bottom:80,width:80,height:80};};
 box.getBoundingClientRect=()=>({left:0,right:264,top:0,bottom:80,width:264,height:80});
 const pointer=(target,type,x)=>{const event=new f.context.window.Event(type,{bubbles:true,cancelable:true});Object.assign(event,{pointerId:12,pointerType:'touch',button:0,clientX:x,clientY:20});target.dispatchEvent(event);};
 const target=()=>box.querySelector('[data-ref-id="asset"] [data-reference="view"]');
 assert.ok(!box.querySelector('[data-reference="drag"]'));
 pointer(target(),'pointerdown',20);f.flushTimers(420);pointer(box,'pointermove',230);pointer(box,'pointerup',230);
 assert.deepEqual(Array.from(f.run('S.composer.refs')),['neighbor','reference','asset']);
 pointer(target(),'pointerdown',200);f.flushTimers(420);pointer(box,'pointermove',0);pointer(box,'pointercancel',0);assert.deepEqual(Array.from(f.run('S.composer.refs')),['neighbor','reference','asset']);
});
test('already-added reference opens a read-only zoom preview and keeps its owner',async()=>{const f=await fixture();f.run('StudioService.setComposerRefs(["asset"])');await clickPersonal(f,'#refs [data-reference="view"]');assert.equal(f.run('V.reference.reference'),true);assert.equal(f.document.querySelector('[data-act="reference-select"]').hidden,true);await f.run('back()');await previewTick();assert.deepEqual(Array.from(f.run('S.composer.refs')),['asset']);});
test('appearance previews immediately, persists both fields and derives readable extreme accents',async()=>{
 const f=await fixture();f.run('S.settings.appearance={mode:"dark",accent:"#ffffff"}');await f.service.settingChanged('appearance.mode');assert.equal(f.document.documentElement.dataset.theme,'dark');assert.equal(f.document.querySelector('meta[name="theme-color"]').content,'#171916');const request=f.requests.filter(r=>r.path==='/api/settings'&&r.method==='PATCH').at(-1);assert.deepEqual(request.body.appearance,{mode:'dark',accent:'#ffffff'});
 f.run('S.settings.appearance={mode:"light",accent:"#ffff00"}');await f.service.settingChanged('appearance.accent');assert.equal(f.document.documentElement.dataset.theme,'light');assert.notEqual(f.document.documentElement.style.getPropertyValue('--sage-ink'),'#ffff00');
});
test('avatar editor preserves its parent settings screen on cancel',async()=>{
 const f=await fixture();f.run('openSettings()');await f.service.action('avatar-edit',{dataset:{}},{});const layer=f.document.querySelector('.avatar-editor');assert.ok(layer);assert.ok(layer.querySelector('.avatar-crop'));assert.equal(layer.querySelector('.avatar-save').disabled,true);assert.equal(f.document.querySelectorAll('.sheet-layer').length,1);await f.run('back()');assert.ok(f.document.querySelector('.settings'));
});
test('resetting an avatar updates visible portraits and preserves the account form draft',async()=>{const f=await fixture({avatarURL:'/api/account/avatar?v=old'});f.run('openSettings()');await f.service.action('account-edit',{dataset:{}},{});const field=f.document.querySelector('#account-form [name="username"]');field.value='尚未保存的昵称';await f.service.action('avatar-edit',{dataset:{}},{});await clickPersonal(f,'.avatar-remove');assert.equal(field.value,'尚未保存的昵称');assert.ok(f.document.querySelector('#account-form'));assert.equal(f.document.querySelectorAll('[data-user-avatar] img').length,0);assert.ok(f.requests.some(r=>r.path==='/api/account/avatar'&&r.method==='DELETE'));});
test('production entry uses only transplanted component styles and real adapter',()=>{
 assert.doesNotMatch(html,/workspace\.css|style\.css|mobile\.css|app\.js/);assert.match(html,/studio-ui\.js/);assert.match(html,/studio-layout\.js/);
 const ui=fs.readFileSync('static/studio-ui.js','utf8');assert.doesNotMatch(ui,/makeImage|newBatch|Math\.random\(\).*status|simulated scheduler|thread.started demo/);
 const css=fs.readFileSync('static/studio.css','utf8');assert.match(css,/--bg:#f5f4ef/);assert.match(css,/\.top\{flex:none;height:56px/);assert.doesNotMatch(css,/\.cmp-l\.out\.offset\{/);
});
test('boot maps a complete 20-image batch once and actual image ratio differs from requested ratio',async()=>{const f=await fixture();assert.equal(f.run('S.batches.find(b=>b.id==="batch").tasks.length'),20);assert.equal(f.run('img("asset").ratio'),'3:4');assert.equal(f.run('S.composer.count'),3);assert.equal(f.document.querySelector('#tabbar').hidden,false);});
test('trusted layout values are applied through CSSOM without relaxing CSP',async()=>{const f=await fixture();f.run('openViewer("asset","recent")');assert.match(f.document.querySelector('.slide img').style.width,/px/);assert.equal(f.document.querySelector('.slide img').style.width,'390px');const app=fs.readFileSync('app.py','utf8');assert.match(app,/style-src 'self'; script-src 'self'/);assert.doesNotMatch(app,/unsafe-inline/);});
test('generate forwards real options including generation-followed-by-upscale and CSRF',async()=>{const f=await fixture();f.run('Object.assign(S.composer,{prompt:"生成一张山谷",count:4,stitch:"16×",polish:true,size:"2K"})');await f.service.generate();const req=f.requests.find(r=>r.path==='/api/jobs'&&r.method==='POST');assert.equal(req.body.after_upscale,16);assert.equal(req.body.count,4);assert.equal(req.body.size,'2048');assert.equal(req.body.model,'gpt-test');assert.equal(req.headers.get('X-CSRF-Token'),'csrf-fixture');});
test('failed quick edit preserves user input and propagates error to its caller',async()=>{const f=await fixture({failQuick:true});await assert.rejects(f.service.sendQuick('asset','换成雨天'),/模拟临时失败/);assert.ok(f.requests.some(r=>r.path.endsWith('/quick-edit')));});
test('loading a template adds its content without changing any generation settings',async()=>{const f=await fixture();f.run('Object.assign(S.composer,{ratio:"16:9",size:"1K",count:4,stitch:"4×",effort:"high",transparent:false,polish:false,upscalePolicy:{append_system:false,include_source_context:true}})');const settings=()=>JSON.parse(f.run('JSON.stringify(Object.fromEntries(Object.entries(S.composer).filter(([key])=>!["prompt","refs","template"].includes(key))))'));const before=settings();await f.service.loadTemplate('template');assert.equal(f.run('S.composer.refs[0]'),'asset');assert.equal(f.run('S.composer.template'),'template');assert.deepEqual(settings(),before);});
test('assigned template opens the chooser and its separate detach control preserves the draft',async()=>{const f=await fixture();f.run('S.composer.prompt="保留内容";S.composer.refs=["asset"];S.composer.template="template";updateInto()');await clickPersonal(f,'#into [data-act="tpl-menu"]');assert.ok(f.document.querySelector('.sheet-layer [data-act="tpl-load"][data-id="template"]'));await f.run('back()');await previewTick();await clickPersonal(f,'#into [data-act="detach"]');assert.equal(f.run('S.composer.template'),null);assert.equal(f.run('S.composer.prompt'),'保留内容');assert.deepEqual(Array.from(f.run('S.composer.refs')),['asset']);assert.ok(f.document.querySelector('#into [data-act="tpl-menu"]'));});
test('full screen prompt editing synchronizes the existing draft on close',async()=>{const f=await fixture();const draft=f.document.querySelector('#prompt');draft.value='原始提示词';draft.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));await clickPersonal(f,'[data-act="prompt-full"]');const editor=f.document.querySelector('.composer-prompt-editor textarea');assert.ok(editor);assert.equal(editor.value,'原始提示词');editor.value='全屏修改\n第二行';editor.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));await clickPersonal(f,'.composer-prompt-editor [data-act="scr-back"]');assert.equal(f.run('S.composer.prompt'),'全屏修改\n第二行');assert.equal(draft.value,'全屏修改\n第二行');});
test('holding a terminal batch confirms deletion; movement and active batches do not',async()=>{const f=await fixture();f.run('S.tab="queue";S.filter="active";renderPage()');const active=f.document.querySelector('#batches .b-main');assert.ok(active);assert.equal(active.hasAttribute('data-history-batch'),false);const pointer=(target,type,x)=>{const e=new f.context.window.Event(type,{bubbles:true,cancelable:true});Object.assign(e,{pointerId:7,pointerType:'touch',button:0,clientX:x,clientY:20});target.dispatchEvent(e);};pointer(active,'pointerdown',20);f.flushTimers(420);assert.equal(f.document.querySelector('.sheet-layer'),null);f.run('S.filter="failed";updateQueue()');const target=f.document.querySelector('#batches [data-history-batch="upbatch"]');assert.ok(target);pointer(target,'pointerdown',20);pointer(target,'pointermove',40);f.flushTimers(420);assert.equal(f.document.querySelector('.sheet-layer'),null);pointer(target,'pointerdown',20);f.flushTimers(420);assert.match(f.document.querySelector('.sheet-layer').textContent,/删除此批任务记录/);assert.equal(f.requests.some(r=>r.method==='DELETE'),false);await clickPersonal(f,'#confirm-operation');assert.ok(f.requests.some(r=>r.path==='/api/batches/upbatch'&&r.method==='DELETE'));});
test('storage breakdown links to separate cache list and bulk cleanup requires confirmation',async()=>{const storage={bytes:1024,limit_bytes:2048,free_bytes:4096,available_bytes:1024,disk_total_bytes:8192,breakdown:[{key:'system',label:'系统',bytes:256},{key:'collection:one',label:'作品集',bytes:768}],tasks:[{id:'up',prompt:'已结束',bytes:400,clearable:true},{id:'active',prompt:'进行中',bytes:100,clearable:false}],trash:{assets:0,collections:0}};const f=await fixture({storageFixture:storage});f.run('openSettings()');await previewTick();await previewTick();assert.equal(f.document.querySelectorAll('.storage-stacked .storage-part').length,3);assert.match(f.document.querySelector('.storage-breakdown').textContent,/系统.*作品集.*工作台可用/);await clickPersonal(f,'[data-act="clear-caches"]');assert.equal(f.requests.some(r=>r.path==='/api/storage/clear-cache'),false);await clickPersonal(f,'#confirm-operation');assert.deepEqual(f.requests.find(r=>r.path==='/api/storage/clear-cache').body,{confirm:'clear-cache'});await clickPersonal(f,'[data-act="storage-caches"]');const screen=f.document.querySelector('.cache-screen');assert.ok(screen);assert.equal(screen.querySelectorAll('[data-act="clear-task-cache"]').length,2);assert.equal(screen.querySelector('[data-id="active"]').hasAttribute('disabled'),true);assert.ok(screen.querySelector('#cache-btn'));});
test('loading a template preserves existing prompt and reference order while adding only unique new references',async()=>{const f=await fixture({gallery:true});f.run('S.composer.prompt="保留我的描述\\n以及排版";S.composer.refs=["reference","neighbor"];tpl("template").referenceIds=["neighbor","asset"]');await f.service.loadTemplate('template');assert.equal(f.run('S.composer.prompt'),'保留我的描述\n以及排版');assert.deepEqual(Array.from(f.run('S.composer.refs')),['reference','neighbor','asset']);assert.equal(f.run('S.composer.template'),'template');});
test('template loading never evicts existing references when the eight-image limit is reached',async()=>{const f=await fixture();f.run('S.composer.refs=Array.from({length:8},(_,i)=>"existing-"+i);S.composer.prompt=" ";');await f.service.loadTemplate('template');assert.deepEqual(Array.from(f.run('S.composer.refs')),Array.from({length:8},(_,i)=>'existing-'+i));assert.equal(f.run('S.composer.prompt'),'可复用提示词');assert.match(f.document.querySelector('#toast').textContent,/超出 8 张上限/);});
test('failure workspace uses diagnostic images, stable adaptive tile IDs and native comparison dimensions',async()=>{const f=await fixture();await f.service.openFailure('up');assert.match(f.document.querySelector('.fx-stage img').src,/affine.webp/);assert.deepEqual(Array.from(f.run('[...FX.sel]')),[7,8]);await f.service.action('fx-cmp',actionButton(f,{i:'7'}),{});assert.equal(f.document.querySelector('.cmp-l.out img').src,'/output.webp');assert.match(f.document.querySelector('.fx-cap').textContent,/1024×768/);await f.service.fxSubmit();const req=f.requests.find(r=>r.path.endsWith('/redraw')&&r.method==='POST');assert.deepEqual(req.body.tiles,[7,8]);assert.equal(req.body.level,1);});
test('settings persist demo quick switches and all three motion modes',async()=>{const f=await fixture();f.run('S.settings.quick.keepSpec=false;S.settings.quick.useRef=false;S.settings.motion="full"');await f.service.settingChanged('motion');const req=f.requests.find(r=>r.path==='/api/settings'&&r.method==='PATCH');assert.equal(req.body.motion_mode,'full');assert.equal(req.body.quick.keep_spec,false);assert.equal(req.body.quick.use_ref,false);assert.equal(req.body.paused,undefined);});
test('unauthenticated boot shows login and hides workspace navigation',async()=>{const f=await fixture({unauth:true});assert.ok(f.document.querySelector('#login-form'));assert.equal(f.document.querySelector('#tabbar').hidden,true);assert.equal(f.requests.some(r=>r.path==='/api/assets?kind=all&limit=200'),false);});

test('demo component rules are retained except viewport, motion, overlay stacking and superseded button receipts',()=>{
 const demo=fs.readFileSync('docs/ui-proposal/index.html','utf8'),css=fs.readFileSync('static/studio.css','utf8');
 const start='/* ---------- page chrome ---------- */';
 const withoutMotion=text=>text.replace(/^html\.rm .*$/gm,'').replace(/@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\n\}/g,'');
 const unchanged=text=>text.replace(/#prompt\{[\s\S]*?(?=@keyframes flash)/,'')
   .replace(/^\.gen-btn (?:\.lab\.b|done)[^\n]*\n|^\.gen-btn\.done[^\n]*\n/gm,'')
   .replace(/^#(?:overlays|layers|screens)[^{]*\{[^\n]+\}\n/gm,'')
   .replace(/^\.viewer\{([^\n]+)\}/m,(_,rules)=>'.viewer{'+rules.replace('z-index:50;','').replace(';pointer-events:auto','')+'}');
 const source=unchanged(withoutMotion(demo.slice(demo.indexOf(start),demo.indexOf('</style>')))).split('\n').filter(line=>!line.startsWith('.cmp-l.out.')).join('\n').replace(/\s+/g,' ').trim();
 const product=unchanged(withoutMotion(css.slice(css.indexOf(start),css.indexOf('/* Real viewport:')))).replace(/\s+/g,' ').trim();assert.equal(product,source);
});
test('sheet content switches preserve one history layer and serialized back closes one at a time',async()=>{const f=await fixture();f.run('openViewer("asset","recent");openSheet({title:"第一步",html:"内容"});openSheet({title:"第二步",html:"新内容"})');assert.equal(f.run('layers.length'),2);assert.equal(f.document.querySelectorAll('.sheet-layer').length,1);assert.equal(f.document.querySelector('.sheet-head h2').textContent,'第二步');await Promise.all([f.run('back()'),f.run('back()')]);assert.equal(f.run('layers.length'),0);assert.equal(f.run('V.open'),false);});
test('screens and viewers open over the surface that launched them and Back restores its controls',async()=>{
 const f=await fixture();
 const sheet=f.run('openSheet({title:"账户",html:"选项"})');
 const screen=f.run('openScreen("<h1>最近删除</h1>")');
 const viewer=f.document.querySelector('#viewer');
 assert.ok(+screen.style.zIndex>+sheet.style.zIndex);
 assert.equal(sheet.inert,true);
 f.run('openViewer("asset","recent")');
 assert.ok(+viewer.style.zIndex>+screen.style.zIndex);
 assert.equal(screen.inert,true);
 assert.equal(viewer.inert,false);
 await f.run('back()');
 assert.equal(viewer.inert,true);
 assert.equal(screen.inert,false);
 await f.run('back()');
 assert.equal(sheet.inert,false);
});
test('landscape rail changes page after closing the previous workspace',async()=>{
 const f=await fixture();
 f.run('StudioLandscape.wide=()=>true;S.tab="queue";renderPage();openScreen("任务详情",{cls:"task-details-workspace"})');
 const screen=f.document.querySelector('.screen');
 assert.equal(f.document.querySelector('#tabbar').inert,false);
 await f.run('go("create")');
 assert.equal(f.run('S.tab'),'create');
 assert.equal(f.run('layers.length'),0);
 assert.equal(screen.inert,true);
 assert.equal(f.document.querySelector('#page').inert,false);
});
test('cancelled edge swipes restore the screen and keep its history entry',async()=>{
 const f=await fixture();
 const screen=f.run('openScreen("任务详情")');
 const pointer=(type,x,id=1)=>{
   const event=new f.context.window.Event(type,{bubbles:true});
   Object.assign(event,{pointerId:id,button:0,clientX:x});
   screen.dispatchEvent(event);
 };
 pointer('pointerdown',10);
 pointer('pointermove',190);
 assert.equal(screen.style.transform,'translateX(180px)');
 pointer('pointercancel',190,2);
 assert.equal(screen.style.transform,'translateX(180px)');
 pointer('pointercancel',190);
 assert.equal(screen.style.transform,'');
 assert.equal(f.run('layers.length'),1);
});
test('Android back hook consumes a sheet or viewer and returns false at root',async()=>{const f=await fixture();assert.equal(f.run('studioBack()'),false);f.run('openSheet({title:"详情",html:"内容"})');assert.equal(f.run('studioBack()'),true);await f.run('historyQueue');assert.equal(f.run('layers.length'),0);});

test('viewer tools are inert while their controls are offscreen',async()=>{
 const f=await fixture();
 f.run('openViewer("asset","recent")');
 await previewTick();
 assert.equal(f.document.querySelector('.v-redraw').inert,true);
 f.run('vw.classList.add("chrome-off")');
 await previewTick();
 for(const selector of ['.v-top','.v-actions','.v-quick'])assert.equal(f.document.querySelector(selector).inert,true);
 f.run('enterRedraw()');
 await previewTick();
 assert.equal(f.document.querySelector('.v-top').inert,false);
 assert.equal(f.document.querySelector('.v-redraw').inert,false);
 assert.equal(f.document.querySelector('.v-actions').inert,true);
 await f.run('back()');
 await previewTick();
 assert.equal(f.document.querySelector('.v-redraw').inert,true);
 assert.equal(f.document.querySelector('.v-actions').inert,false);
});

test('a late redraw response leaves a newly opened viewer sheet in place',async()=>{
 let release;
 const redrawGate=new Promise(resolve=>{release=resolve;});
 const f=await fixture({redrawGate});
 f.run('openViewer("asset","recent");enterRedraw();V.regions=[{x:V.fitRect.x+20,y:V.fitRect.y+20,w:40,h:40,text:"重绘"}];updRedraw()');
 const pending=f.run('StudioService.action("rd-submit",$("#rd-submit"))');
 await previewTick();
 assert.ok(f.requests.some(request=>request.path==='/api/assets/asset/inpaint'));
 await f.run('back()');
 const sheet=f.run('openSheet({title:"图片信息",html:"保留当前面板"})');
 release();
 await pending;
 assert.equal(f.run('currentSurface().surface'),sheet);
 assert.equal(f.run('V.open'),true);
});

test('native-pixel view loads only visible bounded DZI tiles and returns to fit',async()=>{const f=await fixture({huge:true});f.run('openViewer("asset","recent");StudioZoom.toggleNative()');await new Promise(resolve=>setImmediate(resolve));const surface=f.document.querySelector('.zoom-plane');assert.ok(surface);assert.ok(Math.abs(Number(surface.style.transform.match(/scale\(([^)]+)\)/)[1])*390-12000)<.001);const tiles=f.document.querySelectorAll('.native-tiles img');assert.ok(tiles.length>0&&tiles.length<=56);for(const image of tiles)assert.match(image.src,/\/tiles\/14\//);f.run('StudioZoom.fit()');assert.equal(f.document.querySelector('.slide img').style.width,'390px');assert.equal(f.document.querySelectorAll('.native-tiles img').length,0);});

test('late image info cannot replace a panel opened while the request was pending',async()=>{let release;const waiting=new Promise(resolve=>release=resolve),f=await fixture({delayInfo:waiting});const pending=f.service.infoSheet('asset');await new Promise(resolve=>setImmediate(resolve));f.run('openSheet({title:"新的操作",html:"保留当前面板"})');release();await pending;assert.equal(f.document.querySelector('.sheet-head h2').textContent,'新的操作');assert.match(f.document.querySelector('.sheet-body').textContent,/保留当前面板/);});
test('an accepted generation stays accepted when background task synchronization fails',async()=>{
 const f=await fixture({failSync:true});f.run('S.composer.prompt="山谷"');
 await f.service.generate();await previewTick();
 assert.equal(f.requests.filter(r=>r.path==='/api/jobs'&&r.method==='POST').length,1);
 assert.equal(f.document.querySelector('#composer-receipt b').textContent,'已入队 · 1 项任务');
 assert.equal(f.document.querySelector('#gen').textContent,'生成');
});

test('the previous UI draft migrates into the demo composer without losing template or options',async()=>{const f=await fixture({legacyDraft:{prompt:"保留的长草稿",refs:['asset'],ratio:'auto',count:4,size:'2048',stitch:16,transparent:true,polish:true,template:{id:'template'}}});assert.equal(f.run('S.composer.prompt'),'保留的长草稿');assert.equal(f.run('S.composer.ratio'),'自动');assert.equal(f.run('S.composer.stitch'),'16×');assert.equal(f.run('S.composer.template'),'template');assert.equal(f.run('S.composer.refs[0]'),'asset');assert.equal(f.run('S.composer.size'),'2K');assert.equal(f.run('S.composer.effort'),'high');});

test('touch redraw owns its gesture, supports a second region and does not force the keyboard open',async()=>{
 const f=await fixture();f.run('openViewer("asset","recent");enterRedraw()');assert.equal(f.document.documentElement.classList.contains('rm'),true);
 const touch=(type,x,y,id=4)=>f.run(`(()=>{const e=new window.Event(${JSON.stringify(type)},{bubbles:true,cancelable:true}),t={identifier:${id},clientX:${x},clientY:${y}};Object.assign(e,{touches:${type==='touchend'||type==='touchcancel'?'[]':'[t]'},changedTouches:{0:t,length:1}});stage.dispatchEvent(e);return e.defaultPrevented;})()`);
 f.run('(()=>{const e=new window.Event("pointerdown",{bubbles:true});Object.assign(e,{pointerType:"touch",pointerId:4,clientX:80,clientY:200});stage.dispatchEvent(e);})()');assert.equal(f.run('sd'),null);
 assert.equal(touch('touchstart',80,200),true,JSON.stringify(f.run('[V.open,V.redraw,selectionTouch,!!sd]')));assert.equal(touch('touchmove',220,420),true,JSON.stringify(f.run('[V.open,V.redraw,selectionTouch,!!sd]')));touch('touchend',220,420);
 assert.equal(f.run('V.regions.length'),1);assert.equal(f.run('sd'),null);assert.equal(f.document.querySelectorAll('.sel').length,1);
 touch('touchstart',260,140);touch('touchmove',350,230);touch('touchend',350,230);assert.equal(f.run('V.regions.length'),2);
 let focuses=0;f.document.querySelector('#rd-text').focus=()=>focuses++;f.flushTimers(120);assert.equal(focuses,0);
 touch('touchstart',30,450);touch('touchmove',70,500);touch('touchcancel',70,500);assert.equal(f.run('V.regions.length'),2);assert.equal(f.document.querySelectorAll('.sel').length,2);
});

test('swiping batches pointer movement without layout reads and keeps the decoded next image node',async()=>{
 const f=await fixture({gallery:true});f.run('openViewer("asset","recent")');const next=f.document.querySelector('.slide[data-o="1"] img');assert.ok(next);
 const pointer=(type,x)=>f.run(`(()=>{const e=new window.Event(${JSON.stringify(type)},{bubbles:true});Object.assign(e,{pointerId:3,button:0,clientX:${x},clientY:300});stage.dispatchEvent(e);})()`);
 pointer('pointerdown',300);let reads=0;f.document.querySelector('#app').getBoundingClientRect=()=>{reads++;return {left:0,top:0,width:390,height:844};};
 for(let i=0;i<120;i++)pointer('pointermove',299-i);assert.equal(reads,0);assert.equal(f.document.querySelector('#v-track').style.transform,'');
 await new Promise(resolve=>setImmediate(resolve));assert.match(f.document.querySelector('#v-track').style.transform,/translate3d\(-120px/);
 pointer('pointerup',180);await Promise.resolve();assert.equal(f.run('V.i'),1);assert.equal(f.document.querySelector('.slide[data-o="0"] img'),next);assert.equal(f.document.querySelectorAll('.slide').length,2);
});

test('reference and favorites tabs query complete server lists and keep independent viewer navigation',async()=>{
 const f=await fixture({gallery:true});assert.equal(f.run('img("old-favorite")'),undefined);f.run('S.tab="works";renderPage()');await f.service.action('works-tab',actionButton(f,{v:'references'}),{});
 assert.match(f.requests.at(-1).path,/kind=reference/);assert.equal(f.document.querySelectorAll('#works-grid .tile').length,1);assert.equal(f.document.querySelector('#works-grid .tile').dataset.id,'reference');f.run('openViewer("reference","references")');assert.deepEqual(Array.from(f.run('V.list')),['reference']);await f.run('back()');
 await f.service.action('works-tab',actionButton(f,{v:'favorites'}),{});assert.match(f.requests.at(-1).path,/favorite=true/);assert.equal(f.document.querySelector('#works-grid .tile').dataset.id,'old-favorite');f.run('openViewer("old-favorite","favorites")');assert.deepEqual(Array.from(f.run('V.list')),['old-favorite']);
});

test('mouse selection remains usable when the document itself has the reduced-motion rm class',async()=>{
 const f=await fixture();f.run('openViewer("asset","recent");enterRedraw()');assert.ok(f.document.documentElement.classList.contains('rm'));
 for(const [type,x,y] of [['pointerdown',60,200],['pointermove',200,330],['pointerup',200,330]])f.run(`(()=>{const event=new window.Event('${type}',{bubbles:true,cancelable:true});Object.assign(event,{pointerId:2,pointerType:'mouse',button:0,clientX:${x},clientY:${y}});stage.dispatchEvent(event);})()`);
 assert.equal(f.run('V.regions.length'),1);assert.equal(f.run('V.regions[0].w'),140);assert.equal(f.run('V.regions[0].h'),130);
});

test('reference pagination reaches older uploads without losing the first page or viewer order',async()=>{
 const f=await fixture({gallery:true,paginated:true});f.run('S.tab="works";renderPage()');await f.service.action('works-tab',actionButton(f,{v:'references'}),{});assert.equal(f.document.querySelectorAll('#works-grid .tile').length,80);
 await f.service.action('works-more',actionButton(f),{});assert.match(f.requests.at(-1).path,/offset=80/);assert.equal(f.document.querySelectorAll('#works-grid .tile').length,81);assert.equal(f.document.querySelector('[data-act="works-more"]').hidden,true);
 f.run('openViewer("reference-79","references")');assert.equal(f.run('V.list.length'),81);assert.equal(f.run('V.i'),80);
});

test('progressive preview keeps its thumbnail until the high-resolution image has decoded',async()=>{
 const f=await fixture(),loads=previewLoads(f);f.run('openViewer("asset","recent")');const image=f.document.querySelector('.slide[data-o="0"] img');
 assert.equal(image.getAttribute('src'),baseAsset.thumbnail);await previewTick();assert.equal(image.getAttribute('src'),baseAsset.thumbnail);
 loads[0].resolve();await previewTick();assert.equal(image.getAttribute('src'),baseAsset.preview);
});

test('a pending viewer thumbnail reuses the clicked image through the flight and a failed preview retry',async()=>{
 const f=await fixture({motion:'full',systemReduce:false}),loads=previewLoads(f);
 const trigger=f.document.createElement('button');
 trigger.innerHTML='<img src="/painted-thumbnail" alt="">';
 f.document.querySelector('#page').append(trigger);
 const source=trigger.querySelector('img');
 Object.defineProperties(source,{complete:{value:true},naturalWidth:{value:960},naturalHeight:{value:640}});
 const snapshot='data:image/png;base64,AAAA';
 const create=f.document.createElement.bind(f.document);
 f.document.createElement=(name,...options)=>{
  const node=create(name,...options);
  if(name==='canvas'){
   node.getContext=()=>({drawImage(image,x,y,w,h){assert.deepEqual([image,x,y,w,h],[source,0,0,480,320]);}});
   node.toDataURL=()=>snapshot;
  }
  return node;
 };
 f.context.viewerTrigger=trigger;
 f.run('openViewer("asset","recent",{trigger:viewerTrigger})');
 const image=f.run('curImg()');
 assert.equal(image.getAttribute('src'),snapshot);
 assert.equal(f.document.querySelector('.v-fly').getAttribute('src'),snapshot);
 loads[0].reject(new Error('Preview unavailable'));await previewTick();
 f.run('showProgressive(curImg(),img("asset"),true)');
 assert.equal(image.getAttribute('src'),snapshot);
 loads[1].resolve();await previewTick();
 assert.equal(image.getAttribute('src'),baseAsset.preview);
});

test('a high-resolution preview clears the slide loading state while zoomed',async()=>{
 const f=await fixture(),loads=previewLoads(f);
 f.run('openViewer("asset","recent");StudioZoom.toggleNative()');
 await previewTick();
 const slide=f.document.querySelector('.slide[data-o="0"]');
 assert.ok(slide.querySelector('.zoom-plane img'));
 assert.equal(slide.dataset.loading,'1');
 loads[0].resolve();
 await previewTick();
 assert.equal(slide.dataset.loading,'0');
 assert.equal(slide.querySelector('.zoom-plane img').getAttribute('src'),baseAsset.preview);
});

test('a failed preview decode preserves the working thumbnail',async()=>{
 const f=await fixture(),loads=previewLoads(f);f.run('openViewer("asset","recent")');const image=f.document.querySelector('.slide[data-o="0"] img');
 loads[0].reject(new Error('Preview unavailable'));await previewTick();assert.equal(image.getAttribute('src'),baseAsset.thumbnail);
});

test('without image.decode a preview waits for load and retains its fallback on error',async()=>{
 for(const success of [false,true]){const f=await fixture(),loads=previewLoads(f,{decode:false});f.run('openViewer("asset","recent")');const image=f.document.querySelector('.slide[data-o="0"] img');
  await previewTick();assert.equal(image.getAttribute('src'),baseAsset.thumbnail);
  if(success)loads[0].loader.onload?.();else loads[0].loader.onerror?.();await previewTick();assert.equal(image.getAttribute('src'),success?baseAsset.preview:baseAsset.thumbnail);
 }
});

test('a late decoded preview cannot replace a newer source on the same image',async()=>{
 const f=await fixture(),loads=previewLoads(f);f.run('openViewer("asset","recent");showProgressive(curImg(),{...img("asset"),thumbnail:"/new-thumb",preview:"/new-preview"},true)');
 const image=f.document.querySelector('.slide[data-o="0"] img');assert.equal(image.getAttribute('src'),'/new-thumb');loads[1].resolve();await previewTick();assert.equal(image.getAttribute('src'),'/new-preview');loads[0].resolve();await previewTick();assert.equal(image.getAttribute('src'),'/new-preview');
});

test('explicit motion modes control both CSS and JS regardless of the OS preference or old boolean',async()=>{
 for(const systemReduce of [false,true])for(const motion of ['system','reduce','full']){
  const f=await fixture({systemReduce,motion,legacyMotion:false}),reduced=motion==='reduce'||motion==='system'&&systemReduce;
  assert.equal(f.run('RM'),reduced,`${motion}, OS reduce=${systemReduce}`);assert.equal(f.run('D(300)'),reduced?1:300);assert.equal(f.document.documentElement.classList.contains('rm'),reduced);assert.equal(f.document.documentElement.dataset.motion,motion);
 }
});

test('system motion preference changes are live while explicit full and reduce keep their meaning',async()=>{
 const f=await fixture({motion:'system',systemReduce:false});f.setSystemReduce(true);assert.equal(f.run('RM'),true);f.setSystemReduce(false);assert.equal(f.run('RM'),false);
 f.run('S.settings.motion="full";applyMotion()');f.setSystemReduce(true);assert.equal(f.run('D(300)'),300);assert.equal(f.document.documentElement.classList.contains('rm'),false);
 f.run('S.settings.motion="reduce";applyMotion()');f.setSystemReduce(false);assert.equal(f.run('RM'),true);assert.equal(f.document.documentElement.classList.contains('rm'),true);
});

test('legacy motion boolean is used when the server has no explicit motion mode',async()=>{
 const reduced=await fixture({motion:null,legacyMotion:false,systemReduce:false});assert.equal(reduced.run('S.settings.motion'),'reduce');assert.equal(reduced.run('RM'),true);
 const system=await fixture({motion:null,legacyMotion:true,systemReduce:false});assert.equal(system.run('S.settings.motion'),'system');assert.equal(system.run('RM'),false);
});

test('only the resolved reduced mode shortens CSS animations and cannot create a 1ms infinite loop',()=>{
 const components=fs.readFileSync('static/studio.css','utf8'),policy=fs.readFileSync('static/studio-service.css','utf8');
 assert.doesNotMatch(components,/@media\s*\(prefers-reduced-motion/);assert.doesNotMatch(components,/animation-duration:1ms/);
 const rule=policy.match(/html\.rm \*,html\.rm \*::before,html\.rm \*::after\{([^}]+)\}/);assert.ok(rule);assert.match(rule[1],/animation-iteration-count:1!important/);assert.match(components,/animation:rot \.9s linear infinite/);
});

test('viewer theme and dark chrome are held until the closing animation finishes',async()=>{
 const f=await fixture({motion:'full',legacyMotion:true,systemReduce:false});f.run('openViewer("asset","recent")');let finish;
 f.document.querySelector('.slide[data-o="0"] img').animate=()=>({finished:new Promise(resolve=>finish=resolve),cancel(){}});
 f.run('closeViewer()');assert.equal(f.document.documentElement.classList.contains('viewer-present'),true);assert.equal(f.document.querySelector('#app').classList.contains('dark-sb'),true);assert.equal(f.document.querySelector('meta[name="theme-color"]').content,'#0c0c0a');
 finish();await previewTick();assert.equal(f.document.documentElement.classList.contains('viewer-present'),false);assert.equal(f.document.querySelector('#app').classList.contains('dark-sb'),false);assert.equal(f.document.querySelector('meta[name="theme-color"]').content,'#f5f4ef');
});

test('closing an opening viewer reverses the in-flight image and restores the source',async()=>{
 const f=await fixture({motion:'full',systemReduce:false});
 const trigger=f.document.createElement('button');
 trigger.innerHTML=`<img src="${baseAsset.thumbnail}" alt="">`;
 f.document.querySelector('#page').append(trigger);
 const source=trigger.querySelector('img');
 Object.defineProperties(source,{complete:{value:true},naturalWidth:{value:480}});
 f.context.viewerTrigger=trigger;
 f.run('openViewer("asset","recent",{trigger:viewerTrigger})');
 const opening=f.document.querySelector('.v-fly');
 assert.ok(opening);
 assert.equal(source.style.visibility,'hidden');
 await f.run('back()');
 const flights=f.document.querySelectorAll('.v-fly');
 assert.equal(flights.length,1);
 assert.notEqual(flights[0],opening);
 assert.equal(source.style.visibility,'hidden');
 f.run('stopViewerMotion()');
 assert.equal(source.style.visibility,'');
 assert.equal(f.document.querySelector('.v-fly'),null);
});

test('late preview from an earlier attempt cannot complete a retry of the same URL',async()=>{
 const f=await fixture(),loads=previewLoads(f);f.run('openViewer("asset","recent")');
 const image=f.document.querySelector('.slide[data-o="0"] img');
 f.run('showProgressive(curImg(),img("asset"),true)');assert.equal(loads.length,2);
 loads[0].resolve();await previewTick();
 assert.equal(image.getAttribute('src'),baseAsset.thumbnail,'old attempt must not replace the thumbnail');
 assert.equal(image.dataset.loading,'1','old attempt must not finish the new load');
 loads[1].resolve();await previewTick();assert.equal(image.getAttribute('src'),baseAsset.preview);
});


test('a stalled GET response body times out and a later request can succeed',async()=>{
 const f=await fixture();let calls=0;
 f.context.fetch=async()=>{calls++;return {ok:true,status:200,json:()=>calls===1?new Promise(()=>{}):Promise.resolve({ok:true})};};
 const pending=f.service.api('/api/synthetic');await previewTick();assert.ok(f.flushTimers(15000),'GET deadline must be scheduled');
 await assert.rejects(pending);assert.equal((await f.service.api('/api/synthetic')).ok,true);assert.equal(calls,2);
});

test('a timed-out mutation is not automatically sent a second time',async()=>{
 const f=await fixture();let calls=0;f.context.fetch=()=>{calls++;return new Promise(()=>{});};
 const pending=f.service.api('/api/jobs',{method:'POST',body:{prompt:'fixture'}});assert.ok(f.flushTimers(45000),'mutation deadline must be scheduled');
 await assert.rejects(pending);await previewTick();assert.equal(calls,1);
});

test('a hung preview exposes retry after its deadline and retains the thumbnail',async()=>{
 const f=await fixture(),loads=previewLoads(f);f.run('openViewer("asset","recent")');
 const image=f.document.querySelector('.slide[data-o="0"] img');
 assert.ok(f.flushTimers(20000),'preview must have a deadline');await previewTick();
 assert.equal(image.dataset.loading,'error');assert.equal(image.getAttribute('src'),baseAsset.thumbnail);
 loads[0].resolve();await previewTick();assert.equal(image.dataset.loading,'error');
});

test('visibility resume interrupts a hung poll and starts a fresh sync',async()=>{
 const f=await fixture(),realFetch=f.context.fetch;let stateRequests=0,stalledSignal;
 f.context.fetch=(path,opt={})=>{
  if(path==='/api/state?compact=1'&&++stateRequests===1){stalledSignal=opt.signal;return new Promise((resolve,reject)=>opt.signal?.addEventListener('abort',()=>reject(Object.assign(new Error('cancelled'),{name:'AbortError'})),{once:true}));}
  return realFetch(path,opt);
 };
 assert.ok(f.flushTimers(2500));await previewTick();assert.equal(stateRequests,1);
 f.document.dispatchEvent(new f.context.window.Event('visibilitychange'));await previewTick();await previewTick();
 assert.equal(stalledSignal?.aborted,true,'the stale request must be interrupted');
 assert.ok(stateRequests>=2,'a new foreground sync must not wait for the stale request');
});


test('first screen and draft remain usable while optional startup calls never finish',async()=>{
 const blockedPaths=['/api/account','/api/setup/status','/api/models','/api/assets?kind=all&limit=80'];
 const f=await fixture({skipReady:true,blockedPaths,legacyDraft:{prompt:'保留的草稿',refs:['asset'],ratio:'auto'}});
 assert.equal(f.document.querySelector('#tabbar').hidden,false);
 assert.equal(f.run('S.composer.prompt'),'保留的草稿');
 assert.deepEqual(Array.from(f.run('S.composer.refs')),['asset']);
 assert.ok(f.document.querySelector('#prompt'));
 for(const path of blockedPaths)assert.ok(f.requests.some(item=>item.path===path),path);
 assert.equal(f.requests.some(item=>item.path==='/api/assets/asset/info'),false,'wait for initial asset attempt before requesting missing draft metadata');
});


test('backgrounding before startup restores the draft never overwrites the saved draft',async()=>{
 const saved={composer:{prompt:'必须保留的草稿',refs:['asset']},mode:'gen'};
 const f=await fixture({skipReady:true,blockedPaths:['/api/settings'],savedDraft:saved});
 assert.ok(f.requests.some(item=>item.path==='/api/settings'));
 Object.defineProperty(f.document,'hidden',{configurable:true,value:true});
 f.document.dispatchEvent(new f.context.window.Event('visibilitychange'));await previewTick();
 assert.deepEqual(JSON.parse(f.stored.get('studio-demo-composer:fixture')),saved);
});


function uploadXHR(f){
 const requests=[];
 f.context.XMLHttpRequest=class {
  constructor(){this.upload={};this.headers={};this.readyState=0;this.status=0;this.responseText='';this.aborts=0;requests.push(this);}
  open(method,path){this.method=method;this.path=path;}
  setRequestHeader(name,value){this.headers[name.toLowerCase()]=value;}
  send(body){this.body=body;this.sends=(this.sends||0)+1;}
  abort(){this.aborts++;this.onabort?.();}
  sent(loaded){this.upload.onprogress?.({loaded});}
  received(loaded){this.onprogress?.({loaded});}
  headersReceived(){this.readyState=2;this.onreadystatechange?.();}
  complete(status,data){this.status=status;this.responseText=data;this.onload?.();}
 };
 return requests;
}

test('FormData upload remains active while byte progress continues beyond 45 seconds',async()=>{
 const f=await fixture(),xhr=uploadXHR(f),form=new FormData();form.append('description','fixture');
 const controller=new AbortController(),pending=f.service.api('/api/assets',{method:'POST',body:form,signal:controller.signal});
 assert.equal(xhr.length,1);const item=xhr[0];assert.equal(item.path,'/api/assets');assert.equal(item.method,'POST');
 assert.equal(item.withCredentials,true);assert.equal(item.headers['x-csrf-token'],'csrf-fixture');assert.equal(item.headers['content-type'],undefined);
 for(let i=1;i<=4;i++){f.advance(30000);item.sent(i*100);await previewTick();assert.equal(item.aborts,0);}
 item.headersReceived();f.advance(30000);item.received(1);f.advance(30000);item.complete(200,'{\"ok\":true}');
 assert.equal((await pending).ok,true);assert.equal(item.sends,1);controller.abort();assert.equal(item.aborts,0,'success must detach cancellation listener');
});

test('stalled FormData upload reports uncertain timeout and is not resubmitted',async()=>{
 const f=await fixture(),xhr=uploadXHR(f),form=new FormData();form.append('description','fixture');
 const result=f.service.api('/api/assets',{method:'POST',body:form});f.advance(44999);assert.equal(xhr[0].aborts,0);
 f.advance(1);await assert.rejects(result,error=>error.name==='TimeoutError'&&error.uncertain===true);
 assert.equal(xhr.length,1);assert.equal(xhr[0].sends,1);assert.equal(xhr[0].aborts,1);
 assert.equal(xhr[0].onload,null);assert.equal(xhr[0].upload.onprogress,null);
});

test('aborting FormData upload cancels the request once and cleans up its timer',async()=>{
 const f=await fixture(),xhr=uploadXHR(f),form=new FormData(),controller=new AbortController();
 const result=f.service.api('/api/assets',{method:'POST',body:form,signal:controller.signal});controller.abort();
 await assert.rejects(result,error=>error.name==='AbortError');assert.equal(xhr[0].aborts,1);assert.equal(xhr[0].onload,null);
 f.advance(60000);assert.equal(xhr[0].aborts,1);assert.equal(xhr[0].sends,1);
});

test('FormData upload reports malformed JSON and HTTP errors and cleans up',async()=>{
 for(const [status,body,expected] of [[200,'not-json',/服务器返回异常/],[413,'{\"detail\":\"文件过大\"}',/文件过大/]]){
  const f=await fixture(),xhr=uploadXHR(f),form=new FormData(),controller=new AbortController();
  const result=f.service.api('/api/assets',{method:'POST',body:form,signal:controller.signal});xhr[0].complete(status,body);
  await assert.rejects(result,expected);assert.equal(xhr[0].onload,null);assert.equal(xhr[0].upload.onprogress,null);
  controller.abort();f.advance(60000);assert.equal(xhr[0].aborts,0);assert.equal(xhr[0].sends,1);
 }
});

test('duplicate upload progress events without new bytes do not postpone timeout',async()=>{
 const f=await fixture(),xhr=uploadXHR(f),form=new FormData();
 const result=f.service.api('/api/assets',{method:'POST',body:form});xhr[0].sent(100);
 f.advance(30000);xhr[0].sent(100);f.advance(15000);
 await assert.rejects(result,error=>error.name==='TimeoutError'&&error.uncertain===true);
 assert.equal(xhr[0].sends,1);assert.equal(xhr[0].aborts,1);
});

test('initial pageshow does not restart the already completed boot',async()=>{
 const f=await fixture();const before=f.requests.filter(r=>r.path==='/api/auth/state').length;f.emit('pageshow',{persisted:false});for(let i=0;i<4;i++)await previewTick();
 assert.equal(f.requests.filter(r=>r.path==='/api/auth/state').length,before);
});
test('backgrounding cancels marked background reads but preserves explicit user reads',async()=>{
 const f=await fixture(),signals={};let finishUser;f.context.fetch=(path,opt={})=>{signals[path]=opt.signal;return new Promise((resolve,reject)=>{if(path==='/api/user-read')finishUser=()=>resolve({ok:true,json:async()=>({ok:true})});opt.signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'})),{once:true});});};
 const background=f.service.api('/api/background-read',{background:true}),user=f.service.api('/api/user-read');const cancelled=assert.rejects(background,e=>e.name==='AbortError');
 Object.defineProperty(f.document,'hidden',{configurable:true,value:true});f.document.dispatchEvent(new f.context.window.Event('visibilitychange'));await cancelled;
 assert.equal(signals['/api/background-read'].aborted,true);assert.equal(signals['/api/user-read'].aborted,false);finishUser();assert.equal((await user).ok,true);
});
test('long setup and storage reads use 30s and callers can override the read deadline',async()=>{
 const f=await fixture();f.context.fetch=()=>new Promise(()=>{});
 for(const path of ['/api/setup/status','/api/storage']){const pending=f.service.api(path),result=assert.rejects(pending,e=>e.name==='TimeoutError');f.advance(15000);await previewTick();assert.ok(f.flushTimers(30000));await result;}
 const custom=f.service.api('/api/custom',{timeout:23000}),result=assert.rejects(custom,e=>e.name==='TimeoutError');assert.ok(f.flushTimers(23000));await result;
});
test('failed optional startup data retries during the next synchronization',async()=>{
 const paths=['/api/models','/api/setup/status','/api/account','/api/assets?kind=all&limit=80'];const f=await fixture({failOncePaths:paths});
 for(let i=0;i<5;i++)await previewTick();f.flushTimers(2500);for(let i=0;i<8;i++)await previewTick();
 for(const path of paths)assert.equal(f.requests.filter(r=>r.path===path).length,2,path);
 assert.equal(f.service.models()[0].id,'gpt-test');assert.equal(f.run('S.disconnected'),false);
});
test('reopening a viewer before close completes restarts a paused preview',async()=>{
 const f=await fixture({motion:'full',systemReduce:false}),loads=previewLoads(f);f.run('openViewer("asset","recent")');
 const first=f.document.querySelector('.slide[data-o="0"] img');assert.ok(loads.length);let finish;f.document.querySelector('#viewer').animate=()=>({finished:new Promise(resolve=>finish=resolve),cancel(){}});
 f.run('closeViewer()');assert.equal(first.dataset.loading,'paused');f.run('openViewer("asset","recent")');
 assert.ok(loads.length>=2);assert.equal(f.document.querySelector('.slide[data-o="0"] img').dataset.loading,'1');finish?.();
});
test('accepted generation unlocks before an older sync finishes and still requests a fresh post-write state',async()=>{
 const f=await fixture(),realFetch=f.context.fetch;let release,reads=0;const gate=new Promise(resolve=>release=resolve);
 f.context.fetch=async(path,opt={})=>{if(path==='/api/state?compact=1'&&++reads===1)await gate;return realFetch(path,opt);};
 f.flushTimers(2500);await previewTick();assert.equal(reads,1);
 f.run("S.composer.prompt='fresh sync';document.querySelector('#gen').disabled=false");const generate=f.service.generate();for(let i=0;i<3;i++)await previewTick();
 assert.equal(f.requests.filter(r=>r.path==='/api/jobs'&&r.method==='POST').length,1);assert.equal(reads,1);
 await generate;assert.equal(f.document.querySelector('#gen').disabled,false);assert.equal(reads,1);
 release();for(let i=0;i<5;i++)await previewTick();assert.ok(reads>=2,'must fetch state after the accepted write');
});
test('missing draft reference metadata retries after a temporary read failure',async()=>{
 const path='/api/assets/missing-draft/info',savedDraft={composer:{prompt:'保留草稿',refs:['missing-draft']},mode:'gen'},f=await fixture({savedDraft,failOncePaths:[path]});
 for(let i=0;i<6;i++)await previewTick();assert.equal(f.requests.filter(r=>r.path===path).length,1);assert.deepEqual(Array.from(f.run('S.composer.refs')),['missing-draft']);
 f.flushTimers(2500);for(let i=0;i<8;i++)await previewTick();assert.equal(f.requests.filter(r=>r.path===path).length,2);assert.ok(f.run('img("missing-draft")'));
});
test('failed task load places retry feedback on the button the user clicked',async()=>{
 const f=await fixture(),realFetch=f.context.fetch;let calls=0,release;const gate=new Promise(resolve=>release=resolve);
 f.context.fetch=async(path,opt={})=>{if(path==='/api/jobs/job'){if(++calls===1)return {ok:false,status:503,json:async()=>({detail:'fixture fail'})};await gate;return {ok:true,json:async()=>makeJob('job')};}return realFetch(path,opt);};
 await f.service.taskInfo('job');const retry=f.document.querySelector('[data-task-retry]');assert.ok(retry);retry.click();await previewTick();
 assert.equal(retry.getAttribute('aria-busy'),'true');assert.equal(retry.textContent,'重新读取');assert.equal(retry.dataset.actionPhase,'press');f.advance(180);assert.equal(retry.dataset.actionPhase,'hold');assert.equal(retry.querySelector('.action-signal'),null);f.advance(920);assert.match(f.document.querySelector('.action-status').textContent,/正在读取任务/);const header=f.document.querySelector('[data-task-refresh]');assert.notEqual(header?.getAttribute('aria-busy'),'true');
 release();for(let i=0;i<5;i++)await previewTick();assert.equal(calls,2);assert.ok(f.document.querySelector('[data-task-refresh]'));
});
test('successful login while backgrounded resumes boot without returning to login',async()=>{
 const f=await fixture({unauth:true});f.context.FormData=class{constructor(form){this.rows=[...form.querySelectorAll('input[name]')].map(input=>[input.name,input.value]);}[Symbol.iterator](){return this.rows[Symbol.iterator]();}};
 const realFetch=f.context.fetch;let release;const gate=new Promise(resolve=>release=resolve);let signedIn=false;
 f.context.fetch=async(path,opt={})=>{if(path==='/api/auth/login'){await gate;signedIn=true;return {ok:true,json:async()=>({ok:true})};}if(path==='/api/auth/state'&&signedIn)return {ok:true,json:async()=>({initialized:true,authenticated:true,csrf:'csrf-fixture',cache_scope:'fixture'})};return realFetch(path,opt);};
 f.document.querySelector('#login-form').dispatchEvent(new f.context.window.Event('submit',{bubbles:true,cancelable:true}));await previewTick();
 Object.defineProperty(f.document,'hidden',{configurable:true,value:true});f.document.dispatchEvent(new f.context.window.Event('visibilitychange'));release();for(let i=0;i<5;i++)await previewTick();
 assert.equal(f.document.querySelector('#login-form'),null);
 Object.defineProperty(f.document,'hidden',{configurable:true,value:false});f.document.dispatchEvent(new f.context.window.Event('visibilitychange'));for(let i=0;i<12;i++)await previewTick();
 assert.equal(f.document.querySelector('#login-form'),null);assert.equal(f.document.querySelector('#tabbar').hidden,false);
});
test('session expiration and relogin reset batch pagination before loading more',async()=>{
 const f=await fixture(),realFetch=f.context.fetch,batchOffsets=[];f.context.FormData=class{constructor(form){this.rows=[...form.querySelectorAll('input[name]')].map(input=>[input.name,input.value]);}[Symbol.iterator](){return this.rows[Symbol.iterator]();}};
 f.context.fetch=async(path,opt={})=>{
  if(path==='/api/expired')return {ok:false,status:401,json:async()=>({detail:'expired'})};
  if(path==='/api/auth/login')return {ok:true,json:async()=>({ok:true})};
  if(path.startsWith('/api/batches?limit=30&offset=')){const offset=Number(new URL(path,'http://fixture').searchParams.get('offset'));batchOffsets.push(offset);return {ok:true,json:async()=>({items:Array.from({length:30},(_,i)=>({id:'page-'+(offset+i),created:1000,jobs:[makeJob('j-'+(offset+i))]})),total:100})};}
  return realFetch(path,opt);
 };
 const b=f.document.createElement('button');b.dataset.act='batch-more';await f.service.action('batch-more',b);await f.service.action('batch-more',b);assert.deepEqual(batchOffsets,[2,32]);
 await assert.rejects(f.service.api('/api/expired'));assert.ok(f.document.querySelector('#login-form'));
 f.document.querySelector('#login-form').dispatchEvent(new f.context.window.Event('submit',{bubbles:true,cancelable:true}));for(let i=0;i<15;i++)await previewTick();assert.equal(f.document.querySelector('#login-form'),null);
 await f.service.action('batch-more',b);assert.deepEqual(batchOffsets.slice(-2),[0,30]);
});

test('two intentional submissions each have their own id, the button never displays a task result',async()=>{
  const f=await fixture();f.run('S.composer.prompt="山谷"');
  const button=f.document.querySelector('#gen');
  await f.service.generate();assert.equal(button.disabled,false);
  await f.service.generate();
  const sends=f.requests.filter(r=>r.path==='/api/jobs'&&r.method==='POST');
  assert.equal(sends.length,2);assert.ok(sends[0].body.operation_id);assert.notEqual(sends[0].body.operation_id,sends[1].body.operation_id);
  assert.equal(button.textContent,'生成');assert.equal(button.hasAttribute('data-action-phase'),false);
  assert.match(f.document.querySelector('#composer-announcement').textContent,/已入队 · 1 项任务/);
  assert.equal(f.flushTimers(1700),0,'submission must not have a cosmetic lock');
});

test('503 presents one actionable warning button; retry uses the same operation id and only a real receipt counts',async()=>{
  const f=await fixture(),fetch=f.context.fetch,status=f.document.querySelector('#composer-announcement'),button=f.document.querySelector('#gen');
  const notice=f.document.querySelector('#composer-receipt'),sends=[];let release,retryRelease;
  const holding=new Promise(resolve=>release=resolve),retryHolding=new Promise(resolve=>retryRelease=resolve);
  f.run('Object.assign(S.composer,{prompt:"重试生成",count:4})');
  f.context.fetch=async(path,opt={})=>{
    if(path==='/api/jobs'&&opt.method==='POST'){
      sends.push(JSON.parse(opt.body));
      if(sends.length===1){await holding;return {ok:false,status:503,json:async()=>({detail:'暂不可用'})};}
      if(sends.length===2){await retryHolding;return {ok:true,status:200,json:async()=>({batch_id:'real',ids:['one','two','three']})};}
      return {ok:true,status:200,json:async()=>({ok:true})};
    }
    return fetch(path,opt);
  };
  const first=f.service.generate();await previewTick();await f.service.generate();assert.equal(sends.length,1);
  f.advance(180);assert.equal(button.querySelector('.action-signal').textContent,'提交中…');assert.ok(notice.hidden);
  release();await first;assert.equal(button.disabled,false);assert.match(status.textContent,/提交未确认/);
  assert.ok(notice.hidden);assert.equal(button.textContent,'重试');assert.equal(button.hasAttribute('data-submit-retry'),true);
  assert.equal(button.getAttribute('aria-label'),'重试生成');assert.doesNotMatch(f.document.querySelector('#toast').textContent,/提交未确认|暂不可用/);
  const retry=f.service.generate();await previewTick();assert.equal(button.textContent,'重试中…');assert.equal(button.disabled,true);
  await f.service.generate();assert.equal(sends.length,2);
  f.advance(180);assert.equal(button.querySelector('.action-signal').textContent,'重试中…');
  retryRelease();await retry;assert.equal(sends[0].operation_id,sends[1].operation_id);
  assert.equal(status.textContent,'生图：已入队 · 3 项任务');assert.equal(notice.hidden,false);assert.equal(f.document.querySelector('#composer-queue').hidden,true);
  assert.equal(button.textContent,'生成');assert.equal(button.hasAttribute('data-action-phase'),false);
  await f.service.generate();assert.equal(sends.length,3);assert.notEqual(sends[1].operation_id,sends[2].operation_id);
  assert.match(status.textContent,/提交未确认/);assert.ok(notice.hidden);assert.equal(button.textContent,'重试');
});

test('403 stays contextual and a body prompt error goes next to its editable field, neither becomes Retry',async()=>{
  const f=await fixture(),fetch=f.context.fetch,button=f.document.querySelector('#gen'),prompt=f.document.querySelector('#prompt');
  f.run('S.composer.prompt="保留此草稿"');let sends=0;
  f.context.fetch=(path,opt={})=>path==='/api/jobs'&&opt.method==='POST'
    ?Promise.resolve(++sends===1?{ok:false,status:403,json:async()=>({detail:'登录状态已更新，请刷新页面后再试'})}
      :{ok:false,status:422,json:async()=>({detail:[{loc:['body','prompt'],msg:'Invalid prompt'}]})}):fetch(path,opt);
  await f.service.generate();
  assert.equal(f.document.querySelector('#composer-receipt').hidden,true);
  assert.match(f.document.querySelector('#composer-params-issue').textContent,/登录状态已更新/);
  assert.match(f.document.querySelector('#composer-announcement').textContent,/登录状态已更新/);
  assert.equal(button.disabled,false);assert.equal(button.textContent,'生成');assert.equal(f.run('S.composer.prompt'),'保留此草稿');
  await f.service.generate();
  assert.equal(f.document.querySelector('#composer-params-issue').hidden,true);
  assert.match(f.document.querySelector('#composer-prompt-issue').textContent,/有效的提示词/);
  assert.equal(prompt.getAttribute('aria-invalid'),'true');assert.equal(prompt.getAttribute('aria-describedby'),'composer-prompt-issue');assert.equal(button.textContent,'生成');
  prompt.value='新的提示';prompt.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));
  assert.equal(f.document.querySelector('#composer-prompt-issue').hidden,true);assert.equal(prompt.hasAttribute('aria-invalid'),false);
});

test('changing a failed draft clears stale retry before submitting a different operation id',async()=>{
  const f=await fixture(),fetch=f.context.fetch,button=f.document.querySelector('#gen'),prompt=f.document.querySelector('#prompt'),writes=[];
  f.run('S.composer.prompt="失败的初稿"');let release;const held=new Promise(resolve=>release=resolve);
  f.context.fetch=async(path,opt={})=>{
    if(path==='/api/jobs'&&opt.method==='POST'){
      writes.push(JSON.parse(opt.body));
      if(writes.length===1)return {ok:false,status:503,json:async()=>({detail:'不可用'})};
      await held;return {ok:true,json:async()=>({batch_id:'new',ids:['new']})};
    }
    return fetch(path,opt);
  };
  await f.service.generate();assert.equal(button.textContent,'重试');
  prompt.value='改过的提示词';prompt.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));
  assert.equal(button.textContent,'生成');assert.equal(button.hasAttribute('data-submit-retry'),false);
  const next=f.service.generate();await previewTick();f.advance(180);
  assert.equal(button.querySelector('.action-signal').textContent,'提交中…');
  assert.equal(writes.length,2);assert.notEqual(writes[1].operation_id,writes[0].operation_id);
  assert.equal(writes[1].prompt,'改过的提示词');release();await next;
  assert.equal(button.textContent,'生成');
});

test('a late failure belongs to its captured draft, not a prompt edited in flight',async()=>{
  const f=await fixture(),fetch=f.context.fetch,button=f.document.querySelector('#gen'),prompt=f.document.querySelector('#prompt');
  f.run('S.composer.prompt="在途初稿"');
  let release;const gate=new Promise(resolve=>release=resolve);
  f.context.fetch=async(path,opt={})=>{
    if(path==='/api/jobs'&&opt.method==='POST'){await gate;return {ok:false,status:503,json:async()=>({detail:'暂不可用'})};}
    return fetch(path,opt);
  };
  const pending=f.service.generate();await previewTick();
  prompt.value='在途修改';prompt.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));
  release();await pending;
  assert.equal(button.textContent,'生成');assert.equal(button.hasAttribute('data-submit-retry'),false);
  assert.doesNotMatch(f.document.querySelector('#composer-announcement').textContent,/可从按钮重试/);
});

test('a mounted upscale submission is independent of generation and uses the same request/receipt boundary',async()=>{
  const f=await fixture(),fetch=f.context.fetch;
  f.run('S.upc.src="asset";S.mode="up";renderPage()');
  for(let i=0;i<5;i++)await previewTick();
  const button=f.document.querySelector('#gen');assert.equal(button.disabled,false);
  let release;const holding=new Promise(resolve=>release=resolve),writes=[];
  f.context.fetch=async(path,opt={})=>{
    if(path==='/api/assets/asset/upscale'&&opt.method==='POST'){
      writes.push(JSON.parse(opt.body));await holding;return {ok:true,status:200,json:async()=>({batch_id:'up-receipt',ids:['up01']})};
    }
    return fetch(path,opt);
  };
  const up=f.service.action('up-start',button);await previewTick();
  await f.service.action('up-start',button);assert.equal(writes.length,1);assert.ok(writes[0].operation_id);
  f.advance(180);assert.equal(button.querySelector('.action-signal').textContent,'提交中…');
  f.run('S.composer.prompt="同时生图";S.mode="gen";renderPage()');await f.service.generate();
  release();await up;
  assert.equal(f.document.querySelector('#composer-receipt b').textContent,'已入队 · 1 项任务');
  assert.equal(f.run('composerOutcomes.gen.batchId'),'batch');
  f.run('S.mode="up";renderPage()');assert.equal(f.run('composerOutcomes.up.batchId'),'up-receipt');
  assert.equal(f.document.querySelector('#gen').disabled,false);assert.equal(f.document.querySelector('#gen').textContent,'开始超分');
});

test('a 503 for upscale cannot recolor generation and retry keeps upscale input and id in its own mode',async()=>{
  const f=await fixture(),fetch=f.context.fetch,writes=[];
  f.run('S.upc.src="asset";S.mode="up";renderPage()');for(let i=0;i<6;i++)await previewTick();
  const sending=()=>f.document.querySelector('#gen');const req=f.document.querySelector('#cu-inj');req.value='保持轮廓';
  f.context.fetch=async(path,opt={})=>{
    if(path==='/api/assets/asset/upscale'&&opt.method==='POST'){
      writes.push(JSON.parse(opt.body));
      if(writes.length===1)return {ok:false,status:503,json:async()=>({detail:'不可用'})};
      return {ok:true,status:200,json:async()=>({batch_id:'up-only',ids:['up-only']})};
    }
    return fetch(path,opt);
  };
  req.dispatchEvent(new f.context.window.Event('input',{bubbles:true}));
  await f.service.action('up-start',sending());assert.equal(sending().textContent,'重试');
  f.run('S.mode="gen";renderPage()');assert.equal(sending().textContent,'生成');
  f.run('S.mode="up";renderPage()');assert.equal(sending().textContent,'重试');assert.equal(sending().getAttribute('aria-label'),'重试超分');
  await f.service.action('up-start',sending());assert.equal(sending().textContent,'开始超分');assert.equal(writes.length,2);
  assert.equal(writes[0].operation_id,writes[1].operation_id);assert.equal(writes[1].upscale_requirements,'保持轮廓');
  assert.equal(f.run('composerOutcomes.up.batchId'),'up-only');assert.equal(f.run('composerOutcomes.gen'),null);
});

test('a text-only 403 remains a permission problem, not an ambiguous retry',async()=>{
  const f=await fixture(),fetch=f.context.fetch,button=f.document.querySelector('#gen');
  f.run('S.composer.prompt="权限不足的样张"');
  f.context.fetch=(path,opt={})=>path==='/api/jobs'&&opt.method==='POST'
      ?Promise.resolve({ok:false,status:403,json:async()=>{throw new SyntaxError('HTML')}}):fetch(path,opt);
  await f.service.generate();
  assert.equal(button.textContent,'生成');assert.equal(button.hasAttribute('data-submit-retry'),false);
  assert.equal(f.document.querySelector('#composer-params-issue').textContent,'当前无提交权限，请检查登录状态');
});

test('without a safe operation number an unconfirmed draft is not sent again unchanged',async()=>{
  const f=await fixture(),fetch=f.context.fetch,button=f.document.querySelector('#gen');let posts=0;
  f.context.crypto=undefined;f.run('S.composer.prompt="无法编号的提交"');
  f.context.fetch=(path,opt={})=>path==='/api/jobs'&&opt.method==='POST'
      ?Promise.resolve(++posts && {ok:false,status:503,json:async()=>({detail:'服务超时'})}):fetch(path,opt);
  await f.service.generate();
  assert.equal(button.textContent,'生成');assert.equal(button.getAttribute('aria-disabled'),'true');assert.match(f.document.querySelector('#composer-params-issue').textContent,/到任务队列核对/);
  await f.service.generate();assert.equal(posts,1);
});
