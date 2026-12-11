"use strict";
(() => {
  const root=document.documentElement,rm=matchMedia('(prefers-reduced-motion: reduce)');
  const enabled=()=>root.dataset.material==='glass'&&!root.classList.contains('rm')&&!rm.matches;
  const native=globalThis.CSS?.supports('selector(::details-content)')&&CSS.supports('interpolate-size:allow-keywords')&&CSS.supports('transition-behavior:allow-discrete');
  const rules=[
    ['[data-act="bt"]','.batch','data-id'],
    ['[data-dir="expand"]','.dir-branch','data-id'],
    ['[data-pk="tree-toggle"]','.pk-tree-branch','data-id'],
    ['[data-pipe="toggle-spec-group"]','.pipe-ver-group','data-key'],
    ['[data-pipe="toggle-spec-arts"]','.pipe-ver-group','data-key']
  ];
  const running=new Map(),pending=new Map(),owners=new WeakMap();let nextOwner=0;
  function clearAll(){
    for(const e of running.values())e.anim.cancel();for(const cancel of pending.values())cancel();
    running.clear();pending.clear();
  }
  let leaving=null;
  function enterPopover(el){
    if(leaving){leaving.remove();leaving=null;}
    if(enabled()&&el.animate)el.animate([{opacity:0,transform:'translateY(3px) scale(.985)'},{opacity:1,transform:'none'}],{duration:145,easing:'ease-out'});
  }
  function exitPopover(el,trigger){
    if(!enabled()||!el.animate){el.remove();return;}
    if(leaving)leaving.remove();leaving=el;
    if(el.contains(document.activeElement)&&trigger?.isConnected)trigger.focus({preventScroll:true});
    // The previous dialog stops accepting input now; the short exit never blocks a new one.
    el.removeAttribute('id');el.inert=true;el.setAttribute('aria-hidden','true');el.style.pointerEvents='none';
    const anim=el.animate([{opacity:1,transform:'none'},{opacity:0,transform:'translateY(2px) scale(.99)'}],{duration:125,easing:'ease-in'});
    const drop=()=>{el.remove();if(leaving===el)leaving=null;};anim.finished.then(drop,drop);
  }
  globalThis.StudioCardDisclosures={enterPopover,exitPopover};
  function bind(){
    if(!root.dataset.material)return;
    root.dataset.cardFolds='ready';
    document.addEventListener('click',event=>{
      if(!enabled()||event.defaultPrevented)return;
      const t=event.target,summary=t.closest?.('summary');
      if(summary&&(!summary.parentElement.matches('details')||t.closest('button,input,a,select,textarea')))return;
      let b,host,key,find;
      if(summary){
        if(native)return;const el=summary.parentElement;b=summary;host=el;key=el;find=()=>[el,summary];
      }else{
        const r=rules.find(([s])=>t.closest?.(s));if(!r)return;
        b=t.closest(r[0]);host=b.closest(r[1]);if(!host)return;
        const owner=b.closest('.sheet-layer,.screen,#page')||document,value=b.getAttribute(r[2]);
        // Scope to a single page/overlay: repeated folder IDs may exist in more than one pane.
        if(!owners.has(owner))owners.set(owner,++nextOwner);
        key=owners.get(owner)+':'+r[0]+':'+value;
        find=()=>{const button=b.isConnected?b:Array.from(owner.querySelectorAll(r[0])).find(n=>n.getAttribute(r[2])===value);return [button?.closest(r[1]),button];};
      }
      const before=host.getBoundingClientRect().height,focus=document.activeElement===b;
      if(!before)return;
      // Measure the currently displayed (possibly half-expanded) height before interrupting.
      pending.get(key)?.();running.get(key)?.anim.cancel();
      const observe=b.closest('.sheet-layer,.screen,#page')||host;
      let observer,raf,timeout;
      function end(){observer?.disconnect();cancelAnimationFrame(raf);clearTimeout(timeout);if(pending.get(key)===end)pending.delete(key);}
      function check(){
        if(!enabled()||!observe.isConnected){end();return;}
        const [el,button]=find();if(!el)return;
        const after=el.getBoundingClientRect().height;
        if(Math.abs(before-after)<1)return;
        end();if(focus&&!b.isConnected&&document.activeElement===document.body)button?.focus({preventScroll:true});
        if(!el.animate)return;
        el.dataset.cardFolding='';const anim=el.animate(
          [{height:before+'px'},{height:after+'px'}],{duration:210,easing:'cubic-bezier(.22,.78,.24,1)'});
        const entry={anim,el};running.set(key,entry);
        const clean=()=>{if(running.get(key)===entry){delete el.dataset.cardFolding;running.delete(key);}else if(running.get(key)?.el!==el)delete el.dataset.cardFolding;};
        anim.finished.then(clean,clean);
      }
      observer=new MutationObserver(check);
      observer.observe(observe,{subtree:true,childList:true,attributes:true,attributeFilter:['class','hidden','open','aria-expanded']});
      pending.set(key,end);
      // Some folder expansions fetch children first; wait for the real update, not an optimistic timer.
      timeout=setTimeout(end,5000);raf=requestAnimationFrame(check);
    },true);
    rm.addEventListener?.('change',clearAll);
    new MutationObserver(()=>{if(!enabled())clearAll();}).observe(root,{attributes:true,attributeFilter:['data-material','class']});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bind,{once:true});else bind();
})();
