"use strict";
(() => {
  const root=document.documentElement,media=matchMedia('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
  const roles=[
    ['work','#page #prompt-card,#page #cu-card,#page .pipe-left-col,#screens .task-overview'],
    ['item','#page .batch,#page .tpl,#page .dir-card'],
    ['support','#page #scroll>.card,#page .landscape-parameters,#page .dir-side,#page .pipe-inspector,#page .queue-overview,#page .ov-mobile-disclosure,#screens .task-inputs,#screens .task-records,#screens .set-scroll .group>.g-card']
  ];
  const selector=roles.map(([,s])=>s).join(',');
  const actionable='button,a[href],input,select,textarea,summary,label,[role=button],[role=slider],[contenteditable=true],[data-act],[data-pipe],[data-dir],[data-pk],[data-task-jump]';
  const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
  let app,rim,active,press,blockClick;
  const returns=new WeakMap();
  const enabled=()=>root.dataset.material==='glass'&&!root.classList.contains('rm')&&!media.matches;
  function mark(n){
    if(n.nodeType!==1)return;
    const set=el=>{
      if(!el.hasAttribute('data-card-plane')&&!el.parentElement?.closest('[data-card-plane]'))el.dataset.cardPlane=roles.find(([,s])=>el.matches(s))[0];
      if(el.hasAttribute('data-card-plane'))rim?.observe(el);
    };
    if(n.matches(selector))set(n);n.querySelectorAll(selector).forEach(set);
  }
  function installMark(){
    const obs=new MutationObserver(rs=>{for(const r of rs)for(const n of r.addedNodes)mark(n);rim?.sync();});
    for(const id of ['page','screens']){const n=document.getElementById(id);if(n){mark(n);obs.observe(n,{childList:true,subtree:true});}}
  }
  const cardAt=e=>e.target.closest?.('[data-card-plane]');
  const hit=(e,card)=>{const n=e.target.closest(actionable);return !!n&&card.contains(n);};
  function neutral(card,phase='return'){
    if(!card)return;
    for(const name of ['x','ax','ay','sx','sy'])card.style.removeProperty('--card-'+name);
    clearTimeout(returns.get(card));card.dataset.cardFeel=phase;returns.set(card,setTimeout(()=>{if(card.dataset.cardFeel===phase)delete card.dataset.cardFeel;returns.delete(card);},350));
  }
  function stop(){
    press=null;
    if(active){neutral(active);active=null;rim?.pose(null,335);}
  }
  function coordinates(card,e){
    const r=card.getBoundingClientRect();
    return [clamp((e.clientX-r.left)/Math.max(r.width,1),0,1),clamp((e.clientY-r.top)/Math.max(r.height,1),0,1)];
  }
  function pose(e,card,type,delta=0){
    if(!enabled()){if(active)stop();return;}
    if(active!==card){neutral(active);active=card;}
    const [u,v]=coordinates(card,e),isStretch=type==='stretch';
    const size={hover:1.002,action:.986,blank:.994,stretch:1}[type],amount={hover:.63,action:1.0,blank:1.3,stretch:1.85}[type];
    const dx=isStretch?Math.sign(delta)*Math.min(9,Math.abs(delta)*.084):0,stretch=Math.abs(dx)/600;
    card.style.setProperty('--card-x',dx.toFixed(2)+'px');
    card.style.setProperty('--card-ay',((u-.5)*2*amount+dx*.12).toFixed(2)+'deg');
    card.style.setProperty('--card-ax',((.5-v)*1.6*amount).toFixed(2)+'deg');
    card.style.setProperty('--card-sx',(size+stretch).toFixed(4));card.style.setProperty('--card-sy',(size-stretch*.30).toFixed(4));
    card.dataset.cardFeel=type;
    rim?.pose({card,type,u,v},isStretch?65:130);
  }
  function start(){
    app=document.getElementById('app');if(!app||!root.dataset.material)return;
    rim=globalThis.StudioCardRim?.create(app);installMark();
    // Blurring the composer normally restores one full tab-bar of bottom space.
    // Hold that geometry from the press until the native click hits its original dock button.
    let dockPointer=null,dockTimer;
    const releaseDock=()=>{clearTimeout(dockTimer);delete app.dataset.cardDockPress;dockPointer=null;};
    document.addEventListener('pointerdown',e=>{
      releaseDock();
      if(root.dataset.material!=='glass'||e.button!==0||e.isPrimary===false||!app.classList.contains('typing')||!e.target.closest?.('#page>.gen-bar button'))return;
      dockPointer=e.pointerId;app.dataset.cardDockPress='';
    },{capture:true,passive:true});
    document.addEventListener('pointerup',e=>{if(dockPointer===e.pointerId)dockTimer=setTimeout(releaseDock,430);},{capture:true,passive:true});
    document.addEventListener('click',()=>{if(dockPointer!==null)requestAnimationFrame(releaseDock);},true);
    document.addEventListener('pointercancel',releaseDock,{capture:true,passive:true});addEventListener('blur',releaseDock);
    document.addEventListener('pointerdown',e=>{
      if(!enabled())return;
      if(!e.isPrimary){if(press){stop();blockClick=null;}return;}
      if(e.button!==0)return;const card=cardAt(e);if(!card)return;
      press={card,id:e.pointerId,x:e.clientX,y:e.clientY,action:hit(e,card),stretch:false};blockClick=null;
      pose(e,card,press.action?'action':'blank');
    },{capture:true,passive:true});
    document.addEventListener('pointermove',e=>{
      if(!enabled()||!e.isPrimary)return;
      if(press){
        if(e.pointerId!==press.id)return;const dx=e.clientX-press.x,dy=e.clientY-press.y;
        // Browsers own vertical panning and pinch zoom. No preventDefault or pointer capture.
        if(!press.stretch&&Math.abs(dy)>=9&&Math.abs(dy)>=Math.abs(dx)*.78){stop();return;}
        if(press.action)return;
        if(!press.stretch&&Math.abs(dx)>=16&&Math.abs(dx)>Math.abs(dy)*1.35)press.stretch=true;
        if(press.stretch)pose(e,press.card,'stretch',dx);return;
      }
      const card=cardAt(e);
      if(e.pointerType==='mouse'&&!e.buttons&&card)pose(e,card,'hover');else if(active)stop();
    },{capture:true,passive:true});
    document.addEventListener('pointerout',e=>{if(!press&&active&&!active.contains(e.relatedTarget))stop();},{passive:true});
    document.addEventListener('pointerup',e=>{
      if(!press||press.id!==e.pointerId)return;
      if(press.stretch){blockClick={card:press.card,time:performance.now()};}
      stop();
    },{capture:true,passive:true});
    // Only quench the synthetic click from a completed blank drag. Real card buttons and keyboard clicks are untouched.
    document.addEventListener('click',e=>{if(blockClick&&e.detail>0&&performance.now()-blockClick.time<650&&blockClick.card.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();}blockClick=null;},true);
    document.addEventListener('pointercancel',stop,{capture:true,passive:true});
    document.addEventListener('scroll',()=>{if(active)stop();}, {capture:true,passive:true});
    addEventListener('blur',stop);addEventListener('resize',stop,{passive:true});media.addEventListener?.('change',stop);
    new MutationObserver(stop).observe(root,{attributes:true,attributeFilter:['data-material','data-theme','data-material-layer','data-card-wall','class']});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
})();
