"use strict";
/* Same-origin, dedicated worker. No network calls, storage or user data. */
importScripts("./axia-lens.js?v=axia2");
let lens=null;
self.onmessage=event=>{
  const m=event.data;
  try{
    if(m?.type==="init"&&!lens){
      if(m.protocol!==1||!m.canvas||!Number.isFinite(m.budget)){self.postMessage({type:"unavailable"});return}
      lens=self.AxiaLens.create(m.canvas,{mode:"auto",budget:Math.min(262144,Math.max(4096,m.budget)),
        onState(state){if(state==="lost"||state==="error")self.postMessage({type:"lost"})}});
      self.postMessage(lens.mode==="webgl2"?{type:"ready",protocol:1}:{type:"unavailable"});return;
    }
    if(m?.type==="draw"&&lens?.mode==="webgl2"){
      if(m.size)lens.resize(...m.size);
      self.postMessage(lens.paint(m.pose,m.material)?{type:"drawn",id:m.id}:{type:"lost"});
    }
  }catch{self.postMessage({type:"unavailable"})}
};
