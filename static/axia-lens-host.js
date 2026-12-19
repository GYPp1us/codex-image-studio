"use strict";
/**
 * A small vector/2D lens is always ready for the first interaction. The exact GLSL
 * lens compiles on a dedicated worker and takes over after its first successful
 * draw. No readback or bitmap copies; stale poses are coalesced. No user text
 * or pictures go to the worker, only dimensions, colour and lens geometry.
 */
(function expose(root,define){
  const api=define();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.AxiaLensHost=api;
})(globalThis,()=>{
  const PROTOCOL=1;
  function create(canvas,{view=globalThis,lens=view.AxiaLens,vectorAPI=view.AxiaVector,url,mode="auto",budget=192000,
    onState=()=>{},timeoutMs=5500,frameTimeoutMs=650}={}){
    if(mode==="svg")return vectorAPI?.create(canvas,lens)||lens.create(canvas,{mode:"2d",budget,onState});
    if(mode!=="auto")return lens.create(canvas,{mode,budget,onState});
    const vector=vectorAPI?.create(canvas,lens);
    const flat=vector||lens.create(canvas,{mode:"2d",budget,onState});
    const foreground=visible=>{if(vector){canvas.hidden=true;vector.visible(visible)}else canvas.hidden=!visible};
    let worker=null,upgrade=null,timeout=0,ready=false,swapped=false,alive=true,busy=0;
    let counter=0,desired=0,geometry=null,last=null,sentSize="",frameTimeout=0;
    const clearFrameTimeout=()=>{if(frameTimeout)view.clearTimeout(frameTimeout);frameTimeout=0};
    const eligible=()=>url&&typeof view.Worker==="function"&&canvas.ownerDocument
      &&typeof canvas.transferControlToOffscreen==="function";
    const retire=()=>{
      if(timeout)view.clearTimeout(timeout);
      timeout=0;clearFrameTimeout();
      if(worker){worker.onmessage=worker.onerror=worker.onmessageerror=null;worker.terminate();}
      worker=null;ready=false;busy=0;swapped=false;sentSize="";
      upgrade?.remove();upgrade=null;foreground(true);
    };
    function firstFlat(){
      if(geometry)flat.resize(...geometry);
      if(last)flat.paint(...last);
    }
    function failed(){
      if(!alive||!worker)return;
      retire();firstFlat();onState("fallback");
    }
    function push(){
      if(!alive||!ready||busy||!last||!geometry)return;
      const id=desired,sizeKey=geometry.join("/");
      const size=sentSize===sizeKey?null:geometry;
      sentSize=sizeKey;busy=id;
      // A worker can stall without firing contextlost/error. Only a real
      // in-flight pose owns a watchdog: there is no idle polling. A stale
      // callback is harmless if a later acknowledgement already advanced us.
      if(swapped)frameTimeout=view.setTimeout(()=>{
        if(alive&&swapped&&busy===id)failed();
      },Math.max(100,frameTimeoutMs));
      try{worker.postMessage({type:"draw",id,size,pose:last[0],material:last[1]})}
      catch{failed()}
    }
    function start(){
      if(!eligible())return;
      try{
        upgrade=canvas.ownerDocument.createElement("canvas");
        upgrade.className=canvas.className;upgrade.setAttribute("aria-hidden","true");
        if(typeof upgrade.transferControlToOffscreen!=="function"){upgrade=null;return}
        // Cross-origin worker URLs are never used, including in reusable hosts.
        const resolved=new URL(url,canvas.ownerDocument.baseURI);
        if(resolved.origin!==new URL(canvas.ownerDocument.baseURI).origin){upgrade=null;return}
        worker=new view.Worker(resolved.href,{name:"studio-glass-lens"});
        const offscreen=upgrade.transferControlToOffscreen();
        worker.onmessage=e=>{
          if(!alive||!worker)return;
          const m=e.data;
          if(m?.type==="ready"&&m.protocol===PROTOCOL){ready=true;push();return}
          if(m?.type==="drawn"&&busy&&m.id===busy){
            clearFrameTimeout();const acknowledged=busy;busy=0;
            if(!swapped&&upgrade&&canvas.isConnected&&desired===acknowledged){
              if(timeout)view.clearTimeout(timeout);timeout=0;
              canvas.after(upgrade);foreground(false);swapped=true;
              // The cheap renderer is retained for immediate context-loss recovery.
              if(!vector)flat.resize(1,1,1);onState("upgraded");
            }
            if(desired!==acknowledged)push();
          }else if(m?.type==="lost"||m?.type==="unavailable")failed();
        };
        worker.onerror=e=>{e.preventDefault?.();failed()};
        worker.onmessageerror=failed;
        timeout=view.setTimeout(failed,timeoutMs);
        worker.postMessage({type:"init",protocol:PROTOCOL,canvas:offscreen,budget},[offscreen]);
      }catch{retire()}
    }
    start();
    return {
      get mode(){return swapped?"webgl2-worker":flat.mode},
      resize(width,height,dpr=1){
        if(!alive)return;
        const next=[width,height,dpr];
        if(geometry&&next.every((n,i)=>n===geometry[i]))return;
        geometry=next;desired=++counter;
        if(!swapped)flat.resize(...geometry);
        push();
      },
      paint(pose,material){
        if(!alive||!geometry)return false;
        last=[pose,material];desired=++counter;
        // Do not wait for the worker's response to apply selection or focus.
        const shown=swapped||flat.paint(pose,material);
        push();return shown;
      },
      dispose(){
        if(!alive)return;
        alive=false;retire();flat.dispose();last=geometry=null;
      },
    };
  }
  return Object.freeze({create,PROTOCOL});
});
