"use strict";
(() => {
const transfers=new Map(),bound=new WeakMap(),listeners=new Map();
const canonical=url=>new URL(url,location.href).href;
const size=n=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.round(n/1024)+' KB';
function paint(image){
  const frame=image.closest('[data-image-view]'),panel=frame?.querySelector('.image-download-status');if(!panel)return;
  if(image.complete&&image.naturalWidth>0){panel.hidden=true;return;}
  panel.hidden=false;const state=transfers.get(canonical(image.src))||{},total=state.total||0,loaded=state.loaded||0;
  const label=panel.querySelector('.image-download-label'),track=panel.querySelector('[role=progressbar]'),fill=panel.querySelector('.motion-fill');
  const percent=total?Math.min(100,Math.floor(loaded/total*100)):state.done?100:0;
  panel.classList.toggle('indeterminate',!total&&!state.done&&!state.error);panel.classList.toggle('has-error',Boolean(state.error));
  if(label)label.textContent=state.error?'原图加载失败，点击图片重试':state.done?'原图已下载，正在显示…':total?`下载原图 ${size(loaded)} / ${size(total)} · ${percent}%`:'正在下载原图…';
  if(fill)fill.className='motion-fill p'+percent;
  if(track){if(total||state.done)track.setAttribute('aria-valuenow',percent);else track.removeAttribute('aria-valuenow');track.setAttribute('aria-valuetext',label?.textContent||'');}
}
// The slide or tile owns the object URL until it leaves the viewport.
function frameSource(url, receive, fail, priority='low'){
  const network=new AbortController(),worker=navigator.serviceWorker?.controller;
  const token=globalThis.crypto?.randomUUID?.()||Date.now()+'-'+Math.random().toString(36).slice(2);
  let objectURL=null,finished=false;
  const release=()=>{
    if(network.signal.aborted)return;
    network.abort();
    if(!finished&&worker)worker.postMessage({type:'IMAGE_FRAME_CANCEL',token});
    if(objectURL){URL.revokeObjectURL(objectURL);objectURL=null;}
  };
  (async()=>{
    const headers=worker?{'X-Studio-Frame':token}:{};
    const isThumb=/[?&]thumbnail=/.test(url);
    const effPriority=isThumb?'low':(priority==='high'?'auto':'low');
    const blob=await StudioImages.original(url,{signal:network.signal,priority:effPriority,headers});
    if(network.signal.aborted)return;
    finished=true;objectURL=URL.createObjectURL(blob);receive(objectURL);
  })().catch(error=>{if(!network.signal.aborted)fail(error);});
  return release;
}
globalThis.StudioImages={
  frameSource,
  async original(url,{signal,onProgress=()=>{},headers,priority='low'}={}){
    const key=canonical(url);if(new URL(key).origin!==new URL(location.href).origin)throw new Error('原图地址无效');
    const controller=new AbortController(),cancelError=()=>{const error=new Error('已取消');error.name='AbortError';return error;};
    const cancel=()=>controller.abort();if(signal?.aborted)throw cancelError();signal?.addEventListener('abort',cancel,{once:true});
    const wait=work=>new Promise((resolve,reject)=>{
      let settled=false,timer;const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);controller.signal.removeEventListener('abort',aborted);fn(value);};
      const aborted=()=>finish(reject,cancelError());if(controller.signal.aborted){aborted();return;}
      controller.signal.addEventListener('abort',aborted,{once:true});
      timer=setTimeout(()=>{const error=new Error('图片下载长时间无进展，请重试');error.name='TimeoutError';finish(reject,error);controller.abort();},20000);
      try{Promise.resolve(work()).then(value=>finish(resolve,value),error=>finish(reject,error));}catch(error){finish(reject,error);}
    });
    let reported=0;const progress=state=>{reported=Math.max(reported,state.loaded||0);onProgress({...state,loaded:reported});};
    if(!listeners.has(key))listeners.set(key,new Set());listeners.get(key).add(progress);progress({loaded:0,total:0,done:false});
    try{
      const response=await wait(()=>fetch(key,{credentials:'same-origin',signal:controller.signal,headers,priority}));
      if(!response.ok)throw new Error(response.status===401?'登录已失效，请重新登录':`原图下载失败（${response.status}）`);
      const type=response.headers.get('content-type')||'';if(!type.startsWith('image/'))throw new Error('服务器未返回有效图片');
      const total=Number(response.headers.get('content-length'))||0;
      if(!response.body?.getReader){const blob=await wait(()=>response.blob());progress({loaded:blob.size,total:total||blob.size,done:true});return blob;}
      const reader=response.body.getReader(),parts=[];let loaded=0,last=0;
      try{while(true){const chunk=await wait(()=>reader.read());if(chunk.done)break;if(controller.signal.aborted)throw cancelError();parts.push(chunk.value);loaded+=chunk.value.byteLength;
        if(Date.now()-last>=80||total&&loaded>=total){last=Date.now();progress({loaded,total,done:false});}}
      }catch(error){try{Promise.resolve(reader.cancel()).catch(()=>{});}catch{}throw error;}finally{try{reader.releaseLock();}catch{}}
      if(controller.signal.aborted)throw cancelError();
      const blob=new Blob(parts,{type});progress({loaded,total:total||loaded,done:true});return blob;
    }finally{signal?.removeEventListener('abort',cancel);listeners.get(key)?.delete(progress);if(!listeners.get(key)?.size)listeners.delete(key);}
  },
  markup(extra=''){return `<span class="image-download-status ${extra}" role="status"><span class="image-download-label">正在下载原图…</span><span class="motion-track" role="progressbar" aria-label="原图下载进度" aria-valuemin="0" aria-valuemax="100"><span class="motion-fill p0"></span></span></span>`;},
  hydrate(root=document){
    for(const image of root.querySelectorAll('img[data-full-image]')){
      const frame=image.closest('[data-image-view]');if(!frame)continue;
      if(frame.classList.contains('detail-image-frame')){const w=Number(image.getAttribute('width')),h=Number(image.getAttribute('height'));if(w>0&&h>0)frame.style.aspectRatio=`${w} / ${h}`;}
      const url=canonical(image.src);frame.dataset.imageUrl=url;
      if(!bound.has(image)){
        bound.set(image,true);
        image.addEventListener('load',()=>paint(image));
        image.addEventListener('error',()=>{transfers.set(canonical(image.src),{error:true});paint(image);});
      }
      paint(image);
    }
  },
  async message(type){
    if(!('serviceWorker' in navigator))return {bytes:0,count:0};
    const worker=navigator.serviceWorker.controller;
    if(!worker){
      if(type==='IMAGE_CACHE_CLEAR'&&'caches' in globalThis){try{await Promise.all((await caches.keys()).filter(k=>k.startsWith('studio-images-')).map(k=>caches.delete(k)));}catch{}}
      return {bytes:0,count:0};
    }
    return new Promise(resolve=>{
      const channel=new MessageChannel(),timer=setTimeout(()=>{channel.port1.close();resolve({bytes:0,count:0});},5000);
      channel.port1.onmessage=event=>{clearTimeout(timer);channel.port1.close();resolve(event.data);};
      try{worker.postMessage({type},[channel.port2]);}catch{clearTimeout(timer);channel.port1.close();resolve({bytes:0,count:0});}
    });
  },
  clear(){transfers.clear();return this.message('IMAGE_CACHE_CLEAR');},
  status(){return this.message('IMAGE_CACHE_STATUS');}
};
navigator.serviceWorker?.addEventListener('message',event=>{
  if(event.data?.type!=='IMAGE_PROGRESS')return;
  const {url,loaded,total,done}=event.data;transfers.set(url,{loaded,total,done});
  for(const listener of listeners.get(url)||[])listener({loaded,total,done});
  if(transfers.size>500)transfers.delete(transfers.keys().next().value);
  for(const frame of document.querySelectorAll('[data-image-view]'))if(frame.dataset.imageUrl===url){const image=frame.querySelector('img[data-full-image]');if(image)paint(image);}
});
})();
