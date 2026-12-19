"use strict";
/**
 * Native sheet motion with gesture takeover. The controller requests dismissal;
 * history, focus trapping and destruction belong to the application.
 */
(function expose(root,define) {
  const api=define();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.AxiaSheet=api;
})(globalThis,()=>{
  const hosts=new WeakSet();
  const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
  const none="translate3d(0,0,0) scale(1,1)";
  const px=x=>Math.round(x*100)/100+"px";

  function opening(motion,wide) {
    // Percentage travel follows lazy content and a changing visual viewport.
    const source=motion.panelFrames({height:100});
    if(!wide)return source.map(row=>({...row,transform:row.transform.replace("px","%")}));
    return source.map(({offset},i)=>{
      const pose=motion.panelAt(i+9), progress=(pose.top-87)/197;
      const x=clamp(progress,-.04,1)*26;
      const scale=1-.021*progress;
      return {offset,opacity:1-clamp(progress,0,1),transform:`translate3d(${px(x)},0,0) scale(${scale.toFixed(4)})`};
    });
  }
  function mount(sheet,{
    view=globalThis,motion=view.AxiaMotion,shade,
    wide=()=>false,reduced=()=>false,scale=()=>1,
    grip=".grab,.sheet-head",dismiss,
  }={}) {
    if(hosts.has(sheet))throw new Error("A sheet is already mounted on this host");
    sheet.matches(grip); // Validate without installing a listener or starting an animation.
    const doc=sheet.ownerDocument;
    let drag=null,animation=null,entry=null,ownedPose=null,closing=false,disposed=false;
    const temporary=[];
    // Leave host-owned positioning in place when this optional motion layer
    // enters, takes a drag or settles. Never replace unrelated host animations.
    let base=view.getComputedStyle(sheet).transform;
    const local=value=>!base||base==="none"?value:base+" "+value;
    function relativeOffset(value){
      if(base&&base!=="none"){
        try{return new view.DOMMatrixReadOnly(base).inverse().multiply(new view.DOMMatrixReadOnly(value)).m42;}catch{/* CSS matrix fallback. */}
        return verticalOffset(value)-verticalOffset(base);
      }
      return verticalOffset(value);
    }
    function watch(target,name,listener,opts){
      target.addEventListener(name,listener,opts);
      temporary.push(()=>target.removeEventListener(name,listener,opts));
    }
    function animate(frames,ms,easing="linear",hold=false){
      animation?.cancel();
      animation=sheet.animate(frames,{duration:reduced()?1:ms,easing,fill:hold?"forwards":"none"});
    }
    // An assistive or keyboard activation can precede the first painted frame.
    // If its anchor needs a screen position, settle our opening only; a drag,
    // recovery or dismissal owns its own animation and is never interrupted.
    function settleEntry(){
      if(disposed||closing||drag||!entry||entry!==animation)return false;
      const a=entry;entry=null;
      if(a.playState==="finished"||a.playState==="idle")return false;
      try{a.finish();}catch{a.cancel();}
      return true;
    }
    function currentTransform(){
      const transform=view.getComputedStyle(sheet).transform;
      return transform&&transform!=="none"?transform:none;
    }
    function verticalOffset(value){
      try{
        if(view.DOMMatrixReadOnly)return new view.DOMMatrixReadOnly(value).m42;
      }catch{/* Headless and old browser engines can omit the matrix constructor. */}
      const matrix=value.match(/^matrix(3d)?\(([^)]+)\)$/);
      if(matrix)return Number(matrix[2].split(",")[matrix[1]?13:5])||0;
      const match=value.match(/translate3d\([^,]+,\s*([-.\d]+)px/);
      return match?Number(match[1]):0;
    }
    function snapshot(){
      const transform=currentTransform();
      const opacity=view.getComputedStyle(sheet).opacity;
      return {transform,opacity:opacity===""||opacity==null?1:Number(opacity)};
    }
    function restorePose(){
      if(!ownedPose)return;
      sheet.style.transform=ownedPose.transform;
      if(shade)shade.style.opacity=ownedPose.shade;
      ownedPose=null;
    }
    function cleanDrag(){
      for(const clean of temporary.splice(0))clean();
      if(!drag)return;
      const id=drag.id;drag=null;
      delete sheet.dataset.axiaGrab;
      try{if(sheet.hasPointerCapture?.(id))sheet.releasePointerCapture(id);}catch{/* Capture already lost. */}
    }
    function start(event) {
      if(disposed||closing||drag||event.isPrimary===false||event.button!==0||
        !event.target.closest(grip)||event.target.closest("button,a,input,textarea,select,[contenteditable]"))return;
      const t=snapshot(),height=Math.max(1,sheet.offsetHeight);
      if(!animation||animation.playState==="finished"||animation.playState==="idle")base=view.getComputedStyle(sheet).transform;
      const carry=clamp(relativeOffset(t.transform),0,height);
      const ratio=Number(scale())||1;
      ownedPose={transform:sheet.style.transform,shade:shade?.style.opacity};
      drag={id:event.pointerId,y:event.clientY,start:view.performance.now(),height,ratio,carry,dy:0,offset:carry};
      animation?.cancel();animation=null;
      sheet.dataset.axiaGrab="1";
      sheet.style.transform=local(`translate3d(0,${px(carry)},0)`);
      updateShade(carry);
      try{sheet.setPointerCapture?.(event.pointerId);}catch{/* Document capture is still active. */}
      watch(doc,"pointermove",move,{capture:true,passive:true});
      watch(doc,"pointerup",end,true);
      watch(doc,"pointercancel",e=>{if(e.pointerId===drag?.id)cancel();},true);
      watch(doc,"pointerdown",e=>{if(e.pointerId!==drag?.id)cancel();},true);
      watch(sheet,"lostpointercapture",e=>{if(e.target===sheet&&e.pointerId===drag?.id)cancel();});
      watch(doc,"visibilitychange",()=>{if(doc.hidden)cancel();});
      watch(view,"blur",cancel);watch(view,"resize",cancel);watch(view,"pagehide",cancel);
    }
    function updateShade(offset){
      if(!shade||!drag)return;
      shade.style.opacity=String(clamp(1-Math.max(0,offset)/(drag.height*1.4),.1,1));
    }
    function move(e){
      if(!drag||e.pointerId!==drag.id||!Number.isFinite(e.clientY))return;
      const d=drag;
      d.dy=(e.clientY-d.y)/d.ratio;
      const y=d.carry+d.dy;
      // Stretch upwards around the bottom edge. Rubber banding must never
      // reveal a false seam between a full-width drawer and the screen edge.
      const offset=clamp(y,0,d.height+16);
      const stretch=reduced()||y>=0?0:Math.tanh(-y/d.height)*.075;
      const pinch=reduced()?0:.008*Math.sin(Math.PI*clamp(offset/d.height,0,1));
      d.offset=offset;
      sheet.style.transform=local(`translate3d(0,${px(offset)},0) scale(${(1-pinch).toFixed(4)},${(1+stretch).toFixed(4)})`);
      updateShade(offset);
    }
    function finish(cancelled){
      if(!drag)return;
      const {dy,offset,start}=drag;
      const from=currentTransform();
      const elapsed=view.performance.now()-start;
      cleanDrag();
      if(motion.releaseSheet({dy,elapsed,cancelled})&&typeof dismiss==="function"){
        try{dismiss(offset);}catch(error){restorePose();throw error;}
        if(disposed||closing)return; // A vetoed or deferred dismissal springs back.
      }
      restorePose();
      const target=currentTransform();
      const settle=Math.min(1,(offset+15)/155);
      animate([{transform:from},{offset:.7,transform:local(`translate3d(0,0,0) scale(1,${(1+.013*settle).toFixed(4)})`)},
        {transform:target}],256,"cubic-bezier(.2,.78,.25,1)");
    }
    function end(e){
      if(!drag||e.pointerId!==drag.id)return;
      move(e);finish(false);
    }
    function cancel(){finish(true);}
    function suspend(){
      if(disposed)return;
      // Hiding a tab or opting out of motion must end a half-complete drag
      // without committing a dismissal or playing a new recovery animation.
      cleanDrag();restorePose();entry=null;
      if(closing){try{animation?.finish();}catch{animation?.cancel();}return;}
      animation?.cancel();animation=null;
    }
    function dispose(){
      if(disposed)return;
      disposed=true;hosts.delete(sheet);cleanDrag();restorePose();
      animation?.cancel();animation=null;entry=null;sheet.removeEventListener("pointerdown",start);
    }
    function close(){
      if(disposed||closing)return;
      const first=snapshot();
      const height=sheet.offsetHeight;
      const offset=relativeOffset(first.transform);
      // Closing may interrupt entering, recovery or an uncommitted live drag.
      // Do not construct frame zero from a stale model position.
      closing=true;entry=null;
      cleanDrag();restorePose();sheet.removeEventListener("pointerdown",start);
      const frames=wide()
        ?[first,{opacity:0,transform:`translate3d(24px,${px(offset)},0) scale(.98)`}]
        :motion.panelFrames({height,offset,closing:true});
      for(const frame of frames)if(frame.transform)frame.transform=local(frame.transform);
      frames[0]={...frames[0],...first};
      animate(frames,220,wide()?"cubic-bezier(.4,0,1,1)":"linear",true);
    }

    animate(opening(motion,wide()).map(row=>({...row,transform:local(row.transform)})),wide()?280:360);entry=animation;
    sheet.addEventListener("pointerdown",start);hosts.add(sheet);
    return Object.freeze({cancel,suspend,dispose,close,settleEntry});
  }
  return Object.freeze({mount});
});
