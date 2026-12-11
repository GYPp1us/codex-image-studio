"use strict";
// The viewer is a bank of actions, not a selected state. Refract its backing
// artwork on press without adding a sliding indicator.
(()=>{
  const root=document.documentElement;
  if(!root.hasAttribute('data-material')||typeof matchMedia!=='function'||typeof MutationObserver==='undefined'||typeof AbortController!=='function')return;
  const view=document.querySelector('#viewer'),track=view?.querySelector('#v-track'),plate=view?.querySelector('.v-actions');
  const constraints=['(prefers-reduced-motion: reduce)','(prefers-reduced-transparency: reduce)',
    '(prefers-contrast: more)','(forced-colors: active)'].map(q=>matchMedia(q));
  const effectAllowed=()=>root.dataset.material==='glass'&&!document.hidden&&!root.classList.contains('rm')&&!constraints.some(q=>q.matches);
  const covers=(a,b)=>a.left<=b.left&&a.top<=b.top&&a.right>=b.right&&a.bottom>=b.bottom;
  const box=(left,top,right,bottom)=>({left,top,right,bottom,width:right-left,height:bottom-top});

  function wave(surface,{visible,sourceAt,buttons,canvasClass,underfill,suspend=()=>false}){
    const listeners=new AbortController(),signal=listeners.signal;
    let canvas,context,source,output,result,normalX,normalY,sampleRect,blocked=false;
    let frame=null,timer=null,previous=0,force=0,pressed=null,hovered=false,point=null,deferrals=0;
    const allowed=()=>!blocked&&effectAllowed()&&visible();

    function invalidate(){
      clearTimeout(timer);
      if(frame!==null)cancelAnimationFrame(frame);
      frame=null;previous=0;source=null;force=0;deferrals=0;
      surface.removeAttribute('data-liquid-phase');
      if(allowed())timer=setTimeout(sample,120);
      else{pressed=null;hovered=false;point=null;}
    }
    function copyDrawable(item,rect,w,h){
      const {drawable,r,sourceWidth,sourceHeight}=item;
      const left=Math.max(rect.left,r.left),top=Math.max(rect.top,r.top);
      const width=Math.min(rect.right,r.right)-left,height=Math.min(rect.bottom,r.bottom)-top;
      if(width<=0||height<=0)return;
      const sx=sourceWidth/r.width,sy=sourceHeight/r.height,dx=w/rect.width,dy=h/rect.height;
      context.drawImage(drawable,(left-r.left)*sx,(top-r.top)*sy,width*sx,height*sy,
        (left-rect.left)*dx,(top-rect.top)*dy,width*dx,height*dy);
    }
    function rim(w,h,rx,ry,radius){
      normalX=new Float32Array(w*h);normalY=new Float32Array(w*h);
      // Signed distance to a rounded rectangle gives the bevel depth and normal.
      const cx=w*rx/2,cy=h*ry/2;
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        const dx=(x+.5)*rx-cx,dy=(y+.5)*ry-cy;
        const qx=Math.abs(dx)-cx+radius,qy=Math.abs(dy)-cy+radius;
        const ex=Math.max(0,qx),ey=Math.max(0,qy),edge=Math.hypot(ex,ey);
        const depth=Math.max(0,radius-edge-Math.min(0,Math.max(qx,qy)));
        const curve=10*Math.max(0,1-depth/18)**2;
        const nx=edge?ex/edge:qx>=qy?1:0,ny=edge?ey/edge:qy>qx?1:0,i=y*w+x;
        normalX[i]=Math.sign(dx)*nx*curve/rx;normalY[i]=Math.sign(dy)*ny*curve/ry;
      }
    }
    function sample(){
      if(!allowed())return;
      if(suspend()){if(++deferrals<=10)timer=setTimeout(sample,140);return;}
      if(surface.scrollHeight>surface.clientHeight+1||surface.scrollWidth>surface.clientWidth+1)return;
      const outer=surface.getBoundingClientRect(),style=getComputedStyle(surface);
      const border=parseFloat(style.borderLeftWidth);
      const rect=box(outer.left+border,outer.top+parseFloat(style.borderTopWidth),
        outer.right-parseFloat(style.borderRightWidth),outer.bottom-parseFloat(style.borderBottomWidth));
      if(rect.width<=0||rect.height<=0)return;
      try{
        const items=sourceAt(rect);
        if(!items?.length)return;
        if(!canvas){
          canvas=document.createElement('canvas');
          canvas.className=canvasClass;canvas.setAttribute('aria-hidden','true');
          context=canvas.getContext('2d',{willReadFrequently:true});
          if(!context)throw Error('Canvas unavailable');
          surface.prepend(canvas);
        }
        const dpr=Math.min(devicePixelRatio||1,1.25,Math.sqrt(65536/(rect.width*rect.height)));
        const width=Math.max(1,Math.round(rect.width*dpr)),height=Math.max(1,Math.round(rect.height*dpr));
        if(canvas.width!==width)canvas.width=width;
        if(canvas.height!==height)canvas.height=height;
        const rx=rect.width/width,ry=rect.height/height;
        context.clearRect(0,0,width,height);
        if(underfill){context.fillStyle=underfill;context.fillRect(0,0,width,height);}
        for(const item of items)copyDrawable(item,rect,width,height);
        source=new Uint32Array(context.getImageData(0,0,width,height).data.buffer);
        result=context.createImageData(width,height);output=new Uint32Array(result.data.buffer);
        rim(width,height,rx,ry,Math.min(parseFloat(style.borderTopLeftRadius)-border,rect.height/2,rect.width/2));
        sampleRect={left:rect.left,top:rect.top,rx,ry};
        queue();
      }catch{blocked=true;invalidate();}
    }
    function queue(){if(source&&frame===null)frame=requestAnimationFrame(paint);}
    function paint(time){
      frame=null;
      if(!source||!allowed())return;
      const goal=pressed!==null ? 1 : (hovered ? .34 : 0);
      const dt=previous?Math.min(45,time-previous):16;
      force+=(goal-force)*(1-Math.exp(-dt/(goal>force?38:56)));
      if(Math.abs(goal-force)<.012)force=goal;
      previous=time;
      const w=canvas.width,h=canvas.height,{left,top,rx,ry}=sampleRect;
      const px=point?(point.x-left)/rx:w/2,py=point?(point.y-top)/ry:h/2;
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        const i=y*w+x;let warp=0;
        if(force){
          const a=(x-px)*rx,b=(y-py)*ry;
          // The optical centre follows contact; at press the face bows inward.
          warp=2.20*force*Math.max(0,1-(a*a+b*b)/(81*81))**3;
        }
        const ix=Math.max(0,Math.min(w-1,Math.round(x-normalX[i]*(1+warp*.75)-(x-px)*warp)));
        const iy=Math.max(0,Math.min(h-1,Math.round(y-normalY[i]*(1+warp*.75)-(y-py)*warp)));
        output[i]=source[iy*w+ix];
      }
      context.putImageData(result,0,0);
      const phase=pressed!==null?'press':force!==goal&&force>goal?'release':hovered?'hover':'rest';
      if(surface.dataset.liquidPhase!==phase)surface.dataset.liquidPhase=phase;
      if(force!==goal)queue();else previous=0;
    }
    const action=e=>e.target?.closest?.(buttons);
    const setPoint=e=>{point={x:e.clientX,y:e.clientY};};
    surface.addEventListener('pointermove',e=>{
      if(e.pointerType==='touch'||pressed!==null||!allowed())return;
      hovered=!!action(e);setPoint(e);queue();
    },{passive:true,signal});
    surface.addEventListener('pointerleave',()=>{hovered=false;queue();},{signal});
    surface.addEventListener('pointerdown',e=>{
      if(e.button!==0||!e.isPrimary||!action(e)||!allowed())return;
      pressed=e.pointerId;setPoint(e);queue();
    },{passive:true,signal});
    function release(e){
      if(e.pointerId!==pressed)return;
      pressed=null;
      hovered=e.type==='pointerup'&&e.pointerType!=='touch'&&surface.contains(action(e));
      queue();
    }
    addEventListener('pointerup',release,{capture:true,passive:true,signal});
    addEventListener('pointercancel',release,{capture:true,passive:true,signal});
    return {invalidate,dispose(){blocked=true;invalidate();listeners.abort();canvas?.remove();}};
  }
  const ownedImage=im=>{
    try{const url=new URL(im.currentSrc||im.src,location.href);return url.origin===location.origin;}
    catch{return false;}
  };
  const copyImage=im=>({drawable:im,r:im.getBoundingClientRect(),sourceWidth:im.naturalWidth,sourceHeight:im.naturalHeight});
  if(plate&&track){
    const viewer=wave(plate,{
      visible:()=>!view.inert&&!plate.inert&&V.open&&
        !['chrome-off','redraw','viewer-closing','reference-preview'].some(c=>view.classList.contains(c)),
      suspend:()=>V.motion||StudioZoom.isInteracting()||track.getAnimations?.().some(a=>a.playState==='running'),
      buttons:'.v-act:not(:disabled)',canvasClass:'v-liquid-sample',underfill:'#101715',
      sourceAt:rect=>{
        const slide=track.querySelector('.slide[data-o="0"]'),image=slide?.querySelector('img');
        if(!image?.naturalWidth||!image.complete||!ownedImage(image))return;
        const preview=copyImage(image);
        if(!covers(preview.r,rect))return;
        return [preview,...[...slide.querySelectorAll('.native-tiles img')].filter(im=>im.complete&&im.naturalWidth&&ownedImage(im)).map(copyImage)];
      }
    });
    const observer=new MutationObserver(viewer.invalidate);
    observer.observe(root,{attributes:true,attributeFilter:['class','data-material','data-material-layer']});
    observer.observe(view,{attributes:true,attributeFilter:['class','inert']});
    observer.observe(track,{attributes:true,attributeFilter:['src','style','data-o'],subtree:true,childList:true});
    if(typeof ResizeObserver==='function')new ResizeObserver(viewer.invalidate).observe(plate);
    track.addEventListener('load',viewer.invalidate,true);
    document.addEventListener('visibilitychange',viewer.invalidate);
    addEventListener('resize',viewer.invalidate);
    for(const query of constraints){if(query.addEventListener)query.addEventListener('change',viewer.invalidate);else query.addListener?.(viewer.invalidate);}
    viewer.invalidate();
  }

})();
