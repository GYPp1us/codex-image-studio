"use strict";
// The bevel changes transmission at the perimeter. The DOM stays sharp and interactive.
globalThis.StudioCardRim = (() => {
  const clamp=(x,a,b)=>Math.min(Math.max(x,a),b);
  const mix=(a,b,t)=>a+(b-a)*t;
  const steps=127;
  const optics=new Float32Array((steps+1)*2);
  for(let i=0;i<=steps;i++){
    const depth=i/steps;
    // A convex bevel, air → glass (n≈1.47). The virtual depth is in CSS pixels.
    const incidence=Math.atan(2.15*(1-depth)**1.4);
    const travel=Math.tan(incidence-Math.asin(Math.sin(incidence)/1.47));
    const t=clamp((depth-.40)/.60,0,1);
    optics[i*2]=travel;optics[i*2+1]=1-t*t*(3-2*t);
  }
  function radii(values,w,h){
    const [a,b,c,d]=values;
    const k=Math.min(1,w/(a+b||1),w/(c+d||1),h/(a+d||1),h/(b+c||1));
    return values.map(r=>r*k);
  }
  function cover(w,h,im){
    const scale=Math.max(w/im.width,h/im.height);
    return {inverse:1/scale,x:(w-im.width*scale)/2,y:(h-im.height*scale)/2};
  }
  function rgba(value,fallback){
    const bits=value.match(/[.\d]+/g);
    return bits?.length>=3?bits.slice(0,4).map(Number):fallback;
  }
  function raster(image,canvas,k,crop,veil,tone,card,moving,dirty,fast){
    const {x,y,w,h,cuts,round,bevel,reach,start}=card;
    const [tl,tr,br,bl]=round,left=Math.max(dirty.left,Math.floor(cuts.left*k)),right=Math.min(dirty.right,Math.ceil(cuts.right*k));
    const top=Math.max(dirty.top,Math.floor(cuts.top*k)),bottom=Math.min(dirty.bottom,Math.ceil(cuts.bottom*k));
    const maxRadius=Math.max(...round), centerX=w*.5,centerY=h*.5;
    const src=image.data,dst=canvas.data,tw=image.width,th=image.height,noVeil=1-(veil[3]??1);
    const colorMix=[0,1,2].map(i=>veil[i]*(1-noVeil)*.88+tone[i]*.12);
    const strength={hover:.22,action:.40,blank:.63,stretch:.90,return:.12}[moving?.type]||0;
    const sample=(i00,i01,i10,i11,c,fx,fy)=>mix(mix(src[i00+c],src[i01+c],fx),mix(src[i10+c],src[i11+c],fx),fy);
    for(let row=top;row<bottom;row++){
      const worldY=(row+.5)/k,py=worldY-y;
      if(worldY<cuts.top||worldY>=cuts.bottom||py<=0||py>=h)continue;
      const onBottom=py>centerY, radiusLeft=onBottom?bl:tl,radiusRight=onBottom?br:tr;
      const nySize=(onBottom?h-py:py);
      const edgeRow=nySize<bevel;
      const leftStop=Math.ceil((x+Math.max(bevel,nySize<maxRadius?radiusLeft:0)+1)*k);
      const rightStart=Math.floor((x+w-Math.max(bevel,nySize<maxRadius?radiusRight:0)-1)*k);
      for(let col=left;col<right;col++){
        // Skip the legible core. Its texture is the browser's ordinary translucent card fill.
        if(!edgeRow&&col>=leftStop&&col<rightStart){col=rightStart-1;continue;}
        const worldX=(col+.5)/k,px=worldX-x;
        if(worldX<cuts.left||worldX>=cuts.right||px<=0||px>=w)continue;
        const onRight=px>centerX,r=onRight?radiusRight:radiusLeft, nxSize=onRight?w-px:px;
        let depth,nx=0,ny=0;
        if(r>0&&nxSize<r&&nySize<r){
          const sx=r-nxSize,sy=r-nySize,len=Math.sqrt(sx*sx+sy*sy);
          depth=r-len;nx=(onRight?1:-1)*sx/len;ny=(onBottom?1:-1)*sy/len;
        }else if(nxSize<nySize){depth=nxSize;nx=onRight?1:-1;}
        else{depth=nySize;ny=onBottom?1:-1;}
        if(depth<=start-.3||depth>=bevel)continue;
        const frac=clamp(depth/bevel,0,1);
        const lookup=Math.round(frac*steps)*2;
        const du=moving?px/w-moving.u:0,dv=moving?py/h-moving.v:0;
        const near=moving?clamp(1-Math.sqrt(du*du+dv*dv),0,1):0;
        const deflection=optics[lookup]*reach*(1+strength*(.32+.68*near));
        const fx=clamp((worldX-nx*deflection-crop.x)*crop.inverse-.5,0,tw-1),
              fy=clamp((worldY-ny*deflection-crop.y)*crop.inverse-.5,0,th-1);
        const at=(row*canvas.width+col)*4;
        const shine=(.21-.27*nx-.46*ny)*(1-frac)*(1-frac)*32;
        if(fast){
          const sourceAt=(Math.round(fy)*tw+Math.round(fx))*4;
          for(let c=0;c<3;c++)dst[at+c]=src[sourceAt+c]*noVeil*.88+colorMix[c]+shine;
        }else{
          const ix=Math.floor(fx),iy=Math.floor(fy),dx=fx-ix,dy=fy-iy;
          const i00=(iy*tw+ix)*4,i01=i00+(ix<tw-1?4:0),i10=i00+(iy<th-1?tw*4:0),i11=i10+i01-i00;
          for(let c=0;c<3;c++)dst[at+c]=sample(i00,i01,i10,i11,c,dx,dy)*noVeil*.88+colorMix[c]+shine;
        }
        // Keep the actual CSS border/focus stroke visible. Then soften the join into the tinted centre.
        dst[at+3]=Math.round(242*optics[lookup+1]*clamp((depth-start+.3)*k*.76,0,1));
      }
    }
  }
  function collectDirty(before,after,k,w,h){
    const rect={left:w,top:h,right:0,bottom:0};
    function merge(r){
      rect.left=Math.max(0,Math.min(rect.left,Math.floor(r.left*k)));rect.top=Math.max(0,Math.min(rect.top,Math.floor(r.top*k)));
      rect.right=Math.min(w,Math.max(rect.right,Math.ceil(r.right*k)));rect.bottom=Math.min(h,Math.max(rect.bottom,Math.ceil(r.bottom*k)));
    }
    for(const [el,old] of before)if(!after.has(el))merge(old.g.cuts);
    for(const [el,next] of after){
      const old=before.get(el);
      if(old?.key===next.key)continue;
      merge(next.g.cuts);if(old)merge(old.g.cuts);
    }
    return rect.right>rect.left&&rect.bottom>rect.top?rect:null;
  }
  function create(app){
    const root=document.documentElement,mode=matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
    const tracked=new Set(),visible=new Set();
    const selector='[data-card-plane]', clipOverflow=/^(auto|scroll|hidden|clip)$/;
    let frame=0,output,ctx,texture,rgbaFrame,signature='',motion=null,until=0,failed=false;
    let previous=new Map(),scrollUntil=0,scrollTimer=0,scrollScale=.72;
    const schedule=()=>{if(!frame&&!document.hidden)frame=requestAnimationFrame(paint);};
    const io=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
      for(const e of entries){if(!tracked.has(e.target))continue;if(e.isIntersecting)visible.add(e.target);else visible.delete(e.target);}
      schedule();
    }):null;
    const ro=typeof ResizeObserver==='function'?new ResizeObserver(schedule):null;
    ro?.observe(app);
    function observe(el){
      if(tracked.has(el))return;
      tracked.add(el);visible.add(el);io?.observe(el);ro?.observe(el);schedule();
    }
    function sync(){
      for(const el of tracked)if(!el.isConnected||!app.contains(el)){
        tracked.delete(el);visible.delete(el);io?.unobserve(el);ro?.unobserve(el);
      }
      schedule();
    }
    function hide(){
      output?.removeAttribute('data-drawn');
      // Release the shared backing store on explicit opt-out / blocked visibility.
      if(output&&output.width>1){output.width=1;output.height=1;}
      rgbaFrame=null;texture=null;signature='';previous.clear();
    }
    function findSurface(){
      const layer=root.dataset.materialLayer||'page';
      if(layer==='page')return [app,app.querySelector('#page')];
      if(layer==='screen'){const s=app.querySelector('#screens>.screen:last-child');if(s)return [s,s];}
      return [null,null];
    }
    function geometry(el,holder,view,clipCache){
      const r=el.getBoundingClientRect(), width=r.width,height=r.height;
      if(width<12||height<18||r.bottom<=view.top||r.top>=view.bottom||r.right<=view.left||r.left>=view.right)return null;
      const left=r.left-view.left, top=r.top-view.top;
      const cuts={left:Math.max(left,0),top:Math.max(top,0),right:Math.min(r.right,view.right)-view.left,bottom:Math.min(r.bottom,view.bottom)-view.top};
      // Mirror actual scrollport clipping. Edges outside an ancestor's visible slice must not leak.
      for(let p=el.parentElement;p&&p!==holder;p=p.parentElement){
        if(!clipCache.has(p)){
          const style=getComputedStyle(p),cx=clipOverflow.test(style.overflowX),cy=clipOverflow.test(style.overflowY);
          const r=cx||cy?p.getBoundingClientRect():null;
          const x=r?r.left+p.clientLeft-view.left:0,y=r?r.top+p.clientTop-view.top:0;
          clipCache.set(p,{cx,cy,x,y,w:cx?p.clientWidth:0,h:cy?p.clientHeight:0});
        }
        const {cx,cy,x,y,w,h}=clipCache.get(p);
        if(cx){cuts.left=Math.max(cuts.left,x);cuts.right=Math.min(cuts.right,x+w);}
        if(cy){cuts.top=Math.max(cuts.top,y);cuts.bottom=Math.min(cuts.bottom,y+h);}
        if(cuts.right<=cuts.left||cuts.bottom<=cuts.top)return null;
      }
      const style=getComputedStyle(el);
      if(style.visibility!=='visible')return null;
      const round=radii([style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomRightRadius,style.borderBottomLeftRadius].map(v=>parseFloat(v)||0),width,height);
      const work=el.dataset.cardPlane==='work';
      const bevel=Math.min(work?24:17,height*.26,width*.21),reach=work?37:30;
      const start=style.outlineStyle!=='none'&&parseFloat(style.outlineOffset)<0?2.8:1.35;
      return {x:left,y:top,w:width,h:height,round,cuts,bevel,reach,start};
    }
    function paint(now){
      frame=0;
      if(root.dataset.material!=='glass'||!root.dataset.cardWall||document.hidden||mode.matches||failed){hide();return;}
      const [holder,scope]=findSurface();if(!scope){hide();return;}
      const im=globalThis.StudioCardWallpaper?.source();
      const view=holder.getBoundingClientRect(),w=view.width,h=view.height;
      if(!im||!w||!h){hide();return;}
      if(!output){
        output=document.createElement('canvas');output.className='card-optics';output.setAttribute('aria-hidden','true');output.setAttribute('role','presentation');
        try{ctx=output.getContext('2d');}catch{}
        if(!ctx){failed=true;return;}
      }
      if(output.parentElement!==holder)holder.append(output);
      const list=new Map(),clipCache=new Map();
      for(const el of visible)if(scope.contains(el)&&el.matches(selector)){
        const g=geometry(el,holder,view,clipCache);if(!g)continue;
        const moving=el===motion?.card?motion:null;
        const key=[g.x,g.y,g.w,g.h,g.cuts.top,g.cuts.bottom,g.cuts.left,g.cuts.right,...g.round,g.start,g.bevel,g.reach]
          .map(value=>Math.round(value*16)).join()+ (moving?':'+moving.type+':'+Math.round(256*moving.u)+':'+Math.round(256*moving.v):'');
        list.set(el,{g,moving,key});
      }
      if(!list.size){hide();return;}
      // Never allocate a HiDPI frame per card. Lower only the optical layer during native panning,
      // then give stationary bevels their full sampling resolution again.
      const fast=now<scrollUntil;
      if(fast){
        let area=0;
        for(const {g} of list.values()){
          const cw=g.cuts.right-g.cuts.left,ch=g.cuts.bottom-g.cuts.top;
          area+=Math.min(cw*ch,2*(cw+ch)*(g.bevel+4));
        }
        // In a dense folder, spend the same approximate rim-pixel budget as a few large cards.
        // Don't oscillate buffer sizes as a row enters and leaves during a single scroll.
        const budget=Math.sqrt(46_000/Math.max(1,area));
        scrollScale=Math.min(scrollScale,Math.max(.34,Math.floor(budget/.04)*.04));
      }
      const k=Math.min(devicePixelRatio||1,fast ? scrollScale : 1.35,Math.sqrt(1_000_000/(w*h)));
      const aw=Math.max(1,Math.floor(w*k)),ah=Math.max(1,Math.floor(h*k)),theme=getComputedStyle(root);
      const veil=theme.getPropertyValue('--card-veil').trim(),tone=theme.getPropertyValue('--card-tone').trim();
      const key=[w,h,aw,ah,veil,tone,root.dataset.materialLayer,fast].join();
      const full=key!==signature||texture!==im||!rgbaFrame;
      const dirty=full?{left:0,top:0,right:aw,bottom:ah}:collectDirty(previous,list,k,aw,ah);
      if(dirty){
        texture=im;signature=key;
        if(output.width!==aw||output.height!==ah||!rgbaFrame){
          output.width=aw;output.height=ah;rgbaFrame=ctx.createImageData(aw,ah);
        }else if(full)rgbaFrame.data.fill(0);
        else for(let row=dirty.top;row<dirty.bottom;row++)
          rgbaFrame.data.fill(0,(row*aw+dirty.left)*4,(row*aw+dirty.right)*4);
        const crop=cover(w,h,im),over=rgba(veil,[239,246,241,.32]),paper=rgba(tone,[247,250,247]);
        for(const {g,moving} of list.values())raster(im,rgbaFrame,k,crop,over,paper,g,moving,dirty,fast);
        ctx.putImageData(rgbaFrame,0,0,dirty.left,dirty.top,dirty.right-dirty.left,dirty.bottom-dirty.top);
        output.dataset.drawn=list.has(motion?.card)?motion.type:'idle';
        output.dataset.rimCount=String(list.size);
      }
      previous=list;
      if(now<until)schedule();
    }
    function pose(next,settle=130){
      motion=next;until=performance.now()+settle;schedule();
    }
    document.addEventListener('scroll',event=>{
      // Inner prompt, panel, and log scrollers do not move their own perimeter.
      if(event?.target?.closest?.(selector))return;
      // When a card is stationary, finish after the last real scroll event rather than polling.
      const now=performance.now();if(now>=scrollUntil)scrollScale=.72;
      scrollUntil=now+150;clearTimeout(scrollTimer);
      scrollTimer=setTimeout(schedule,160);schedule();
    },{capture:true,passive:true});
    document.addEventListener('visibilitychange',()=>{if(document.hidden)hide();else schedule();});
    addEventListener('resize',schedule,{passive:true});mode.addEventListener?.('change',schedule);
    const visual=globalThis.visualViewport;visual?.addEventListener('resize',schedule,{passive:true});
    new MutationObserver(schedule).observe(root,{attributes:true,attributeFilter:['data-material','data-material-layer','data-theme','data-card-wall','class']});
    return {observe,sync,pose};
  }
  return {create,cover,radii};
})();
