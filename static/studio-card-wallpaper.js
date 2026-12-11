"use strict";
// Store a re-encoded local image only. Never pass it to the service, preferences sync or a URL input.
globalThis.StudioCardWallpaper = (() => {
  const KEY='studio.card-wallpaper.v1', PRESET='/static/studio-glass-estuary.svg', root=document.documentElement;
  const LIMIT=12*1024*1024, LONG=1920, MAX_DATA=2400000, MATTE='#d5dfda';
  let state,stateKey,revision=0,pixels,selection,image=null;
  const defaultState=()=>({mode:'preset',photo:''});
  const validPhoto=s=>typeof s==='string'&&s.length<=MAX_DATA&&/^data:image\/(?:jpeg|webp);base64,/.test(s);
  const localKey=()=>KEY+':'+(typeof StudioService!=='undefined'&&StudioService.sessionScope()||'local');
  function read(){
    const key=localKey();if(state&&stateKey===key)return state;stateKey=key;
    try{const v=JSON.parse(localStorage.getItem(key));if(v&&['off','preset','photo'].includes(v.mode))return state={mode:v.mode==='photo'&&!validPhoto(v.photo)?'preset':v.mode,photo:validPhoto(v.photo)?v.photo:''};}catch{}
    return state=defaultState();
  }
  const form=()=>document.querySelector('[data-card-wall-controls]');
  function controlsHTML(){
    return '<div class="s-row col card-wall-controls" data-card-wall-controls><span class="s-l"><b>玻璃背景</b><small>所有工作页共用。自选图片只保存在本浏览器，不上传。</small></span><div class="card-wall-modes" role="group" aria-label="玻璃背景"><button type="button" data-wall-mode="off">无图片</button><button type="button" data-wall-mode="preset">预设 · 潮汐</button><button type="button" data-wall-mode="photo">我的图片</button></div><div class="card-wall-tools"><button type="button" data-wall-pick>选择本地图片</button><button type="button" data-wall-forget hidden>移除本地图</button><input type="file" aria-label="选择玻璃背景图片" accept="image/png,image/jpeg,image/webp" hidden></div><small class="card-wall-status" role="status" aria-live="polite"></small></div>';
  }
  function sync(message){
    const f=form();if(!f)return;const s=read();
    f.hidden=root.dataset.material!=='glass';
    f.querySelectorAll('[data-wall-mode]').forEach(b=>{b.setAttribute('aria-pressed',String(b.dataset.wallMode===s.mode));b.disabled=b.dataset.wallMode==='photo'&&!s.photo;});
    f.querySelector('[data-wall-forget]').hidden=!s.photo;
    if(message!==undefined)f.querySelector('[role=status]').textContent=message;
  }
  function source(){
    if(!image||!image.naturalWidth||pixels===false)return null;
    if(!pixels){try{
      const w=image.naturalWidth,h=image.naturalHeight,k=Math.min(1,1280/Math.max(w,h)),c=document.createElement('canvas');
      c.width=Math.max(1,Math.round(w*k));c.height=Math.max(1,Math.round(h*k));
      const ctx=c.getContext('2d',{willReadFrequently:true});if(!ctx){pixels=false;return null;}
      ctx.fillStyle=MATTE;ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(image,0,0,c.width,c.height);
      pixels=ctx.getImageData(0,0,c.width,c.height);
    }catch{pixels=false;return null;}}
    return pixels;
  }
  function apply(){
    const g=root.dataset.material==='glass'&&document.getElementById('tabbar')?.hidden===false;
    if(!g){state=null;stateKey=null;}const s=g?read():{mode:'off',photo:''};
    const next=g&&s.mode!=='off'?(s.mode==='photo'?s.photo:PRESET):'';
    sync();
    if(next===selection)return;selection=next;pixels=null;image=null;
    root.removeAttribute('data-card-wall');root.style.removeProperty('--card-wall-image');
    if(!next)return;
    const img=new Image();img.onload=()=>{if(selection!==next||root.dataset.material!=='glass')return;
      image=img;root.style.setProperty('--card-wall-image','url("'+next+'")');root.dataset.cardWall=s.mode;
    };img.onerror=()=>{if(selection===next)sync('图片无法读取，可重新选择。');};img.src=next;
  }
  function save(s,message){
    try{localStorage.setItem(localKey(),JSON.stringify(s));state=s;apply();sync(message);return true;}
    catch{sync('未保存：浏览器本地空间不足或不可用。原背景仍然保留。');return false;}
  }
  async function choose(file){
    const id=++revision;if(!file)return;
    if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>LIMIT){sync('请选择不超过 12 MB 的 JPEG、PNG 或 WebP。');return;}
    sync('正在本地处理图片…');
    let url,bitmap;
    try {
      // A raster-only decode followed by canvas encoding strips filenames and EXIF.
      const scaled=async()=>{
        if(typeof createImageBitmap==='function') {try{bitmap=await createImageBitmap(file);return bitmap;}catch{}}
        url=URL.createObjectURL(file);const img=new Image();img.src=url;await img.decode();return img;
      };
      const src=await scaled();if(id!==revision)return;
      const w=src.naturalWidth||src.width,h=src.naturalHeight||src.height,k=Math.min(1,LONG/Math.max(w,h));
      if(!w||!h||w*h>42e6)throw Error();
      const c=document.createElement('canvas');c.width=Math.max(1,Math.round(w*k));c.height=Math.max(1,Math.round(h*k));
      const ctx=c.getContext('2d');ctx.fillStyle=MATTE;ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(src,0,0,c.width,c.height);
      const photo=c.toDataURL('image/jpeg',.77);if(!validPhoto(photo))throw Error();
      if(id===revision)save({mode:'photo',photo},'已保存到本浏览器。');
    }catch{if(id===revision)sync('未能读取这张图片，请选择尺寸较小的 JPEG、PNG 或 WebP。');}
    finally{bitmap?.close?.();if(url)URL.revokeObjectURL(url);}
  }
  document.addEventListener('click',e=>{
    const f=e.target.closest?.('[data-card-wall-controls]');if(!f||root.dataset.material!=='glass')return;
    const b=e.target.closest('button');if(!b)return;
    if(b.hasAttribute('data-wall-pick'))f.querySelector('input').click();
    else if(b.hasAttribute('data-wall-forget')){++revision;const s=read();save({mode:s.mode==='photo'?'preset':s.mode,photo:''},'已移除本地图片。');}
    else if(b.dataset.wallMode){++revision;const s=read(),mode=b.dataset.wallMode;if(mode!=='photo'||s.photo)save({...s,mode},'已更改背景。');}
  });
  document.addEventListener('change',e=>{const t=e.target;if(t.matches?.('[data-card-wall-controls] input[type=file]')){const f=t.files?.[0];t.value='';choose(f);}});
  addEventListener('storage',e=>{if(e.key===localKey()){state=null;++revision;apply();}});
  function start(){
    if(!root.dataset.material)return;
    apply();new MutationObserver(apply).observe(root,{attributes:true,attributeFilter:['data-material']});
    const bar=document.getElementById('tabbar');if(bar)new MutationObserver(()=>{++revision;apply();}).observe(bar,{attributes:true,attributeFilter:['hidden']});
    const screens=document.getElementById('screens');if(screens)new MutationObserver(entries=>{
      if(entries.some(r=>[...r.addedNodes].some(n=>n.nodeType===1&&(n.matches('[data-card-wall-controls]')||n.querySelector('[data-card-wall-controls]')))))sync();
    }).observe(screens,{subtree:true,childList:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
  return {controlsHTML,source};
})();
