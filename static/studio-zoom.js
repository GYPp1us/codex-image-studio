"use strict";
/* Preview and native tiles share one compositor transform. Image dimensions never
   change in the pointer-move path; network/decode work has a separate budget. */
const StudioZoom=(()=>{
  const MAX_REQUESTS=4,MAX_CACHE_BYTES=64*1024*1024,MAX_ENTRIES=96,MAX_WANTED=56,TILE_INTERVAL=90;
  let asset=null,id=null,metrics=null,preview=null,plane=null,tileLayer=null,fallbackLayer=null;
  let tween=null,scale=1,x=0,y=0,frameId=null,resizeFrame=null,settleTimer=null,retryTimer=null,gesture=null,closing=false,suspended=false;
  let epoch=0,active=0,cacheBytes=0,clock=0,lastTiles=-Infinity,signature='',forceTiles=false,lastWheel=-Infinity;
  let queue=[],wanted=new Set(),visible=new Set();const cache=new Map(),points=new Map();
  const currentId=()=>V.list[V.i];
  const now=()=>performance.now();
  function measure(){
    const previous=metrics?.fit,rect=app.getBoundingClientRect(),width=app.offsetWidth,height=typeof viewerHeight==='function'?viewerHeight():app.offsetHeight;
    const wide=typeof StudioLandscape!=='undefined'&&StudioLandscape.wide();
    const top=(parseFloat(getComputedStyle(app).getPropertyValue('--safe-top'))||0)+(wide?52:58),viewport=wide?StudioLandscape.viewport({reference:!!V.reference,select:!!V.reference?.onSelect}):{left:0,right:width,top:0,bottom:height};
    const area=wide?Math.max(1,viewport.bottom-viewport.top):Math.max(1,height-top-(V.reference?96:200));
    const fit=fitRect(asset),{w,h}=fit,canvasWidth=wide?Math.max(1,viewport.right-viewport.left):width;
    metrics={width,height,rect,screenScale:rect.width/width||1,dpr:Math.max(1,globalThis.devicePixelRatio||1),
      // Material inspectors float over native pixels; request tiles beneath them as well.
      fit,area,canvasWidth,viewport:wide&&document.documentElement.dataset.material?{left:0,right:width,top:0,bottom:height}:viewport};
    if(plane&&previous&&(previous.w!==w||previous.h!==h))sizeSurface();
  }
  function ensure(){
    if(!V.open||!currentId())return false;
    if(id!==currentId()){reset();id=currentId();asset=img(id);preview=curImg();}
    if(!asset||!preview)return false;if(!metrics)measure();return true;
  }
  function point(e){return {x:(e.clientX-metrics.rect.left)/metrics.screenScale,y:(e.clientY-metrics.rect.top)/metrics.screenScale};}
  function fitCenter(){const r=metrics.fit;return {x:r.x+r.w/2,y:r.y+r.h/2};}
  function geometry(){const r=metrics.fit;return {x:r.x+(r.w-r.w*scale)/2+x,y:r.y+(r.h-r.h*scale)/2+y,w:r.w*scale,h:r.h*scale};}
  function clampPose(){const r=metrics.fit;x=clamp(x,-Math.max(0,(r.w*scale-metrics.canvasWidth)/2),Math.max(0,(r.w*scale-metrics.canvasWidth)/2));y=clamp(y,-Math.max(0,(r.h*scale-metrics.area)/2),Math.max(0,(r.h*scale-metrics.area)/2));}
  function restorePreview(){
    if(!preview||!metrics)return;const r=metrics.fit;
    Object.assign(preview.style,{left:r.x+'px',top:r.y+'px',width:r.w+'px',height:r.h+'px',transform:''});
  }
  function positionTile(entry){
    const k=metrics.fit.w/asset.w;
    Object.assign(entry.image.style,{left:entry.col*entry.span*k+'px',top:entry.row*entry.span*k+'px',
      width:Math.min(entry.span,asset.w-entry.col*entry.span)*k+'px',height:Math.min(entry.span,asset.h-entry.row*entry.span)*k+'px'});
  }
  function makeSurface(){
    if(plane)return;plane=document.createElement('div');plane.className='zoom-plane';
    fallbackLayer=document.createElement('div');fallbackLayer.className='native-tiles tile-fallback';
    tileLayer=document.createElement('div');tileLayer.className='native-tiles tile-current';
    preview.parentNode.insertBefore(plane,preview);plane.append(preview,fallbackLayer,tileLayer);sizeSurface();
  }
  function sizeSurface(){
    if(!plane)return;const r=metrics.fit;Object.assign(plane.style,{width:r.w+'px',height:r.h+'px'});
    Object.assign(preview.style,{left:'0px',top:'0px',width:r.w+'px',height:r.h+'px',transform:''});
    for(const entry of cache.values())positionTile(entry);
  }
  function schedulePaint(force=false){
    forceTiles=forceTiles||force;if(closing||suspended||frameId!==null||!V.open)return;
    frameId=requestAnimationFrame(render);
  }
  function render(time){
    frameId=null;if(closing||!ensure())return;clampPose();
    if(scale<=1.0001&&!gesture&&tween===null){releaseSurface();restorePreview();return;}
    makeSurface();const g=geometry();plane.style.transform=`translate3d(${g.x}px,${g.y}px,0) scale(${scale})`;
    if(asset.tile_template&&(forceTiles||time-lastTiles>=TILE_INTERVAL)){const force=forceTiles;forceTiles=false;lastTiles=time;updateTiles(force);}
  }
  function anchorAt(p){const g=geometry();return {x:(p.x-g.x)/g.w,y:(p.y-g.y)/g.h};}
  function zoomTo(value,p,anchor=anchorAt(p)){
    const r=metrics.fit,pinching=gesture?.kind==='pinch';scale=clamp(value<1&&pinching?1-(1-value)*.4:value,pinching?.82:1,Math.max(4,asset.w/r.w*2));
    x=p.x-(r.x+(r.w-r.w*scale)/2)-anchor.x*r.w*scale;
    y=p.y-(r.y+(r.h-r.h*scale)/2)-anchor.y*r.h*scale;clampPose();schedulePaint();
  }
  function cancelTween(){if(tween!==null)cancelAnimationFrame(tween);tween=null;}
  // Eased scale/pan for double-tap, the native-pixel action and the spring back from an over-pinch.
  function animateZoom(target,p,anchor){
    cancelTween();const from={scale,x,y};zoomTo(target,p,anchor);const to={scale,x,y};
    if(typeof RM!=='undefined'&&RM){schedulePaint(true);return;}
    scale=from.scale;x=from.x;y=from.y;const start=now(),duration=300;
    const step=()=>{const k=Math.min(1,(now()-start)/duration),e=1-(1-k)**3;
      scale=from.scale+(to.scale-from.scale)*e;x=from.x+(to.x-from.x)*e;y=from.y+(to.y-from.y)*e;
      if(k<1){tween=requestAnimationFrame(step);schedulePaint();}else{tween=null;schedulePaint(true);}};
    tween=requestAnimationFrame(step);
  }
  // Momentum after a pan, stopping at the image edges.
  function fling(vx,vy){
    cancelTween();if(typeof RM!=='undefined'&&RM)return;let last=now();
    const step=()=>{const t=now(),dt=Math.min(32,t-last);last=t;x+=vx*dt;y+=vy*dt;const bx=x,by=y;clampPose();
      if(x!==bx)vx=0;if(y!==by)vy=0;const decay=.95**(dt/16);vx*=decay;vy*=decay;
      if(V.open&&!gesture&&Math.hypot(vx,vy)>.02){tween=requestAnimationFrame(step);schedulePaint();}else{tween=null;schedulePaint(true);}};
    tween=requestAnimationFrame(step);
  }
  function toggleAt(client){
    if(!ensure()||V.redraw)return;V.motion&&!V.motion.closing&&stopViewerMotion();measure();closing=false;
    if(scale>1.0001){animateZoom(1,fitCenter());return;}
    const p=client?point(client):fitCenter();
    animateZoom(Math.min(Math.max(2,asset.w/metrics.fit.w),3),p);schedulePaint(true);vw.classList.remove('chrome-off');
  }
  function settle(){clearTimeout(settleTimer);settleTimer=setTimeout(()=>{settleTimer=null;schedulePaint(true);},110);}
  const isNative=()=>!!metrics&&scale>1.0001&&Math.abs(scale-asset.w/metrics.fit.w)<.0001;
  function toggleNative(animate){
    if(!ensure()||V.redraw)return;
    if(V.motion&&!V.motion.closing)stopViewerMotion();
    cancelTween();closing=false;
    const p=fitCenter(),target=isNative()?1:Math.max(1,asset.w/metrics.fit.w);
    if(animate)animateZoom(target,p);else zoomTo(target,p);
    schedulePaint(true);vw.classList.remove('chrome-off');
  }
  function cancelEntry(entry){
    clearTimeout(entry.timer);entry.release?.();entry.release=null;
    if(entry.status==='loading'||entry.status==='decoding'){active--;entry.image.onload=entry.image.onerror=null;entry.image.removeAttribute('src');}
    if(entry.status==='ready')cacheBytes-=entry.bytes;
    entry.status='removed';entry.image.remove();entry.image.removeAttribute('src');cache.delete(entry.key);
  }
  function evict(){
    while(cacheBytes>MAX_CACHE_BYTES||cache.size>MAX_ENTRIES){
      const candidates=[...cache.values()].filter(e=>!wanted.has(e.key)&&e.status!=='loading'&&e.status!=='decoding').sort((a,b)=>a.used-b.used);
      if(!candidates.length)break;cancelEntry(candidates[0]);
    }
  }
  function tileBounds(level,padding=0){
    const g=geometry(),native=g.w/asset.w,maximum=Math.ceil(Math.log2(Math.max(asset.w,asset.h))),span=512*2**(maximum-level);
    const viewport=metrics.viewport,left=clamp((viewport.left-g.x)/native,0,asset.w),right=clamp((viewport.right-g.x)/native,0,asset.w),top=clamp((viewport.top-g.y)/native,0,asset.h),bottom=clamp((viewport.bottom-g.y)/native,0,asset.h);
    return {span,left,right,top,bottom,c0:Math.max(0,Math.floor(left/span)-padding),c1:Math.min(Math.ceil(asset.w/span)-1,Math.floor(right/span)+padding),r0:Math.max(0,Math.floor(top/span)-padding),r1:Math.min(Math.ceil(asset.h/span)-1,Math.floor(bottom/span)+padding)};
  }
  const count=b=>(b.c1-b.c0+1)*(b.r1-b.r0+1);
  function pruneFallback(){
    if(!fallbackLayer)return;const allReady=[...visible].every(key=>cache.get(key)?.status==='ready');
    for(const node of [...fallbackLayer.children])if(allReady)node.remove();
    while(fallbackLayer.children.length>16)fallbackLayer.firstElementChild.remove();
  }
  function updateTiles(force=false){
    if(!plane||!asset.tile_template||closing)return;const maximum=Math.ceil(Math.log2(Math.max(asset.w,asset.h))),native=metrics.fit.w*scale/asset.w;
    const dpr=Math.min(metrics.dpr,Math.sqrt(8_000_000/(metrics.width*metrics.height)));
    let level=clamp(Math.round(maximum+Math.log2(native*dpr)),0,maximum),bounds=tileBounds(level);
    while(level>0&&count(bounds)>MAX_WANTED){level--;bounds=tileBounds(level);}
    let padded=tileBounds(level,1);if(count(padded)>MAX_WANTED)padded=bounds;
    const key=`${level}/${padded.c0}/${padded.c1}/${padded.r0}/${padded.r1}/${metrics.fit.w}`;
    if(!force&&key===signature)return;signature=key;
    const next=new Set(),onScreen=new Set(),nextQueue=[],centerX=(bounds.c0+bounds.c1)/2,centerY=(bounds.r0+bounds.r1)/2;
    for(let row=padded.r0;row<=padded.r1;row++)for(let col=padded.c0;col<=padded.c1;col++){
      const tileKey=`${level}/${col}/${row}`,inView=col>=bounds.c0&&col<=bounds.c1&&row>=bounds.r0&&row<=bounds.r1;
      next.add(tileKey);if(inView)onScreen.add(tileKey);let entry=cache.get(tileKey);
      if(!entry){const image=new Image();image.alt='';image.draggable=false;entry={key:tileKey,image,level,col,row,span:padded.span,status:'idle',used:++clock,bytes:0,failures:0,retryAt:0};cache.set(tileKey,entry);positionTile(entry);}
      entry.used=++clock;
      if(entry.status==='ready'){if(entry.image.parentNode!==tileLayer)tileLayer.append(entry.image);}
      else if(entry.status==='idle'||entry.status==='error'&&now()>=entry.retryAt)nextQueue.push({entry,priority:(inView?0:1e6)+(col-centerX)**2+(row-centerY)**2});
    }
    wanted=next;visible=onScreen;
    for(const entry of [...cache.values()])if(!wanted.has(entry.key)){
      if(entry.status==='loading'||entry.status==='decoding'){cancelEntry(entry);continue;}
      const intersects=entry.col*entry.span<bounds.right&&(entry.col+1)*entry.span>bounds.left&&entry.row*entry.span<bounds.bottom&&(entry.row+1)*entry.span>bounds.top;
      if(entry.status==='ready'&&intersects)fallbackLayer.append(entry.image);else entry.image.remove();
    }
    queue=nextQueue.sort((a,b)=>a.priority-b.priority).map(x=>x.entry);pruneFallback();evict();pump();
  }
  function pump(){
    if(closing||suspended||!V.open)return;
    while(active<MAX_REQUESTS&&queue.length){
      const entry=queue.shift();if(!wanted.has(entry.key)||cache.get(entry.key)!==entry||!['idle','error'].includes(entry.status))continue;
      const generation=epoch,attempt=(entry.attempt||0)+1;entry.attempt=attempt;entry.status='loading';active++;
      const valid=()=>generation===epoch&&entry.attempt===attempt&&cache.get(entry.key)===entry&&['loading','decoding'].includes(entry.status);
      const failed=()=>{if(!valid())return;entry.release?.();entry.release=null;clearTimeout(entry.timer);entry.image.onload=entry.image.onerror=null;entry.image.removeAttribute('src');active--;entry.status='error';entry.failures++;entry.retryAt=now()+1500;entry.image.remove();
        if(entry.failures<2&&wanted.has(entry.key)){clearTimeout(retryTimer);retryTimer=setTimeout(()=>schedulePaint(true),1550);}pump();};
      entry.image.onerror=failed;
      entry.image.onload=()=>{if(!valid())return;clearTimeout(entry.timer);entry.status='decoding';entry.timer=setTimeout(failed,10000);
        const decoded=typeof entry.image.decode==='function'?entry.image.decode():Promise.resolve();
        Promise.resolve(decoded).then(()=>{if(!valid())return;clearTimeout(entry.timer);active--;entry.status='ready';entry.used=++clock;entry.bytes=(entry.image.naturalWidth||512)*(entry.image.naturalHeight||512)*4;cacheBytes+=entry.bytes;
          if(wanted.has(entry.key)&&tileLayer)tileLayer.append(entry.image);pruneFallback();evict();pump();},failed);};
      const source=asset.tile_template.replace('{level}',entry.level).replace('{x}',entry.col).replace('{y}',entry.row);
      if(globalThis.StudioImages?.frameSource){
        entry.release=StudioImages.frameSource(source,url=>{if(valid())entry.image.src=url;},failed,'low');
      }else{entry.timer=setTimeout(failed,15000);entry.image.src=source;}
    }
  }
  function cancelWork(){
    if(frameId!==null)cancelAnimationFrame(frameId);frameId=null;if(resizeFrame!==null)cancelAnimationFrame(resizeFrame);resizeFrame=null;clearTimeout(settleTimer);clearTimeout(retryTimer);settleTimer=retryTimer=null;
    queue=[];points.clear();gesture=null;for(const entry of [...cache.values()])if(entry.status==='loading'||entry.status==='decoding')cancelEntry(entry);
  }
  function releaseSurface(){
    for(const entry of [...cache.values()])cancelEntry(entry);cache.clear();cacheBytes=0;active=0;queue=[];wanted.clear();visible.clear();signature='';
    if(plane){if(preview?.parentNode===plane)plane.before(preview);plane.remove();}plane=tileLayer=fallbackLayer=null;
  }
  function reset(){cancelTween();epoch++;cancelWork();releaseSurface();restorePreview();asset=null;id=null;metrics=null;preview=null;scale=1;x=y=0;closing=false;suspended=false;lastTiles=-Infinity;forceTiles=false;lastWheel=-Infinity;}
  function suspend(){suspended=true;cancelTween();epoch++;cancelWork();}
  function resume(){suspended=false;if(!V.open)return;closing=false;if(ensure()){measure();sizeSurface();schedulePaint(true);}}
  function stop(){cancelTween();closing=true;epoch++;cancelWork();return plane||preview;}
  function fit(){reset();if(ensure())restorePreview();}
  function startGesture(){
    const pinched=gesture?.kind==='pinch'||gesture?.pinched;
    const list=[...points.values()];if(list.length>=2){const [a,b]=list,mid={x:(a.x+b.x)/2,y:(a.y+b.y)/2};gesture={kind:'pinch',distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)),scale,anchor:anchorAt(mid)};}
    else if(list.length)gesture={kind:'pan',point:list[0],x,y,moved:false,pinched:!!pinched,time:now()};
  }
  stage.addEventListener('pointerdown',e=>{
    if(e.button>0||e.target?.closest?.('button')||V.redraw||!ensure())return;if(tween!==null){cancelTween();}measure();points.set(e.pointerId,point(e));
    if(points.size>=2||scale>1.0001){if(typeof cancelViewerDrag==='function')cancelViewerDrag(true);else drag=null;track.getAnimations?.().forEach(a=>a.cancel());track.style.transform='';closing=false;startGesture();stage.setPointerCapture(e.pointerId);e.stopImmediatePropagation();}
  },true);
  stage.addEventListener('pointermove',e=>{
    if(!points.has(e.pointerId)||!gesture||!metrics)return;const p=point(e);points.set(e.pointerId,p);e.stopImmediatePropagation();
    if(gesture.kind==='pinch'&&points.size>=2){const [a,b]=[...points.values()];zoomTo(gesture.scale*Math.hypot(a.x-b.x,a.y-b.y)/gesture.distance,{x:(a.x+b.x)/2,y:(a.y+b.y)/2},gesture.anchor);}
    else if(gesture.kind==='pan'){const dx=p.x-gesture.point.x,dy=p.y-gesture.point.y;gesture.moved=gesture.moved||Math.hypot(dx,dy)>3;const t=now(),dt=t-(gesture.lastT??gesture.time);
      if(dt>=4){gesture.vx=(gesture.x+dx-(gesture.lastX??gesture.x))/dt*.7+(gesture.vx||0)*.3;gesture.vy=(gesture.y+dy-(gesture.lastY??gesture.y))/dt*.7+(gesture.vy||0)*.3;gesture.lastX=gesture.x+dx;gesture.lastY=gesture.y+dy;gesture.lastT=t;}
      x=gesture.x+dx;y=gesture.y+dy;clampPose();schedulePaint();}
  },{capture:true,passive:true});
  function up(e){
    points.delete(e.pointerId);if(!gesture)return;e.stopImmediatePropagation();const tap=e.type!=='pointercancel'&&gesture.kind==='pan'&&!gesture.pinched&&!gesture.moved&&now()-gesture.time<350;
    const ended=gesture;if(e.type==='pointercancel')points.clear();if(points.size)startGesture();else{gesture=null;schedulePaint(true);
      if(tap){if(typeof viewerTap==='function')viewerTap(e);else vw.classList.toggle('chrome-off');}
      else if(scale<1)animateZoom(1,fitCenter());
      else if(e.type!=='pointercancel'&&ended.kind==='pan'&&ended.moved&&now()-(ended.lastT??0)<80&&Math.hypot(ended.vx||0,ended.vy||0)>.3)fling(ended.vx,ended.vy);}
  }
  stage.addEventListener('pointerup',up,true);stage.addEventListener('pointercancel',up,true);
  stage.addEventListener('wheel',e=>{if(V.redraw||!ensure())return;if(V.motion&&!V.motion.closing)stopViewerMotion();cancelTween();e.preventDefault();lastWheel=now();const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?metrics.height:1);zoomTo(scale*Math.exp(-delta*.002),point(e));settle();},{passive:false});
  function resized(){
    if(!V.open)return;
    if(V.redraw){selCancel();const im=img(currentId()),previous=V.fitRect||fitRect(im),next=fitRect(im);for(const r of V.regions){r.x=next.x+(r.x-previous.x)/previous.w*next.w;r.y=next.y+(r.y-previous.y)/previous.h*next.h;r.w=r.w/previous.w*next.w;r.h=r.h/previous.h*next.h;}const image=curImg();if(image)Object.assign(image.style,{left:next.x+'px',top:next.y+'px',width:next.w+'px',height:next.h+'px'});V.fitRect=next;renderRegions();}
    else if(ensure()){
      const old=metrics.fit,anchor=anchorAt({x:old.x+old.w/2,y:old.y+old.h/2}),nativeScale=old.w*scale/asset.w,zoomed=scale>1.0001;
      cancelTween();points.clear();gesture=null;measure();sizeSurface();
      if(zoomed){const next=metrics.fit;zoomTo(nativeScale*asset.w/next.w,{x:next.x+next.w/2,y:next.y+next.h/2},anchor);}else{scale=1;x=0;y=0;}
      schedulePaint(true);
    }
  }
  const requestResize=()=>{if(resizeFrame===null)resizeFrame=requestAnimationFrame(()=>{resizeFrame=null;resized();});};
  addEventListener('resize',requestResize);globalThis.visualViewport?.addEventListener('resize',requestResize);
  return {reset,stop,fit,suspend,resume,toggleNative,toggleAt,isNative,paint(){if(ensure())schedulePaint(true);},isZoomed:()=>scale>1.0001,isInteracting:()=>points.size>0||now()-lastWheel<150,cacheUsage:()=>({bytes:cacheBytes,entries:cache.size,active})};
})();
