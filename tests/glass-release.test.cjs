const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');

function material(address){
  let url=new URL(address), depth={depth:2};
  const calls=[], listeners={};
  const document={documentElement:{dataset:{}},addEventListener(type,fn){listeners[type]=fn;},
    querySelector(selector){return selector==='#viewer'?{classList:{contains:()=>false}}:{childElementCount:0};}};
  const env={document,URL,URLSearchParams,location:{get search(){return url.search;},get href(){return url.href;}},
    MutationObserver:class{observe(){}},addEventListener:(type,fn)=>{listeners[type]=fn;},
    history:{get state(){return depth;},replaceState(info,unused,next){calls.push({info,url:next.href});url=next;}},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/studio-material.js'),'utf8'),env);
  return {api:env.StudioGlassDesign,calls,listeners,document,setURL(next){url=new URL(next);},address:()=>url,depth};
}
test('legacy never changes appearance nor writes any URL state',()=>{
  const f=material('https://studio.test/?unrelated=1');
  assert.equal(f.api.active(),false);
  assert.equal(f.api.setMode('glass'),false);
  assert.equal(f.api.mode(),null);
  assert.deepEqual(f.calls,[]);
});
test('Solid shuts down on the current page and normalizes history back without changing depth',()=>{
  const f=material('https://studio.test/?material=glass&glass=viewer&other=1#folder');
  f.listeners.DOMContentLoaded();
  assert.equal(f.api.active(),true);
  assert.equal(f.api.setMode('mist'),false);
  assert.equal(f.api.setMode('solid'),true);
  assert.equal(f.document.documentElement.dataset.material,'solid');
  assert.equal(f.address().searchParams.get('material'),'solid');
  assert.equal(f.address().searchParams.has('glass'),false);
  assert.equal(f.address().searchParams.get('other'),'1');
  assert.equal(f.address().hash,'#folder');
  assert.strictEqual(f.calls[0].info,f.depth);
  f.setURL('https://studio.test/?material=glass&other=1');f.listeners.popstate();
  assert.equal(f.address().searchParams.get('material'),'solid');
  assert.strictEqual(f.calls[1].info,f.depth);
  assert.equal(f.api.setMode('glass'),true);
  assert.equal(f.address().searchParams.get('material'),'glass');
});
test('persistent dock retains all real route buttons, indicators and text labels',()=>{
  const {document}=parseHTML(fs.readFileSync(require.resolve('../static/index.html'),'utf8'));
  const dock=document.querySelector('#main-choice');
  const nav=document.querySelector('#tabbar');
  assert.equal(nav.getAttribute('aria-label'),'主导航');
  assert.equal(dock.parentElement,nav);
  assert.equal(dock.hasAttribute('data-glass-choice'),true);
  const buttons=[...dock.querySelectorAll('button')];
  assert.deepEqual(buttons.map(b=>b.dataset.tab),['create','pipeline','works','queue','templates']);
  assert.deepEqual(buttons.map(b=>b.querySelector('.choice-label').textContent),['创作','编排','资产','任务','模板']);
  assert.ok(buttons.every(b=>b.dataset.act==='tab'&&b.getAttribute('type')==='button'));
  assert.equal(document.querySelectorAll('#badge,#pipe-dot,#tab-ind').length,3);
});

test('browser Forward cannot leave a phantom overlay depth; ordinary Back still closes layers',()=>{
  const ui=fs.readFileSync(require.resolve('../static/studio-ui.js'),'utf8');
  const a=ui.indexOf('addEventListener("popstate"'),b=ui.indexOf('let historyQueue=',a);
  assert.ok(a>=0&&b>a);
  let callback,closed=0;const waits=[];
  const f={surface:{inert:false},close(){closed++;}};
  const state={addEventListener(_name,fn){callback=fn;},history:{replaceState(s){waits.push(s);}},
    layers:[],waiters:[],syncSurfaces(){},Number};
  vm.runInNewContext(ui.slice(a,b),state);
  callback({state:{depth:3,unrelated:'yes'}});
  assert.deepEqual(JSON.parse(JSON.stringify(waits)),[{depth:0,unrelated:'yes'}]);
  assert.equal(closed,0);
  state.layers.push(f);
  callback({state:{depth:0}});
  assert.equal(state.layers.length,0);
  assert.equal(f.surface.inert,true);
  assert.equal(closed,1);
});
