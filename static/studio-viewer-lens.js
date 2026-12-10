/* Experimental single-image lens, deliberately not a generic DOM/backdrop capture.
   Enabled by ?material=glass, or ?glass=viewer for the isolated comparison. */
(()=>{
  const query=globalThis.location?.search;
  if(!query||typeof URLSearchParams==='undefined')return;
  const requested=new URLSearchParams(query).get('glass');
  const surface=document.documentElement.dataset.material;
  const mode=surface==='solid'?'solid':requested??(surface==='glass'?'viewer':null);
  const isolated=!surface&&requested==='viewer';
  if(mode!=='viewer'&&mode!=='solid')return;
  const view=document.querySelector('#viewer'),track=view?.querySelector('#v-track');
  const button=view?.querySelector('[data-act="v-back"]');
  if(!button||!track)return;
  const solid=()=>{if(button.dataset.viewerLens!=='solid')button.dataset.viewerLens='solid';};
  solid();
  if((mode==='solid'&&!surface)||typeof matchMedia!=='function'||typeof MutationObserver==='undefined')return;
  const prefs=['(prefers-reduced-motion: reduce)','(prefers-reduced-transparency: reduce)','(prefers-contrast: more)','(forced-colors: active)'].map(q=>matchMedia(q));
  const root=document.documentElement;
  const visible=()=>(isolated||root.dataset.material==='glass')&&!root.classList.contains('rm')&&!view.inert&&view.classList.contains('open')&&!['chrome-off','redraw','viewer-closing'].some(c=>view.classList.contains(c))&&
    !document.hidden&&!prefs.some(q=>q.matches);
  let lens,ctx,indices,size=0,timer,blocked=false,deferrals=0;
  function prepare(n){
    if(!lens){
      lens=document.createElement('canvas');lens.setAttribute('aria-hidden','true');
      ctx=lens.getContext('2d',{willReadFrequently:true});
      if(!ctx)throw Error('2D context unavailable');
      button.prepend(lens);
    }
    if(size===n)return;
    size=lens.width=lens.height=n;indices=new Uint32Array(n*n);
    // Inverse radial mapping. Displacement grows from zero at the centre to
    // about 45% of the radius at the rim. No blur.
    const mid=(n-1)/2;
    for(let y=0;y<n;y++)for(let x=0;x<n;x++){
      const dx=x-mid,dy=y-mid,r=Math.min(1,Math.hypot(dx,dy)/(n/2));
      const f=1-(.03+.42*Math.max(0,(r-.28)/.72)**1.5);
      indices[y*n+x]=Math.round(mid+dy*f)*n+Math.round(mid+dx*f);
    }
  }
  function drawPatch(image,rect,n){
    if(!image.complete||!image.naturalWidth||new URL(image.currentSrc||image.src,location.href).origin!==location.origin)return;
    const r=image.getBoundingClientRect(),x=Math.max(r.left,rect.left),y=Math.max(r.top,rect.top);
    const w=Math.min(r.right,rect.right)-x,h=Math.min(r.bottom,rect.bottom)-y;
    if(w<=0||h<=0)return;
    const sx=image.naturalWidth/r.width,sy=image.naturalHeight/r.height,dx=n/rect.width,dy=n/rect.height;
    ctx.drawImage(image,(x-r.left)*sx,(y-r.top)*sy,w*sx,h*sy,(x-rect.left)*dx,(y-rect.top)*dy,w*dx,h*dy);
  }
  function paint(){
    if(blocked||!visible())return;
    // Do not introduce an animation loop, paint a stale previous frame or do readback
    // while panning. The existing viewer compositor keeps control of all motion.
    if(V.motion||track.getAnimations?.().some(a=>a.playState==='running')||StudioZoom.isInteracting()){
      if(++deferrals<=10)timer=setTimeout(paint,180);return;
    }
    const slide=track.querySelector('.slide[data-o="0"]'),image=slide?.querySelector('img');
    if(!image?.complete||!image.naturalWidth||new URL(image.currentSrc||image.src,location.href).origin!==location.origin)return;
    const rect=button.getBoundingClientRect(),r=image.getBoundingClientRect();
    if(!rect.width||r.left>rect.left||r.right<rect.right||r.top>rect.top||r.bottom<rect.bottom)return;
    try{
      const n=Math.max(1,Math.min(96,Math.round(rect.width*Math.min(devicePixelRatio||1,2))));
      prepare(n);ctx.clearRect(0,0,n,n);ctx.fillStyle='#0c0c0a';ctx.fillRect(0,0,n,n);
      drawPatch(image,rect,n);
      // If native zoom has resolved tiles, sample their actual displayed order too.
      for(const tile of slide.querySelectorAll('.native-tiles img'))drawPatch(tile,rect,n);
      const input=new Uint32Array(ctx.getImageData(0,0,n,n).data.buffer);
      const result=ctx.createImageData(n,n),output=new Uint32Array(result.data.buffer);
      for(let i=0;i<output.length;i++)output[i]=input[indices[i]];
      ctx.putImageData(result,0,0);button.dataset.viewerLens='refracting';
    }catch{solid();blocked=true;} // Missing/tainted canvas: the actual back button stays usable.
  }
  function update(){
    clearTimeout(timer);deferrals=0;solid();
    if(!blocked&&visible())timer=setTimeout(paint,170);
  }
  const observer=new MutationObserver(update);
  observer.observe(root,{attributes:true,attributeFilter:['class','data-material','data-material-layer']});
  observer.observe(view,{attributes:true,attributeFilter:['class','inert']});
  observer.observe(track,{attributes:true,attributeFilter:['src','style','data-o'],subtree:true,childList:true});
  track.addEventListener('load',update,true);
  addEventListener('resize',update);
  document.addEventListener('visibilitychange',update);
  for(const pref of prefs){
    if(pref.addEventListener)pref.addEventListener('change',update);else pref.addListener?.(update);
  }
  update();
})();

// The existing native-pixel command is also reachable in one tap; both paths use StudioZoom.
(()=>{
  if(!document.documentElement.dataset.material)return;
  const view=document.querySelector('#viewer'),track=view?.querySelector('#v-track');
  const zoom=view?.querySelector('.v-native'),name=view?.querySelector('#v-name');
  if(!zoom||!name||!track)return;
  const input=view.querySelector('#qe-input');
  input.placeholder='例如：换成白天';
  let lastId=null,asset=null;
  function sync(){
    if(!V.open){lastId=null;view.removeAttribute('data-under-glass');return;}
    const id=V.list[V.i];
    if(lastId!==id){
      asset=img(id);
      name.textContent=asset?.name||'图像';
      lastId=id;
    }
    const slide=track.querySelector('.slide[data-o="0"]'),underGlass=!!slide?.querySelector('.zoom-plane');
    const fitWidth=parseFloat(slide?.querySelector('img')?.style.width)||0;
    const smallerThanFit=!!fitWidth&&!!asset&&asset.w<fitWidth-.01;
    const alreadyNative=!underGlass&&!!fitWidth&&!!asset&&Math.abs(asset.w-fitWidth)<=.01;
    const active=alreadyNative||StudioZoom.isNative();
    const disabled=!underGlass&&(smallerThanFit||alreadyNative);
    if(zoom.disabled!==disabled)zoom.disabled=disabled;
    if(view.hasAttribute('data-under-glass')!==underGlass)view.toggleAttribute('data-under-glass',underGlass);
    if(zoom.getAttribute('aria-pressed')!==String(active)){
      zoom.setAttribute('aria-pressed',String(active));
    }
    const title=smallerThanFit&&!underGlass?'原图小于当前适屏尺寸':alreadyNative?'当前已是原始像素':active?'适应屏幕':'以原始像素查看';
    if(zoom.title!==title)zoom.title=title;
  }
  zoom.addEventListener('click',()=>{if(V.open&&!V.redraw)StudioZoom.toggleNative(true);});
  const observer=new MutationObserver(sync);
  observer.observe(view,{attributes:true,attributeFilter:['class']});
  observer.observe(track,{attributes:true,attributeFilter:['data-o','style'],childList:true,subtree:true});
  sync();
})();
