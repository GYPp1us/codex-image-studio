"use strict";
/**
 * Cheap, resolution-independent foreground for the first press, a sleeping
 * GPU, and older engines. The geometry is shared with the exact optical lens;
 * unlike a main-thread Canvas2D surface this never waits on GPU initialization.
 */
(function expose(root,define){
  const api=define();if(typeof module==="object"&&module.exports)module.exports=api;else root.AxiaVector=api;
})(globalThis,()=>{
  const NS="http://www.w3.org/2000/svg";let next=0;
  const px=n=>Math.round(n*20)/20,unit=n=>Math.min(1,Math.max(0,Number(n)||0));
  function rounded(box){
    const [x,y,w,h,r]=box,k=Math.min(w,h,Math.max(0,r)),l=px(x-w),t=px(y-h),rr=px(x+w),b=px(y+h),q=px(k);
    const arc="A"+q+" "+q+" 0 0 1 ";
    return "M"+px(l+k)+" "+t+"H"+px(rr-k)+arc+rr+" "+px(t+k)+"V"+px(b-k)+arc+px(rr-k)+" "+b+
      "H"+px(l+k)+arc+l+" "+px(b-k)+"V"+px(t+k)+arc+px(l+k)+" "+t+"Z";
  }
  function geometry(pose,contour){
    if(pose.boxes.length!==3)return rounded(pose.main);
    const rings=contour(pose);
    return rings.length?rings.map(r=>r.map(([x,y],i)=>(i?"L":"M")+px(x)+" "+px(y)).join("")+"Z").join(""):pose.boxes.map(rounded).join("");
  }
  const attr=(el,k,v)=>{v=String(v);if(el.getAttribute(k)!==v)el.setAttribute(k,v)};
  function create(anchor,lens){
    const doc=anchor?.ownerDocument;
    if(!doc?.createElementNS||typeof anchor.after!=="function"||typeof lens?.contour!=="function")return null;
    const el=(tag,parent,attributes={})=>{
      const n=doc.createElementNS(NS,tag);for(const [k,v] of Object.entries(attributes))attr(n,k,v);
      if(parent)parent.appendChild(n);return n;
    };
    const svg=el("svg",null,{class:anchor.className||"axia-rail","aria-hidden":"true",focusable:"false",preserveAspectRatio:"none"});
    let id;do{id="axia-vector-"+(++next)}while(doc.getElementById?.(id+"-cap")||doc.getElementById?.(id+"-glow"));
    const defs=el("defs",svg),cap=el("linearGradient",defs,{id:id+"-cap",gradientUnits:"userSpaceOnUse"});
    const glow=el("radialGradient",defs,{id:id+"-glow",gradientUnits:"userSpaceOnUse"});
    const bands=Array.from([0,.44,.75,1],(offset,i)=>el("stop",cap,{offset,"stop-color":i===2?"#0d1920":"white"}));
    el("stop",glow,{offset:0,"stop-color":"white"});el("stop",glow,{offset:1,"stop-color":"white","stop-opacity":0});
    const shadow=el("path",svg,{fill:"#182017","fill-opacity":.10,transform:"translate(0 .85)"});
    const surface=el("path",svg),capPath=el("path",svg,{fill:"url(#"+id+"-cap)"}),
      hot=el("path",svg,{fill:"url(#"+id+"-glow)"}),rim=el("path",svg,{fill:"none",stroke:"white","stroke-width":1.3});
    const shapes=[shadow,surface,capPath,hot,rim];
    let previous=null,palette="",alive=true;
    anchor.after(svg);anchor.hidden=true;
    return {
      mode:"svg",
      resize(w,h){if(alive&&w>0&&h>0)attr(svg,"viewBox","0 0 "+px(w)+" "+px(h))},
      visible(v){if(v)svg.removeAttribute("hidden");else attr(svg,"hidden","")},
      paint(pose,m){
        if(!alive||!pose?.main||!pose.boxes?.length)return false;
        const [x,y,w,h]=pose.main,[fx,fy]=pose.focus||pose.main,dark=!!m.dark;
        if(previous!==pose){
          const path=geometry(pose,lens.contour);
          for(const node of shapes)attr(node,"d",path);
          for(const [k,v] of Object.entries({x1:x-w*.42,y1:y-h,x2:x+w*.42,y2:y+h}))attr(cap,k,px(v));
          for(const [k,v] of Object.entries({cx:fx,cy:fy,r:Math.max(w,h)*1.42}))attr(glow,k,px(v));
          attr(hot,"fill-opacity",Math.round(unit(pose.glow)*200)/1000);previous=pose;
        }
        const rgba=m.tint||[.7,.8,.7,.82],key=rgba.join(",")+"/"+dark;
        if(key!==palette){
          attr(surface,"fill","rgb("+rgba.slice(0,3).map(v=>Math.round(unit(v)*255)).join(",")+")");
          attr(surface,"fill-opacity",unit(rgba[3]??1));
          (dark?[.16,.04,.09,.1]:[.58,.04,.075,.22]).forEach((o,i)=>attr(bands[i],"stop-opacity",o));
          attr(rim,"stroke-opacity",dark?.24:.77);palette=key;
        }
        return true;
      },
      dispose(){if(!alive)return;alive=false;svg.remove();anchor.hidden=false;previous=null},
    };
  }
  return Object.freeze({create,geometry});
});
