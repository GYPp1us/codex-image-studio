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
  let app,overlay,context,active,press,queued=0,latest,blockClick;
  const returns=new WeakMap();
  const enabled=()=>root.dataset.material==='glass'&&!root.classList.contains('rm')&&!media.matches;
  function mark(n){
    if(n.nodeType!==1)return;
    const set=el=>{if(!el.hasAttribute('data-card-plane')&&!el.parentElement?.closest('[data-card-plane]'))el.dataset.cardPlane=roles.find(([,s])=>el.matches(s))[0];};
    if(n.matches(selector))set(n);n.querySelectorAll(selector).forEach(set);
  }
  function installMark(){
    const obs=new MutationObserver(rs=>{for(const r of rs)for(const n of r.addedNodes)mark(n);});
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
    if(queued)cancelAnimationFrame(queued);queued=0;latest=null;press=null;
    neutral(active);active=null;overlay?.removeAttribute('data-drawn');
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
    latest={card,type,u,v};if(!queued)queued=requestAnimationFrame(draw);
  }
  // The backing bitmap is sampled in viewport coordinates, bent toward the
  // surface normal at the rounded rim. No canvas per row; no readback of UI or API images.
  function draw(){
    queued=0;const f=latest;if(!f||!enabled()||!f.card.isConnected)return stop();
    const im=globalThis.StudioCardWallpaper?.source(),r=f.card.getBoundingClientRect(),frame=(f.card.closest('#screens>.screen')||app).getBoundingClientRect(),ar=app.getBoundingClientRect();
    if(!im||r.width<8||r.height<8||!ar.width||!ar.height){overlay?.removeAttribute('data-drawn');return;}
    if(!overlay){overlay=document.createElement('canvas');overlay.className='card-optics';overlay.setAttribute('aria-hidden','true');app.append(overlay);try{context=overlay.getContext('2d');}catch{}}
    if(!context)return;
    const k=Math.min(1,396/r.width,226/r.height),w=Math.max(2,Math.round(r.width*k)),h=Math.max(2,Math.round(r.height*k));
    if(overlay.width!==w)overlay.width=w;if(overlay.height!==h)overlay.height=h;
    const appScale=ar.width/app.offsetWidth||1;
    overlay.style.width=r.width/appScale+'px';overlay.style.height=r.height/appScale+'px';
    overlay.style.left=(r.left-ar.left)/appScale+'px';overlay.style.top=(r.top-ar.top)/appScale+'px';
    const radius=Math.min(r.width/2,r.height/2,parseFloat(getComputedStyle(f.card).borderTopLeftRadius)||18);
    const s=Math.max(frame.width/im.width,frame.height/im.height),ox=(frame.width-s*im.width)/2,oy=(frame.height-s*im.height)/2;
    const force={hover:4,action:8,blank:12,stretch:22}[f.type],width=Math.min(17,radius*.72);
    const pic=context.createImageData(w,h),out=pic.data,d=im.data,cx=r.width/2,cy=r.height/2;
    const dark=root.dataset.theme==='dark',base=dark?[23,34,32]:[242,247,241],tone=dark?.48:.30;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const px=(x+.5)*r.width/w,py=(y+.5)*r.height/h;
      // Skip the interior before evaluating the rounded-rect distance or sampling pixels.
      if(px>radius+width&&px<r.width-radius-width&&py>width&&py<r.height-width)continue;
      const dx=Math.abs(px-cx)-(cx-radius),dy=Math.abs(py-cy)-(cy-radius),ax=Math.max(0,dx),ay=Math.max(0,dy);
      const n=Math.hypot(ax,ay),sd=n+Math.min(Math.max(dx,dy),0)-radius;
      if(sd>0||sd < -width)continue;
      const edge=1+sd/width,near=1-Math.min(1,Math.hypot(px/r.width-f.u,py/r.height-f.v));
      const lift=Math.sin(edge*Math.PI*.78)*force*(.4+.6*near);
      const nx=n?ax/n:dx>dy?1:0,ny=n?ay/n:dy>=dx?1:0;
      const ix=clamp(Math.round((r.left-frame.left+px-ox-Math.sign(px-cx)*nx*lift)/s),0,im.width-1),
            iy=clamp(Math.round((r.top-frame.top+py-oy-Math.sign(py-cy)*ny*lift)/s),0,im.height-1);
      const a=(iy*im.width+ix)*4,b=(y*w+x)*4;
      for(let c=0;c<3;c++)out[b+c]=d[a+c]*(1-tone)+base[c]*tone;
      out[b+3]=Math.round(235*edge*(.5+.5*near));
    }
    context.putImageData(pic,0,0);overlay.dataset.drawn=f.type;
  }
  function start(){
    app=document.getElementById('app');if(!app||!root.dataset.material)return;installMark();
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
