"use strict";
/**
 * Image Studio integration only. Optics and interactions do not depend on
 * Studio's session, API, image data, settings store, history or page state.
 */
(function attach(root) {
  const doc=root.document;
  const app=doc.getElementById("app"),nav=doc.getElementById("tabbar"),html=doc.documentElement;
  const motion=root.AxiaMotion;
  if(!app||!nav||!motion||!root.AxiaRail||!root.AxiaSheet||!root.AxiaTouch)return;
  const forced=root.matchMedia("(forced-colors: active)");
  const flat=root.matchMedia("(prefers-reduced-transparency: reduce)");
  const contrast=root.matchMedia("(prefers-contrast: more)");
  const plain=()=>forced.matches||flat.matches||contrast.matches;
  const reduced=()=>html.classList.contains("rm");
  const enabled=()=>!reduced()&&!plain();
  const wide=()=>root.matchMedia("(min-width:600px) and (min-aspect-ratio:4/3)").matches;
  const sheets=new WeakMap();
  const effects=new WeakMap(),liveEffects=new Set();
  let detached=false,lastEnabled=enabled();

  function material() {
    const dark=html.dataset.theme==="dark";
    const value=(html.style.getPropertyValue("--sage-2")||"").trim();
    const fallback=dark?"#354632":"#d3ddc6";
    const rgb=(/^#[a-f0-9]{6}$/i.test(value)?value:fallback).slice(1).match(/../g).map(v=>parseInt(v,16)/255);
    if(dark)for(let i=0;i<rgb.length;i++)rgb[i]=Math.min(.46,rgb[i]);
    return {tint:[...rgb,dark?.86:.81],dark};
  }

  const rail=root.AxiaRail.mount(nav,{
    selector:"button.tab",keyboardNavigation:true,marker:(button,vertical)=>vertical?button:button.querySelector(".ti"),
    reduced,plain,material,renderAllowed:enabled,
    lens:root.AxiaLensHost?{create:(canvas,options)=>root.AxiaLensHost.create(canvas,{
      ...options,view:root,lens:root.AxiaLens,url:"/static/axia-lens-worker.js?v=axia2",
    })}:root.AxiaLens,
  });
  const touch=root.AxiaTouch.mount(app,{
    enabled,
    ignore:[
      "#tabbar",".tile",".v-stage",".pipe-ref-item","[data-reference='view']",
      "[draggable='true']","[data-axia-ignore]",".grab",".tile-editor-canvas",
    ].join(","),
  });

  function pulse(node,frames,ms){
    if(detached||!node?.animate||!node.isConnected||!enabled())return;
    effects.get(node)?.cancel();
    const animation=node.animate(frames,{duration:ms,easing:"linear"});
    effects.set(node,animation);liveEffects.add(animation);
    const release=()=>{liveEffects.delete(animation);if(effects.get(node)===animation)effects.delete(node);};
    animation.finished.then(release,release);
  }
  const expand=[false,true].map(closing=>motion.lensFrames("x",closing)
    .map(({offset,transform})=>({offset,scale:transform.slice(6,-1).replace(","," ")})));
  function choice(e) {
    if(!enabled()||!root.CSS?.supports?.("scale","1 1"))return;
    const button=e.target.closest?.("button");
    if(!button||button.disabled)return;
    const selector=button.closest(".seg,.mode-seg");
    const knob=button.querySelector(".switch,.switch-track");
    if(!selector&&!knob)return;
    const closing=knob?.classList.contains("on")||button.getAttribute("aria-checked")==="true";
    const mode=selector?.classList.contains("mode-seg");
    root.requestAnimationFrame(()=>{
      const next=mode?app.querySelector(".mode-seg"):selector;
      // Individual scale composes with the existing sliding transform.
      pulse(knob||next?.querySelector(".ind"),expand[closing?1:0],284);
    });
  }
  function selection(bar) {
    if(detached||!enabled()||!bar?.isConnected)return;
    const controls=[...bar.querySelectorAll("button")];
    const origin=bar.getBoundingClientRect();
    const center=origin.left+origin.width/2;
    const gap=controls.map(button=>{
      const b=button.getBoundingClientRect();
      return Math.max(-54,Math.min(54,center-b.left-b.width/2));
    });
    controls.forEach((button,i)=>pulse(button.querySelector("svg"),motion.selectionFrames(gap[i]),355));
  }
  function enter(layer,dismiss){
    if(detached)return false;
    touch.cancel();
    if(plain())return false;
    const sheet=layer.querySelector(".sheet"),shade=layer.querySelector(".scrim");
    const fx=root.AxiaSheet.mount(sheet,{
      shade,wide,reduced:()=>reduced()||plain(),
      scale:()=>app.getBoundingClientRect().width/app.offsetWidth,
      dismiss:offset=>{layer.dataset.y=String(offset);dismiss();},
    });
    sheets.set(layer,fx);
    return true;
  }
  function settleEntry(layer){return sheets.get(layer)?.settleEntry()||false;}
  function leave(layer){
    const fx=sheets.get(layer);
    if(!fx)return false;
    fx.close();sheets.delete(layer);
    return true;
  }
  let rays=null;
  function suspend(){
    if(detached)return;
    for(const animation of liveEffects)animation.cancel();
    liveEffects.clear();
    touch.cancel();rail.cancel();
    for(const layer of app.querySelectorAll(".sheet-layer"))sheets.get(layer)?.suspend();
  }
  function refresh(){
    if(detached)return;
    const active=enabled();
    if(!active&&lastEnabled)suspend();
    lastEnabled=active;
    if(!plain()&&html.classList.contains("viewer-present")&&rays===null){
      rays=!!root.AxiaRays?.install();
    }
    html.toggleAttribute("data-axia-rays",rays===true&&!plain());
    rail.refresh();
  }
  const preferences=new root.MutationObserver(refresh);
  preferences.observe(html,{attributes:true,attributeFilter:["class"]});
  const unlisten=[forced,flat,contrast].map(query=>{
    if(query.addEventListener){
      query.addEventListener("change",refresh);
      return ()=>query.removeEventListener("change",refresh);
    }
    query.addListener?.(refresh);return ()=>query.removeListener?.(refresh);
  });
  function depart(event){if(event.persisted)suspend();else dispose();}
  function dispose(){
    if(detached)return;
    suspend();detached=true;
    for(const layer of app.querySelectorAll(".sheet-layer")){
      sheets.get(layer)?.dispose();sheets.delete(layer);
    }
    rail.dispose();touch.dispose();preferences.disconnect();
    for(const remove of unlisten)remove();
    app.removeEventListener("click",choice,true);
    app.removeEventListener("studio-drag-start",touch.cancel);
    doc.removeEventListener("studio-theme-change",refresh);
    root.removeEventListener("pagehide",depart);root.removeEventListener("pageshow",refresh);
    html.removeAttribute("data-axia-rays");
  }
  root.addEventListener("pagehide",depart);root.addEventListener("pageshow",refresh);
  doc.addEventListener("studio-theme-change",refresh);
  app.addEventListener("studio-drag-start",touch.cancel);
  app.addEventListener("click",choice,true);

  root.StudioGlass=Object.freeze({selection,enter,leave,settleEntry,refresh,dispose});
})(globalThis);
