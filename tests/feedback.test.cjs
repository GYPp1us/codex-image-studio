const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');

function fixture(markup){
  const {window}=parseHTML(`<html><body><main>${markup}</main></body></html>`), {document}=window;
  let observer,time=0,id=0; const timers=new Map();
  class Observer{constructor(fn){observer=fn;}observe(){}}
  const context=vm.createContext({window,document,MutationObserver:Observer,Promise,
    setTimeout(fn,ms){timers.set(++id,{fn,at:time+ms});return id;},
    clearTimeout(id){timers.delete(id);},
    getComputedStyle:el=>({position:el.style.position||'static',opacity:el.style.opacity})});
  vm.runInContext(fs.readFileSync('static/studio-feedback.js','utf8'),context);
  return {document,window,context,feedback:vm.runInContext('StudioFeedback',context),
    status:document.querySelector('.action-status'),button:document.querySelector('button'),
    advance(ms){time+=ms;for(const [id,t] of [...timers])if(t.at<=time){timers.delete(id);t.fn();}},
    notify(target,addedNodes=[]){observer([{target,type:'childList',addedNodes}]);},
    changed(target){observer([{target,type:'attributes'}]);}};
}
function gate(){let resolve,reject;const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail;});return {promise,resolve,reject};}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('immediate single flight: starts synchronously during activation and restores original disabled/ARIA on thrown error',async()=>{
  const f=fixture('<button disabled aria-busy="false">分享</button>'),b=f.button;let reentrant,calls=0;
  const task=f.feedback.run('share',b,()=>{calls++; reentrant=f.feedback.run('share',b,()=>calls++);throw Error('failed');},{immediate:true});
  assert.strictEqual(reentrant,task);assert.equal(calls,1);assert.equal(b.dataset.actionPhase,'press');assert.equal(b.getAttribute('aria-busy'),'true');
  await assert.rejects(task,/failed/);assert.equal(f.feedback.busy('share'),false);assert.equal(b.disabled,true);assert.equal(b.getAttribute('aria-busy'),'false');
  assert.equal(b.dataset.actionPhase,undefined);assert.match(f.status.textContent,/分享：未能完成/);f.advance(1100);assert.equal(b.dataset.actionPhase,undefined);
});
test('cached response settles immediately: no hold, flash, delayed unlock or stale timer',async()=>{
  const f=fixture('<button>保存</button>'),b=f.button;let calls=0;
  const first=f.feedback.run('save',b,()=>++calls),duplicate=f.feedback.run('save',b,()=>++calls);
  assert.strictEqual(first,duplicate);assert.equal(b.disabled,true);assert.equal(b.textContent,'保存');
  assert.equal(await first,1);assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);assert.equal(b.querySelector('.action-signal'),null);
  assert.equal(await f.feedback.run('save',b,()=>++calls),2);f.advance(2000);
  assert.equal(f.status.textContent,'');assert.equal(f.status.hasAttribute('data-caption'),false);assert.equal(b.hasAttribute('data-pending'),false);
});
test('very common intermediate delay: same label, same SVG and children, just the active button and no lengthy caption',async()=>{
  for(const markup of ['保存<span>当前设置<br>和草稿</span>','<span class="icon"><svg aria-hidden="true"><path></path></svg></span><b>保存</b>','<svg aria-hidden="true"><path></path></svg>']){
    const f=fixture(`<button aria-label="保存文件">${markup}</button><button>取消</button>`),b=f.button,g=gate(),children=[...b.childNodes];
    const listeners=b.lastElementChild;let clicks=0;listeners.addEventListener('click',()=>clicks++);
    const task=f.feedback.run('save',b,()=>g.promise);await tick();
    f.advance(179);assert.equal(b.dataset.actionPhase,'press');f.advance(1);assert.equal(b.dataset.actionPhase,'hold');
    assert.deepEqual([...b.childNodes].filter(n=>!n.classList?.contains('action-signal')),children);
    assert.equal(b.getAttribute('aria-label'),'保存文件');assert.equal(b.querySelector('[data-pending-icon],[data-pending-content],.action-spinner'),null);
    assert.equal(b.querySelectorAll(':scope > .action-signal').length,0);
    assert.equal(f.document.querySelectorAll('[aria-busy=true]').length,1);assert.equal(f.status.textContent,'');
    g.resolve();await task;assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);listeners.dispatchEvent(new f.window.Event('click'));assert.equal(clicks,1);
    f.advance(300);assert.equal(b.dataset.actionPhase,undefined);assert.equal(b.querySelector('.action-signal'),null);
  }
});
test('long hold: label stays editable, screen-reader status lives outside the control, no false success on an untyped result',async()=>{
  const f=fixture('<button>生成<span hidden>已加入</span></button>'),b=f.button,g=gate();
  const task=f.feedback.run('generate',b,()=>g.promise);await tick();
  f.advance(1099);assert.equal(f.status.textContent,'');f.advance(1);assert.equal(f.status.textContent,'生成：正在处理…');
  assert.equal(b.contains(f.status),false);assert.equal(b.getAttribute('aria-label'),null);
  b.innerHTML='<b>新的状态</b>';f.notify(b,[b.firstChild]);assert.equal(b.querySelector('b').textContent,'新的状态');assert.equal(b.querySelector('.action-signal'),null);
  g.resolve(undefined);await task;assert.equal(f.status.textContent,'生成：等待结束');assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);
});
test('only confirmed business receipts produce affirmative feedback; false, null, swallowed error and abort never do',async()=>{
  for(const value of [{batch_id:'1'},false,null,undefined,{},'abort']){
    const f=fixture('<button>生成</button>'),g=gate(),b=f.button;
    const task=f.feedback.run('send',b,()=>g.promise,{receipt:r=>r?.batch_id?'已加入任务队列':''});await tick();f.advance(1100);
    if(value==='abort'){const failed=assert.rejects(task,{name:'AbortError'});g.reject(Object.assign(Error('cancel'),{name:'AbortError'}));await failed;}
    else{g.resolve(value);assert.equal(await task,value);}
    assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);
    assert.equal(f.status.textContent.includes('已加入任务队列'),!!value?.batch_id);assert.doesNotMatch(f.status.textContent,/生成成功|生成完成/);
  }
});
test('failure unlocks immediately, permits retry and cannot leave an old outcome decorating the new wait',async()=>{
  const f=fixture('<button>重试</button>'),b=f.button,g=gate();
  await assert.rejects(f.feedback.run('retry',b,()=>Promise.reject(Error('503'))),/503/);
  assert.equal(b.dataset.actionPhase,undefined);assert.equal(b.disabled,false);
  const second=f.feedback.run('retry',b,()=>g.promise);f.advance(1200);
  assert.equal(b.dataset.actionPhase,'hold');assert.equal(b.disabled,true);assert.equal(f.status.textContent,'重试：正在处理…');
  g.resolve(false);await second;assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);
});
test('a keyed rerender paints the current phase, keeps its own original accessibility and disabled state',async()=>{
  const f=fixture('<button data-act="save" data-id="one">保存</button>'),old=f.button,g=gate();
  const task=f.feedback.run('action:save:one',old,()=>g.promise);f.advance(180);
  old.outerHTML='<button data-act="save" data-id="one" disabled aria-busy="false" aria-label="再次保存">保存</button>';
  const replacement=f.document.querySelector('button');f.notify(f.document.body,[replacement]);assert.equal(replacement.dataset.actionPhase,'hold');
  assert.equal(replacement.getAttribute('aria-busy'),'true');assert.equal(replacement.querySelector('.action-signal'),null);
  g.resolve();await task;assert.equal(replacement.disabled,true);assert.equal(replacement.getAttribute('aria-busy'),'false');assert.equal(replacement.getAttribute('aria-label'),'再次保存');
  assert.equal(old.dataset.pending,undefined);
});
test('keyed rebind: an old operation cannot steal the later button, even while both are active',async()=>{
  const f=fixture('<button data-act="more">加载更多</button>'),b=f.button,a=gate(),c=gate();
  const pa=f.feedback.run('page:a',b,()=>a.promise),pb=f.feedback.run('page:b',b,()=>c.promise);
  f.advance(180);a.resolve(true);await pa;assert.equal(b.dataset.pendingKey,'page:b');assert.equal(b.dataset.actionPhase,'hold');assert.equal(b.disabled,true);
  c.resolve();await pb;assert.equal(b.disabled,false);assert.equal(b.hasAttribute('aria-busy'),false);assert.equal(b.dataset.actionPhase,undefined);
});
test('business reuses the same node for another idle page or item: old busy and outcome are removed',async()=>{
  for(const attr of ['pendingKey','id']){
    const f=fixture('<button data-act="more" data-id="a">加载更多</button>'),b=f.button,a=gate();
    if(attr==='pendingKey')b.dataset.pendingKey='page:a';
    const pa=f.feedback.run(f.feedback.keyFor(b),b,()=>a.promise,{receipt:()=> '已提交'});f.advance(1200);
    b.dataset[attr]=attr==='pendingKey'?'page:b':'b';f.changed(b);
    assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);
    a.resolve(true);await pa;assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);assert.doesNotMatch(f.status.textContent,/已提交/);
  }
});
test('a background tab resumes a still-current hold; a closed operation cannot show up on return',async()=>{
  const f=fixture('<button>保存</button>'),b=f.button,g=gate();
  f.document.hidden=true;const task=f.feedback.run('save',b,()=>g.promise);f.advance(1200);assert.equal(f.status.textContent,'');
  f.document.hidden=false;f.document.dispatchEvent(new f.window.Event('visibilitychange'));assert.equal(f.status.textContent,'保存：正在处理…');
  f.document.hidden=true;g.resolve(true);await task;f.document.hidden=false;f.document.dispatchEvent(new f.window.Event('visibilitychange'));assert.equal(f.status.textContent,'');
});
test('bad optional receipt cannot block business, and a fixed trigger never changes its positioning',async()=>{
  const f=fixture('<button style="position:fixed">保存</button>'),b=f.button;
  const p=f.feedback.run('a',b,()=>true,{receipt:()=>{throw Error('display formatter');}});
  assert.equal(b.dataset.actionAnchor,undefined);assert.equal(await p,true);assert.equal(f.feedback.busy('a'),false);
});
test('two bespoke submitters have separate keys; a form can keep its own lock and status after completion',async()=>{
  const f=fixture('<button>A</button><button>B</button>'),[a,b]=f.document.querySelectorAll('button'),g=gate(),h=gate();
  const pa=f.feedback.runButton(a,()=>{a.disabled=true;return g.promise;},{manageDisabled:false,localStatus:true});
  const pb=f.feedback.runButton(b,()=>h.promise);assert.notEqual(a.dataset.pendingKey,b.dataset.pendingKey);
  f.advance(1100);assert.equal(a.dataset.actionPhase,'hold');assert.equal(f.status.textContent,'B：正在处理…');
  g.resolve();await pa;assert.equal(a.disabled,true);assert.equal(a.hasAttribute('aria-busy'),false);
  h.resolve();await pb;assert.equal(b.disabled,false);
});
test('a provider default selection acts once, displays hold only for the initiating control and allows retry on failure',async()=>{
  const f=fixture('<button data-text-default="text-one">设为默认</button>'),b=f.button,g=gate(),errors=[],paths=[];
  Object.assign(f.context,{StudioService:{api:path=>{paths.push(path);return g.promise;},report:e=>errors.push(e.message)}});
  vm.runInContext(fs.readFileSync('static/studio-image-provider.js','utf8'),f.context);
  b.click();b.click();f.advance(180);assert.deepEqual(paths,['/api/settings/providers/text/text-one/select']);
  assert.equal(b.dataset.actionPhase,'hold');assert.equal(b.textContent,'设为默认');g.reject(Error('服务不可用'));await tick();
  assert.equal(b.disabled,false);assert.equal(b.dataset.actionPhase,undefined);assert.deepEqual(errors,['服务不可用']);
});
test('the scale and level form part of a tile budget read key; one repeat does not send another read',async()=>{
  const f=fixture('<div id="tile-fixture"></div>');Object.assign(f.context,{esc:String,addEventListener(){}});
  vm.runInContext(fs.readFileSync('static/studio-tile-plans.js','utf8'),f.context);
  const plans=vm.runInContext('StudioTilePlans',f.context),host=f.document.querySelector('#tile-fixture'),g=gate(),reads=[];
  host.innerHTML=plans.entry('asset','2×',{index:1})+plans.entry('asset','2×',{index:2});
  const [one,two]=host.querySelectorAll('button'),api={asset:()=>({}),api:path=>{reads.push(path);return g.promise;}};
  const task=plans.edit(api,one),duplicate=plans.edit(api,one);assert.strictEqual(task,duplicate);
  assert.equal(one.disabled,true);assert.equal(two.disabled,false);assert.notEqual(one.dataset.pendingKey,two.dataset.pendingKey);
  f.advance(200);assert.equal(one.dataset.actionPhase,'hold');assert.equal(two.dataset.actionPhase,undefined);
  const rejected=assert.rejects(task,/fixture/);g.reject(Error('fixture'));await rejected;
  assert.equal(reads.length,1);assert.equal(one.disabled,false);assert.equal(one.dataset.actionPhase,undefined);
});
test('a folder submit keeps the named confirm button and its inline failure and retry',async()=>{
  const f=fixture('<button data-dir="create">新建</button>'),app=f.document.querySelector('main'),g=gate();let calls=0;
  Object.assign(f.context,{app,S:{},StudioFolders:{path:()=>[]},StudioSelection:{chosen:()=>[]},
    StudioService:{api:()=>{calls++;return g.promise;},report:()=>assert.fail()},crypto:{randomUUID:()=> 'ephemeral'},
    icon:()=>'',esc:String,$:(s,el)=>el.querySelector(s),openSheet:({html})=>{const layer=f.document.createElement('section');layer.innerHTML=html;app.append(layer);return layer;}});
  vm.runInContext(fs.readFileSync('static/studio-folder-actions.js','utf8'),f.context);
  f.button.click();const form=app.querySelector('.dir-form');assert.ok(form);form.querySelector('input').value='folder';
  const confirm=form.querySelector('button[type=submit]'),post=()=>form.onsubmit(new f.window.Event('submit'));
  const pending=post();post();f.advance(200);assert.equal(confirm.dataset.actionPhase,'hold');assert.equal(confirm.getAttribute('aria-label'),'确认');
  g.reject(Error('未保存'));await pending;assert.equal(confirm.disabled,false);assert.equal(calls,1);assert.equal(confirm.dataset.actionPhase,undefined);
  assert.equal(form.querySelector('.dir-feedback').textContent,'未保存');
});

test('inline waiting copy belongs to a keyed button only while the underlying request is still pending',async()=>{
  const f=fixture('<button data-act="generate" data-wait-copy="提交中…"><span>生成</span></button>'),old=f.button,g=gate();
  const p=f.feedback.run('action:generate:',old,()=>g.promise,{localStatus:true});
  f.advance(179);assert.equal(old.querySelector('.action-signal'),null);
  f.advance(1);assert.equal(old.querySelector('.action-signal').textContent,'提交中…');
  assert.equal(old.querySelector('.action-signal').getAttribute('aria-hidden'),'true');
  old.outerHTML='<button data-act="generate" data-wait-copy="提交中…"><span>生成</span></button>';
  const replacement=f.document.querySelector('button');f.notify(f.document.body,[replacement]);
  f.advance(1000);assert.equal(f.status.textContent,'生成：提交中…');assert.equal(f.status.hasAttribute('data-caption'),false);
  g.resolve({batch_id:'1'});await p;assert.equal(replacement.disabled,false);
  assert.equal(replacement.textContent,'生成');assert.equal(replacement.hasAttribute('data-action-phase'),false);assert.equal(f.status.textContent,'');
});
