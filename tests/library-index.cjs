/* Pure browser acceptance routine. Called by library-browser.cjs --index and
   usable in other browser engines against a private, disposable gallery. */
module.exports=async function exerciseFolderIndex({first,second,current,leaf,rootLeaf,paged,reduce=false}){
  const pause=ms=>new Promise(done=>setTimeout(done,ms));
  const assert=(value,message)=>{if(!value)throw Error(message);};
  const visible=el=>el?.getClientRects().length>0;
  const wait=async(fn,label)=>{const end=Date.now()+6500;while(Date.now()<end){const value=fn();if(value)return value;await pause(30);}throw Error('Not ready: '+label);};
  const q=(s,host=document)=>host.querySelector(s);
  const target=(act,id)=>`[data-dir="${act}"][data-id="${CSS.escape(id)}"]`;
  const touch=!matchMedia('(min-width:860px) and (min-aspect-ratio:4/3)').matches;
  async function press(s,host=document){const b=await wait(()=>{const a=q(s,host);return visible(a)&&a;},s);b.click();return b;}
  async function index(){
    if(touch)await press('#page [data-dir=tree]');
    const s=touch?'.dir-navigation':'.dir-index';
    return wait(()=>{const host=q(s);return visible(host)&&q('.dir-tree-home',host)&&host;},s);
  }
  const checks=[];
  await press('[data-act=tab][data-tab=works]');
  let nav=await index();
  await wait(()=>q(target('open',rootLeaf),nav),'root folders');
  assert(q('.dir-tree-home[aria-current=page]',nav),'root has no current location');
  assert(!q(target('expand',rootLeaf),nav),'leaf offers an empty disclosure');
  checks.push('root landmark and leaf semantics');

  // Transient failure on the very first branch read. No write or external request.
  const original=window.fetch;let intercepted=0;
  window.fetch=function(input,init){
    const u=new URL(typeof input==='string'?input:input.url,location.href);
    if(!intercepted&&u.pathname==='/api/library'&&u.searchParams.get('part')==='folders'&&u.searchParams.get('folder')===first){
      intercepted++;return Promise.resolve(new Response('{"detail":"fixture temporarily unavailable"}',{status:503,headers:{'Content-Type':'application/json'}}));
    }
    return original.call(this,input,init);
  };
  const toggle=q(target('expand',first),nav);assert(toggle,'parent has no disclosure');
  toggle.focus();
  try{
    toggle.click();
    await wait(()=>q(target('tree-load',first),nav)?.textContent.includes('重试'),'inline retry');
    assert(intercepted===1&&toggle.getAttribute('aria-expanded')==='true','failed branch closed');
    assert(document.activeElement===toggle,'disclosure lost focus while waiting');
    assert(q('#page h1').textContent==='资产','expansion unexpectedly navigated');
  }finally{window.fetch=original;}
  await press(target('tree-load',first),nav);
  await wait(()=>visible(q(target('open',second),nav)),'retried children');
  assert(q(target('expand',first),nav)===toggle,'disclosure node was replaced');
  assert(toggle.getBoundingClientRect().height>=44,'small touch target');
  if(reduce){
    assert(document.documentElement.classList.contains('rm'),'reduced-motion mode not active');
    assert(getComputedStyle(toggle.querySelector('svg')).transitionDuration.split(',').every(v=>parseFloat(v)*(v.trim().endsWith('ms')?1:1000)<=1.001),'reduced motion still animates');
  }
  toggle.click();
  await wait(()=>toggle.getAttribute('aria-expanded')==='false','collapse');
  assert(!visible(q(target('open',second),nav)),'collapsed children still visible');
  checks.push('failed read, inline retry, retained focus, collapse without navigation');
  // Keep the first 30 rows available while a slow second page fails, then retry
  // that exact page. Pinned path nodes must never advance the server offset.
  const offsets=[];let release;
  window.fetch=function(input,init){
    const u=new URL(typeof input==='string'?input:input.url,location.href);
    if(u.pathname==='/api/library'&&u.searchParams.get('part')==='folders'&&u.searchParams.get('folder')===paged){
      const offset=Number(u.searchParams.get('folder_offset'));offsets.push(offset);
      if(offset===30&&offsets.length===2)return new Promise(done=>{
        release=()=>done(new Response('{"detail":"second page unavailable"}',{status:503,headers:{'Content-Type':'application/json'}}));
      });
    }
    return original.call(this,input,init);
  };
  try{
    const group=(await press(target('expand',paged),nav)).closest('.dir-branch');
    const rows=()=>[...group.querySelectorAll('.dir-tree-name')].slice(1);
    await press(target('tree-more',paged),nav);
    await wait(()=>release&&group.querySelector('[role=status]'),'pending continuation');
    assert(rows().length===30,'existing rows disappeared during the second read');
    release();release=null;
    const retry=await wait(()=>q(target('tree-load',paged),nav),'local retry');
    assert(!q('#toast .toast'),'branch failure produced a global toast');
    retry.focus();retry.click();
    await wait(()=>rows().length===42,'retried continuation');
    await wait(()=>document.activeElement===rows()[30],'focus on first new row');
    assert(offsets.join(',')==='0,30,30','expected offsets 0,30,30; received '+offsets);
    assert(new Set(rows().map(b=>b.dataset.id)).size===42&&!q(target('tree-more',paged),nav),'duplicate or missing final page');
    await press(target('expand',paged),nav);
  }finally{release?.();window.fetch=original;}
  checks.push('slow continuation fails once; offsets 0,30,30; 42 unique children');
  if(touch){
    await press('.sheet-head [aria-label="关闭"]');
    await wait(()=>!nav.isConnected,'close index');
    assert(document.activeElement===q('#page [data-dir=tree]'),'index did not return focus to its opener');
  }
  for(const id of [first,second,current])await press('.dir-card'+target('open',id));
  await wait(()=>q('#dir-path [aria-current=page]')?.textContent===q('#page h1').textContent&&visible(q('.dir-card'+target('open',leaf))),'leaf card and full current path');
  const title=q('#page h1').textContent;
  const section=kind=>q('[data-section="'+kind+'"]');
  assert(visible(section('folders'))&&section('folders').textContent.includes('子文件夹'),'folder section missing');
  await wait(()=>visible(section('assets')),'independently loaded artwork');
  assert(visible(section('assets'))&&section('assets').textContent.includes('本层作品'),'artwork section missing');
  const folders=[...document.querySelectorAll('#colls .dir-card')];
  assert(folders.some(card=>q('img',card))&&folders.every(card=>card.querySelectorAll('img').length<=1&&(!q('img',card)||getComputedStyle(q('img',card)).borderRadius==='8px')),'folder needs one masked cover when artwork exists');
  checks.push('single 8px cover, child/artwork sections, current breadcrumb');
  if(touch){
    await press('#dir-path [data-dir=path]');
    await wait(()=>q('.dir-navigation '+target('ancestor',first)),'all ancestors available');
    await press('.sheet-head [aria-label="关闭"]');await wait(()=>!q('.dir-navigation'),'return from full path');
    assert(document.activeElement===q('#dir-path [data-dir=path]'),'full path lost its opener');
  }
  nav=await index();
  let active=await wait(()=>q('.dir-tree-name[aria-current=page]',nav),'selected path');
  assert(active.dataset.id===current&&visible(active),'selected branch not visible');
  if(touch)assert(document.activeElement===active,'opened index did not focus the current folder');
  for(const id of [first,second])assert(q(target('expand',id),nav)?.getAttribute('aria-expanded')==='true','ancestor not automatically revealed: '+id);
  const toggleCurrent=await press(target('expand',current),nav);
  await wait(()=>visible(q(target('open',leaf),nav)),'selected branch children');
  assert(!q(target('expand',leaf),nav),'leaf wrongly expandable');
  assert(q('#page h1').textContent===title,'disclosure changed page');
  checks.push('active-chain reveal, leaf vs branch, narrow/full path');
  await press(target('open',leaf),nav);
  await wait(()=>q('#page h1').textContent!==title&&visible(q('#page [data-dir=up]')),'tree jump');
  const returnFocus=touch?q('#page [data-dir=tree]'):q('.dir-index [aria-current=page]');
  assert(document.activeElement===returnFocus,'navigation left focus behind in the previous page');
  await press('#page [data-dir=up]');
  await wait(()=>q('#page h1').textContent===title,'back to parent');
  assert(document.documentElement.scrollWidth<=innerWidth+1,'page overflows');
  checks.push('tree jump and parent return');
  return {ok:true,viewport:innerWidth,reducedMotion:reduce,checks};
};
