"use strict";
/**
 * Bridges a native row or column of buttons to one decorative glass indicator.
 * Application code remains the sole owner of selection. Clicks stay native;
 * only a completed drag requests activation, at most once, via button.click().
 */
(function expose(root,define) {
  const api=define();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.AxiaRail=api;
})(globalThis,()=>{
  const hosts=new WeakSet();
  const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  const disabled=el=>el.disabled||el.hidden||el.getAttribute("aria-disabled")==="true";
  const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));

  function geometry(rail,controls,marker) {
    const rect=rail.getBoundingClientRect();
    if(!controls.length||!rect.width||!rect.height||!rail.clientWidth||!rail.clientHeight)return null;
    const sx=rect.width/rail.offsetWidth,sy=rect.height/rail.offsetHeight;
    const left=rect.left+(rail.clientLeft||0)*sx,top=rect.top+(rail.clientTop||0)*sy;
    // Available width is not the navigation axis: a wide toolbar may hold
    // a column, a horizontal grid may read RTL, or flex order may be reversed.
    const rects=controls.map(el=>el.getBoundingClientRect());
    const xs=rects.map(r=>(r.x+r.width/2)/sx),ys=rects.map(r=>(r.y+r.height/2)/sy);
    const span=a=>Math.max(...a)-Math.min(...a),xd=span(xs),yd=span(ys);
    const axis=rail.getAttribute("aria-orientation");
    const vertical=axis==="vertical"||axis!=="horizontal"&&(Math.abs(xd-yd)<1?rail.clientHeight>rail.clientWidth:yd>xd);
    const boxes=controls.map((button,i)=>{
      const mark=marker?.(button,vertical)||button;
      const r=mark===button?rects[i]:mark.getBoundingClientRect();
      const w=r.width/(2*sx),h=r.height/(2*sy);
      return [(r.left-left)/sx+w,(r.top-top)/sy+h,w,h,Math.min(w,h,vertical?15:18)];
    });
    if(boxes.some(b=>b[2]<=0||b[3]<=0))return null;
    return {boxes,left,top,sx,sy,vertical,width:rail.clientWidth,height:rail.clientHeight};
  }

  function nearest(index,point,boxes,controls) {
    let result=index,best=Infinity;
    boxes.forEach((b,i)=>{
      if(disabled(controls[i]))return;
      const d=distance(point,b);
      if(d<best){result=i;best=d;}
    });
    return result;
  }

  function mount(rail,{
    view=globalThis,motion=view.AxiaMotion,lens=view.AxiaLens,
    selector="button",selected=button=>button.classList.contains("active"),keyboardNavigation=false,
    marker,material=()=>({tint:[.82,.85,.79,.76],dark:false}),
    reduced=()=>false,plain=()=>false,renderAllowed=()=>true,renderMode="auto",budget=192000,
  }={}) {
    if(hosts.has(rail))throw new Error("A navigation rail is already mounted on this host");
    rail.matches(selector); // Validate before adding any DOM or listeners.
    const doc=rail.ownerDocument;
    const canvas=doc.createElement("canvas");
    canvas.className="axia-rail";
    canvas.setAttribute("aria-hidden","true");
    rail.prepend(canvas);
    const cleanups=[];
    function listen(node,type,fn,options) {
      node.addEventListener(type,fn,options);
      cleanups.push(()=>node.removeEventListener(type,fn,options));
    }
    let controls=[],current=-1,previous=-1,layout=null,palette=null;
    let renderer=null,warming=null,off=false,frame=0,visual=null,journey=null;
    let contact=null,block=null,pending=null;
    const now=()=>view.performance.now();
    const extraPointers=new Set();
    const available=()=>!off&&!rail.hidden&&!doc.hidden&&rail.isConnected;
    const usable=()=>available()&&!plain()&&renderAllowed();
    const active=()=>available()&&!rail.inert&&!rail.closest("[inert]");
    const native=()=>{delete rail.dataset.axiaRail;};
    function cancelFrame(){
      if(frame)view.cancelAnimationFrame(frame);
      frame=0;
    }
    function repaint() {
      if(!frame&&usable()&&renderer&&renderer.mode!=="css")frame=view.requestAnimationFrame(paint);
    }
    function show(index,immediate=false,settling=false){
      if(!layout||index<0||!layout.boxes[index])return;
      const to=layout.boxes[index];
      const jump=immediate||reduced()||!visual||!renderer;
      if(jump){
        journey=null;
        visual=motion.travel(to,to,1);
      }else{
        const from=visual.main;
        const length=distance(from,to);
        const ms=settling?202:clamp(284+length*.35,312,428);
        journey={from,to,start:now(),ms,settling};
      }
      repaint();
    }
    function paint(time) {
      frame=0;
      if(!usable()||!renderer||!layout||!visual)return;
      if(contact?.tracking||contact?.index===current&&!reduced()){
        const {point,index,tracking}=contact;
        const {boxes,vertical}=layout;
        const slot=boxes[index],axis=vertical?1:0;
        const target=slot.slice();
        if(tracking){
          const end=boxes.at(-1)[axis],start=boxes[0][axis];
          target[axis]=clamp(point[axis],Math.min(start,end),Math.max(start,end));
        }
        const p=motion.press(target,point[0]-target[0],point[1]-target[1],contact.pressure);
        visual={main:p.box,boxes:[p.box],focus:point,joins:[0,0],glow:p.flash,warp:.5};
      }else if(journey){
        const t=reduced()?1:clamp((time-journey.start)/journey.ms,0,1);
        const {from,to,settling}=journey;
        if(settling){
          // Track the captured shape rather than re-splitting on a release.
          const ease=1-Math.pow(1-t,3)*Math.cos(t*4.3);
          const b=from.map((n,i)=>n+(to[i]-n)*ease);
          visual=motion.travel(b,b,1);
        }else visual=motion.travel(from,to,t);
        if(t===1)journey=null;
      }
      try{
        if(renderer.paint(visual,palette)){
          if(rail.dataset.axiaRail!==renderer.mode)rail.dataset.axiaRail=renderer.mode;
        }else native();
      }catch{
        native();renderer.dispose();renderer=null;
        return;
      }
      if(journey)repaint();
    }
    function warm(){
      warming=null;
      if(!usable()||!layout||renderer)return;
      try{
        renderer=lens.create(canvas,{mode:renderMode,budget,onState(state){
          if(state==="restored")sync(true);
          else if(state==="upgraded"||state==="fallback")repaint();
          else native();
        }});
        renderer.resize(layout.width,layout.height,view.devicePixelRatio||1);
        repaint();
      }catch{
        native();
      }
    }
    function scheduleWarmup() {
      if(warming!==null||renderer||!usable()||!layout)return;
      // A cold program link must not sit between a pointer and a business action.
      warming=view.requestIdleCallback?view.requestIdleCallback(warm,{timeout:1050}):view.setTimeout(warm,96);
    }
    function clearPreview(){
      if(pending)view.clearTimeout(pending.timer);
      pending=null;
    }
    function sync(force=false) {
      if(off)return;
      const next=[...rail.querySelectorAll(selector)].filter(el=>
        !el.hidden&&!el.closest("[hidden]")&&el.getClientRects().length>0&&view.getComputedStyle(el).visibility!=="hidden");
      const changed=next.length!==controls.length||next.some((el,i)=>el!==controls[i]);
      controls=next;
      previous=current;current=controls.findIndex(selected);
      // The host owns aria-current/selected/checked even if the lens is absent.
      if(changed||!active())abort();
      if(!usable()||current<0){
        cancelFrame();clearPreview();native();layout=null;journey=null;visual=null;
        if((plain()||!renderAllowed())&&renderer){renderer.dispose();renderer=null}
        if(active()&&current>=0)layout=geometry(rail,controls,marker);
        return;
      }
      if(changed||force||!layout){
        const before=layout;
        layout=geometry(rail,controls,marker);
        if(!layout){native();return;}
        palette=material();
        if(contact&&(!before||layout.vertical!==before.vertical||layout.width!==before.width||layout.height!==before.height))abort();
        renderer?.resize(layout.width,layout.height,view.devicePixelRatio||1);
        scheduleWarmup();
        if(!contact)show(current,true);
        else repaint();
        return;
      }
      if(current!==previous) {
        if(contact)abort();
        const catching=pending?.index===current;
        clearPreview();
        if(!catching)show(current);
      }
    }

    function pointOf(e) {
      return [(e.clientX-layout.left)/layout.sx,(e.clientY-layout.top)/layout.sy];
    }
    function inside(point) {
      const margin=12;
      return point[0]>=-margin&&point[0]<=layout.width+margin&&point[1]>=-margin&&point[1]<=layout.height+margin;
    }
    function blockClick(id){
      block={id,until:now()+600};
    }
    function release(){
      if(!contact)return;
      const id=contact.id;
      contact=null;
      try{if(rail.hasPointerCapture?.(id))rail.releasePointerCapture(id);}catch{/* Pointer already cancelled. */}
    }
    function abort(){
      if(!contact)return;
      blockClick(contact.id);
      release();clearPreview();show(current,false,true);
    }
    function pointerDown(e) {
      if(contact){
        if(e.pointerId!==contact.id)abort();
        return;
      }
      if(extraPointers.size||!active()||e.isPrimary===false||e.button!==0||!layout)return;
      const el=e.target.closest(selector),index=controls.indexOf(el);
      if(index<0||disabled(el))return;
      block=null;
      const point=pointOf(e);
      contact={id:e.pointerId,start:point,point,index,tracking:false,pressure:pressure(e)};
      if(index===current&&!reduced()){journey=null;repaint();}
    }
    function pressure(e) {
      return e.pointerType==="pen"?clamp(e.pressure,.18,1):.81;
    }
    function pointerMove(e){
      if(!contact||contact.id!==e.pointerId)return;
      if(!active()||!layout||(e.pointerType==="mouse"&&e.buttons===0)){abort();return;}
      const p=pointOf(e),axis=layout.vertical?1:0;
      const delta=p[axis]-contact.start[axis],cross=p[1-axis]-contact.start[1-axis];
      const intent=motion.axisGesture(delta,cross,contact.tracking);
      if(intent==="yield"){abort();return;}
      if(intent==="track"&&!contact.tracking) {
        contact.tracking=true;clearPreview();journey=null;
        try{rail.setPointerCapture?.(e.pointerId);}catch{/* Document listeners still receive the gesture. */}
      }
      contact.point=p;contact.pressure=pressure(e);
      if(contact.tracking||contact.index===current&&!reduced())repaint();
    }
    function pointerUp(e){
      extraPointers.delete(e.pointerId);
      if(!contact||e.pointerId!==contact.id)return;
      if(!active()||!layout){abort();return;}
      const p=pointOf(e);
      if(!contact.tracking) {
        const axis=layout.vertical?1:0;
        const intent=motion.axisGesture(p[axis]-contact.start[axis],p[1-axis]-contact.start[1-axis]);
        if(intent==="yield"){abort();return;}
        contact.tracking=intent==="track";
      }
      if(!contact.tracking){
        const restore=contact.index===current;
        release();
        if(restore)show(current,false,true);
        return;
      }
      if(!inside(p)){abort();return;}
      const index=nearest(current,p,layout.boxes,controls),button=controls[index];
      blockClick(contact.id);
      release();
      show(index,false,true);
      if(index===current||!button||disabled(button))return;
      // A view transition can update the app's selected button asynchronously.
      pending={index,timer:view.setTimeout(()=>{
        pending=null;
        if(!contact)show(current,false,true);
      },480)};
      button.click();
    }
    function pointerCancel(e){
      extraPointers.delete(e.pointerId);
      if(contact?.id===e.pointerId)abort();
    }
    function click(e){
      if(!block||!(e.detail>0))return;
      // The compatibility click belongs to the completed contact, not a timer.
      // Under a long paint it can arrive late. Legacy MouseEvents without a
      // pointer id retain the short guard; a new real contact resets both.
      if(e.pointerId>0?e.pointerId!==block.id:now()>block.until)return;
      block=null;e.preventDefault();e.stopImmediatePropagation();
    }
    function keydown(e){
      if(e.key==="Escape"&&contact){abort();return;}
      if(!keyboardNavigation||e.defaultPrevented)return;
      const button=e.target?.closest?.(selector);
      const index=controls.indexOf(button);
      if(index<0||!active()||e.altKey||e.ctrlKey||e.metaKey)return;
      const keys=layout?.vertical?["ArrowUp","ArrowDown"]:["ArrowLeft","ArrowRight"];
      const enabled=controls.filter(el=>!disabled(el));
      if(!enabled.length||!enabled.includes(button))return;
      let item;
      if(e.key==="Home")item=enabled[0];
      if(e.key==="End")item=enabled.at(-1);
      if(keys.includes(e.key)&&layout){
        const axis=layout.vertical?1:0;
        const ordered=enabled.map(el=>({el,at:layout.boxes[controls.indexOf(el)]?.[axis]}))
          .filter(row=>Number.isFinite(row.at)).sort((a,b)=>a.at-b.at).map(row=>row.el);
        const pos=ordered.indexOf(button);
        if(pos>=0)item=ordered[(pos+(e.key===keys[0]?-1:1)+ordered.length)%ordered.length];
      }
      if(item){e.preventDefault();item.focus({preventScroll:true});}
    }

    listen(rail,"pointerdown",pointerDown);
    listen(doc,"pointerdown",e=>{
      block=null;
      if(contact&&e.pointerId!==contact.id){
        extraPointers.add(contact.id);extraPointers.add(e.pointerId);
        abort();
      }else if(extraPointers.size)extraPointers.add(e.pointerId);
    },true);
    listen(doc,"pointermove",pointerMove,{capture:true,passive:true});
    listen(doc,"pointerup",pointerUp,true);
    listen(doc,"pointercancel",pointerCancel,true);
    listen(rail,"lostpointercapture",e=>{if(e.target===rail)pointerCancel(e);});
    listen(rail,"click",click,true);
    listen(doc,"keydown",keydown,true);
    const cancelAll=()=>{extraPointers.clear();abort();};
    listen(view,"blur",cancelAll);
    listen(view,"pagehide",cancelAll);
    listen(doc,"visibilitychange",()=>{if(doc.hidden)cancelAll();sync(true);});
    listen(view,"resize",()=>sync(true),{passive:true});
    if(view.MutationObserver) {
      const observer=new view.MutationObserver(entries=>{
        if(entries.some(row=>row.target===rail||controls.includes(row.target)))sync();
      });
      observer.observe(rail,{subtree:true,attributes:true,attributeFilter:["class","hidden","inert","disabled","aria-disabled","aria-current","aria-selected","aria-pressed","aria-checked"],childList:true});
      cleanups.push(()=>observer.disconnect());
    }
    if(view.ResizeObserver) {
      const observer=new view.ResizeObserver(()=>sync(true));
      observer.observe(rail);
      cleanups.push(()=>observer.disconnect());
    }
    function dispose(){
      if(off)return;
      off=true;hosts.delete(rail);cancelFrame();release();clearPreview();
      if(warming!==null){
        if(view.cancelIdleCallback)view.cancelIdleCallback(warming);
        else view.clearTimeout(warming);
      }
      for(const clean of cleanups)clean();
      renderer?.dispose();native();canvas.remove();
    }
    hosts.add(rail);
    try{sync(true);}catch(error){dispose();throw error;}
    return Object.freeze({refresh:()=>sync(true),cancel:abort,dispose});
  }
  return Object.freeze({mount});
});
