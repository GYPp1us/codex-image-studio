"use strict";
// One optical indicator for the visible, explicitly opted-in exclusive group.
// Only owned glyphs and the visible control's backing are sampleable; the DOM and foreground are not.
const StudioGlassChoice=(()=>{
  const root=document.documentElement;
  if(!root.hasAttribute('data-material')||typeof matchMedia!=='function'||
    typeof MutationObserver!=='function'||typeof AbortController!=='function')return null;
  const page=document.querySelector('#page'),workspace=document.querySelector('#app'),nav=document.querySelector('#tabbar');
  if(!page||!workspace||!nav)return null;
  const dock=document.querySelector('#main-choice'),rail=matchMedia('(min-width:600px) and (min-aspect-ratio:4/3)');
  let pressing=null;
  const groupSelector='[data-glass-choice]';
  const queries=['(prefers-reduced-motion: reduce)','(prefers-reduced-transparency: reduce)',
    '(prefers-contrast: more)','(forced-colors: active)'].map(query=>matchMedia(query));
  const allowed=()=>root.dataset.material==='glass'&&!document.hidden&&!root.classList.contains('rm')&&!page.inert&&
    (!root.dataset.materialLayer||root.dataset.materialLayer==='page')&&!queries.some(query=>query.matches);
  const buttonList=group=>Array.from(group.children).filter(node=>node.matches('button'));
  const clamp=(value,low,high)=>Math.min(Math.max(value,low),high);
  const mix=(a,b,t)=>a+(b-a)*t;
  const variables=['base','ink','on','on-ink','lift','rim','shine'];
  const fields=['x','y','width','height','lift'];
  const round=(c,x,y,w,h,r)=>{
    r=Math.min(r,w/2,h/2);
    c.moveTo(x+r,y);c.arcTo(x+w,y,x+w,y+h,r);c.arcTo(x+w,y+h,x,y+h,r);
    c.arcTo(x,y+h,x,y,r);c.arcTo(x,y,x+w,y,r);c.closePath();
  };
  function spring(start){
    return {value:{...start},speed:{x:0,y:0,width:0,height:0,lift:0}};
  }
  function stepSpring(model,target,seconds){
    const rate=21,damping=1.74*rate,steps=Math.max(1,Math.ceil(seconds/.0075)),dt=seconds/steps;
    for(let i=0;i<steps;i++)for(const field of fields){
      const a=rate*rate*(target[field]-model.value[field])-damping*model.speed[field];
      model.speed[field]+=a*dt;model.value[field]+=model.speed[field]*dt;
    }
    return fields.every(field=>Math.abs(target[field]-model.value[field])<(field==='lift'?.004:.14)&&
      Math.abs(model.speed[field])<(field==='lift'?.028:.8));
  }
  function canvas(className){
    const c=document.createElement('canvas');c.className=className;c.setAttribute('aria-hidden','true');return c;
  }
  function relative(rect,bounds,sx,sy){
    return {x:(rect.left-bounds.left)/sx,y:(rect.top-bounds.top)/sy,w:rect.width/sx,h:rect.height/sy};
  }
  function fontRun(element,bounds,sx,sy){
    const text=element?.textContent;
    if(!text)return null;
    const r=relative(element.getBoundingClientRect(),bounds,sx,sy),s=getComputedStyle(element);
    if(!r.w||!r.h||s.direction!=='ltr'||s.writingMode!=='horizontal-tb')throw Error('Label cannot be sampled');
    return {text,...r,font:`${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`};
  }
  function iconRun(svg,bounds,sx,sy){
    const r=relative(svg.getBoundingClientRect(),bounds,sx,sy);
    if(!r.w||!r.h)return null; // Decorative icon intentionally hidden in very tight layouts.
    const view=svg.viewBox.baseVal;
    if(view.x!==0||view.y!==0||view.width!==24||view.height!==24)throw Error('Unexpected symbol view');
    const num=(el,key)=>Number(el.getAttribute(key)||0);
    const shapes=Array.from(svg.children).map(el=>{
      const name=el.localName;
      if(!['path','rect','circle'].includes(name)||el.hasAttribute('transform')||el.childElementCount)throw Error('Unexpected symbol');
      const shape=name==='path'?new Path2D(el.getAttribute('d')||''):new Path2D();
      if(name==='rect')round(shape,num(el,'x'),num(el,'y'),num(el,'width'),num(el,'height'),num(el,'rx'));
      if(name==='circle')shape.arc(num(el,'cx'),num(el,'cy'),num(el,'r'),0,Math.PI*2);
      return {shape,line:num(el,'stroke-width')||num(svg,'stroke-width'),
        fill:el.getAttribute('fill')==='currentColor',stroke:el.getAttribute('stroke')!=='none'};
    });
    return {...r,shapes};
  }
  function paletteFor(element){
    const style=getComputedStyle(element),colors={};
    for(const key of variables){
      const hex=style.getPropertyValue('--g-choice-'+key).trim();
      if(!/^#[0-9a-f]{6}$/i.test(hex))throw Error('Unsupported optical palette');
      colors[key]={css:hex,rgb:[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16))};
    }
    return colors;
  }
  // CSS owns the repose geometry, for both native and optical states.
  function curve(style,w,h){
    const value=style.borderTopLeftRadius;
    const limit=Math.min(w,h)/2;
    return value?.endsWith('px')?clamp(parseFloat(value)||0,0,limit):limit;
  }
  function geometry(group,buttons){
    const rect=group.getBoundingClientRect(),style=getComputedStyle(group),
      width=parseFloat(style.width),height=parseFloat(style.height),gap=parseFloat(style.paddingTop);
    if(!width||!height||!rect.width||!rect.height||!gap)return null;
    const sx=rect.width/width,sy=rect.height/height;
    const boxes=buttons.map(button=>relative(button.getBoundingClientRect(),rect,sx,sy));
    if(boxes.some(box=>box.w<34||box.h<34))return null;
    return {rect,width,height,gap,sx,sy,boxes,
      baseRadius:curve(style,width,height),
      lensRadius:curve(getComputedStyle(buttons[0]),boxes[0].w,boxes[0].h),
      patchWidth:Math.ceil(Math.max(...boxes.map(box=>box.w))*1.55+7),
      patchHeight:Math.ceil(Math.max(...boxes.map(box=>box.h))*1.42+7)};
  }
  function opticalSurface(group){
    if(typeof Path2D!=='function')return null;
    const backing=canvas('choice-base'),lens=canvas('choice-lens'),mask=document.createElement('canvas');
    const field=backing.getContext('2d',{willReadFrequently:true}),image=lens.getContext('2d'),ink=mask.getContext('2d',{willReadFrequently:true});
    if(!field||!image||!ink)return null;
    group.prepend(backing,lens);
    let source,labels,patch,grid,colors,draws=0;
    let sourceDensity;
    function resizePatch(quality){
      const {patchWidth,patchHeight}=grid;
      const patchScale=Math.min(sourceDensity,2.15*Math.sqrt(quality),Math.sqrt(68000*quality/(patchWidth*patchHeight)));
      lens.width=Math.max(1,Math.floor(patchWidth*patchScale));lens.height=Math.max(1,Math.floor(patchHeight*patchScale));
      lens.style.width=patchWidth+'px';lens.style.height=patchHeight+'px';
      patch=image.createImageData(lens.width,lens.height);
    }
    function prepare(next,buttons,quality=1){
      grid=next;colors=paletteFor(group);
      const {width,height,boxes,rect,sx,sy,baseRadius}=grid;
      // The visible neutral layer must not change when a slow moving lens
      // drops its quality. Only the small warped patch is reallocated.
      sourceDensity=Math.min(devicePixelRatio||1,3,Math.sqrt(285000/(width*height)));
      const w=Math.floor(width*sourceDensity),h=Math.floor(height*sourceDensity);
      backing.width=mask.width=w;backing.height=mask.height=h;
      for(const ctx of [field,ink])ctx.setTransform(w/width,0,0,h/height,0,0);
      resizePatch(quality);
      field.beginPath();round(field,0,0,width,height,baseRadius);field.fillStyle=colors.base.css;field.fill();
      field.beginPath();round(field,.55,.55,width-1.1,height-1.1,Math.max(0,baseRadius-.55));
      field.lineWidth=1.1;field.strokeStyle=colors.rim.css;field.globalAlpha=.55;field.stroke();field.globalAlpha=1;
      source=field.getImageData(0,0,w,h).data;
      ink.textAlign='center';ink.textBaseline='middle';ink.fillStyle='#ffffff';ink.strokeStyle='#ffffff';
      ink.lineCap='round';ink.lineJoin='round';
      buttons.forEach((button,i)=>{
        const content=button.querySelector(':scope > .choice-ink'),svg=content?.querySelector(':scope > svg, :scope > .ti > svg'),
          label=content?.querySelector(':scope > .choice-label');
        if(!label||!svg)throw Error('Unowned or incomplete button ink');
        const symbol=iconRun(svg,rect,sx,sy);
        if(symbol){
          ink.save();ink.translate(symbol.x,symbol.y);ink.scale(symbol.w/24,symbol.h/24);
          for(const shape of symbol.shapes){
            if(shape.fill)ink.fill(shape.shape);
            if(shape.stroke){ink.lineWidth=shape.line;ink.stroke(shape.shape);}
          }
          ink.restore();
        }
        for(const el of [label,content.querySelector(':scope > em')]){
          const run=fontRun(el,rect,sx,sy);
          if(!run)continue;
          if(run.x<boxes[i].x-.5||run.x+run.w>boxes[i].x+boxes[i].w+.5)throw Error('Label clipped');
          ink.font=run.font;ink.fillText(run.text,run.x+run.w/2,run.y+run.h/2,run.w);
        }
      });
      // The visible neutral glyph layer and the lens are made from the same rendered mask.
      labels=ink.getImageData(0,0,w,h).data;
      ink.globalCompositeOperation='source-in';ink.fillStyle=colors.ink.css;ink.fillRect(0,0,width,height);
      ink.globalCompositeOperation='source-over';
      field.drawImage(mask,0,0,width,height);
    }
    function paint(pose){
      const began=performance.now();
      const {width,height,patchWidth,patchHeight}=grid,sw=backing.width,sh=backing.height;
      const sx=sw/width,sy=sh/height,w=lens.width,h=lens.height;
      const px=patchWidth/w,py=patchHeight/h,a=clamp(pose.lift,0,1);
      const limit=Math.min(pose.width,pose.height)/2;
      const rad=mix(Math.min(grid.lensRadius,limit),limit,a);
      const l=Math.round((pose.x-patchWidth/2)*sx)/sx,t=Math.round((pose.y-patchHeight/2)*sy)/sy;
      lens.style.transform=`translate(${l}px,${t}px)`;
      const surface=colors['on'].rgb,lift=colors.lift.rgb,shimmer=colors.shine.rgb,accent=colors['on-ink'].rgb;
      const output=patch.data;
      function at(x,y){
        if(x<0||y<0||x>=width||y>=height)return -1;
        return (Math.min(sh-1,Math.floor(y*sy))*sw+Math.min(sw-1,Math.floor(x*sx)))*4;
      }
      for(let iy=0;iy<h;iy++)for(let ix=0;ix<w;ix++){
        const i=(iy*w+ix)*4,x=l+(ix+.5)*px,y=t+(iy+.5)*py,dx=x-pose.x,dy=y-pose.y;
        const qx=Math.abs(dx)-pose.width/2+rad,qy=Math.abs(dy)-pose.height/2+rad;
        const ex=Math.max(qx,0),ey=Math.max(qy,0),norm=Math.sqrt(ex*ex+ey*ey),dist=norm+Math.min(Math.max(qx,qy),0)-rad;
        if(dist>.5){output[i+3]=0;continue;}
        const nx=Math.sign(dx)*(norm?ex/norm:qx>qy?1:0),ny=Math.sign(dy)*(norm?ey/norm:qy>=qx?1:0);
        // The belly magnifies; the turning bevel also pulls the neighboring
        // glyph in from just beyond the edge instead of simply erasing it.
        const bevel=13*a*Math.min(1,pose.width/150)*Math.max(0,1+dist/19)**2;
        const u=x-dx*.086*a+nx*bevel,v=y-dy*.105*a+ny*bevel;
        const sourceAt=at(u,v),cover=sourceAt<0?0:labels[sourceAt+3]/255;
        const edge=Math.max(0,1+dist/2.2),reflected=edge*(.05+a*(.42-.18*ny-.10*nx));
        const fringing=edge*a*.48;
        const red=fringing?at(u+nx*fringing,v+ny*fringing):sourceAt,blue=fringing?at(u-nx*fringing,v-ny*fringing):sourceAt;
        for(let channel=0;channel<3;channel++){
          const sample=channel===0?red:channel===2?blue:sourceAt;
          const substrate=sample>=0&&source[sample+3]>15?source[sample+channel]:lift[channel];
          const tone=mix(mix(surface[channel],lift[channel],a),substrate,.52*a);
          const lit=mix(tone,shimmer[channel],reflected);
          output[i+channel]=mix(lit,accent[channel],cover);
        }
        output[i+3]=Math.round(255*clamp(.5-dist,0,1));
      }
      image.putImageData(patch,0,0);draws++;return performance.now()-began;
    }
    function dispose(){backing.remove();lens.remove();}
    return {prepare,resizePatch,paint,dispose,info:()=>({draws,source:[backing.width,backing.height],lens:[lens.width,lens.height]})};
  }
  function controller(group){
    const buttons=buttonList(group),scroll=group.closest('.scroll'),isNav=group===dock;
    const isCurrent=button=>isNav?button.getAttribute('aria-current')==='page':button.classList.contains('on');
    const usable=()=>allowed()&&group.isConnected&&!group.closest('[hidden],[inert]')&&
      (!isNav||(!rail.matches&&!nav.hidden&&!workspace.classList.contains('typing')));
    let asset,grid,model,target,gesture,blocked,frame=0,refreshFrame=0,last=0,committed=0,phase='rest',failed=false;
    let quality=1,slowStreak=0,maxPaintMs=0,retireAfterRelease=false;
    function setPhase(value){phase=value;group.dataset.choicePhase=value;}
    function resting(index=committed){
      const b=grid.boxes[index];return {x:b.x+b.w/2,y:b.y+b.h/2,width:b.w,height:b.h,lift:0};
    }
    function nearest(x){
      return grid.boxes.reduce((best,b,i,all)=>Math.abs(x-b.x-b.w/2)<Math.abs(x-all[best].x-all[best].w/2)?i:best,0);
    }
    function local(e){
      const r=group.getBoundingClientRect();return {x:(e.clientX-r.left)/grid.sx,y:(e.clientY-r.top)/grid.sy};
    }
    function inDrop(point){
      return point.x>=-10&&point.x<=grid.width+10&&point.y>=-12&&point.y<=grid.height+12;
    }
    function lifted(time){
      const b=grid.boxes[gesture.index],v=gesture.v*Math.exp(-Math.max(0,time-gesture.moved)/110);
      const stretch=clamp(Math.abs(v)/5400+Math.abs(gesture.x-model.value.x)/460,0,.20);
      const width=b.w*(1.34+stretch),height=b.h*(1.37-.22*stretch);
      const box=group.getBoundingClientRect(),outer=workspace.getBoundingClientRect(),view=scroll?.getBoundingClientRect()||outer;
      const lowX=(Math.max(view.left,outer.left)-box.left)/grid.sx+2+width/2;
      const highX=(Math.min(view.right,outer.right)-box.left)/grid.sx-2-width/2;
      const lowY=(Math.max(view.top,outer.top)-box.top)/grid.sy+2+height/2;
      const highY=(Math.min(view.bottom,outer.bottom)-box.top)/grid.sy-2-height/2;
      return {x:clamp(gesture.x+clamp(v/230,-7,7),Math.min(lowX,highX),Math.max(lowX,highX)),
        y:clamp(grid.height/2-1.8,Math.min(lowY,highY),Math.max(lowY,highY)),width,height,lift:1};
    }
    function stopDrawing(){
      if(frame)cancelAnimationFrame(frame);frame=0;last=0;
    }
    function stopOptics(){
      cancel();stopDrawing();asset?.dispose();asset=null;grid=null;model=null;
      setPhase('rest');delete group.dataset.choiceOptics;
    }
    function queue(){if(!frame&&asset&&model)frame=requestAnimationFrame(animate);}
    function animate(time){
      frame=0;
      if(!usable()){stopOptics();return;}
      if(gesture)target=lifted(time);
      const settled=stepSpring(model,target,last?clamp((time-last)/1000,.002,.036):1/60);
      last=time;
      if(settled&&!gesture){
        if(retireAfterRelease){failed=true;stopOptics();return;}
        model=spring(target);last=0;setPhase('rest');
      }
      const paintMs=asset.paint(model.value);maxPaintMs=Math.max(maxPaintMs,paintMs);
      // A sustained expensive optical pass reduces quality without moving the lens.
      // On a still-slow device the correct native selected state wins over the effect.
      slowStreak=paintMs>(quality<1?17:10)?slowStreak+1:0;
      if(slowStreak>=(quality<1?8:5)){
        slowStreak=0;
        if(quality<1)retireAfterRelease=true;
        else{
          quality=.5;
          try{asset.resizePatch(quality);asset.paint(model.value);}
          catch{failed=true;stopOptics();return;}
        }
      }
      if(!settled||(gesture&&Math.abs(gesture.v)*Math.exp(-(time-gesture.moved)/110)>1))queue();
    }
    function update(){
      refreshFrame=0;
      const index=buttons.findIndex(isCurrent);
      if(index>=0)committed=index;
      if(failed||!usable()||index<0||buttons.some(button=>button.disabled)){
        if(asset)stopOptics();return;
      }
      try{
        const next=geometry(group,buttons);
        if(!next){if(asset)stopOptics();return;}
        const resized=grid&&(Math.abs(grid.width-next.width)>.1||Math.abs(grid.height-next.height)>.1||
          grid.boxes.some((b,i)=>Math.abs(b.w-next.boxes[i].w)>.1));
        if(resized&&gesture)cancel();
        asset ||= opticalSurface(group);
        if(!asset){failed=true;return;}
        grid=next;asset.prepare(grid,buttons,quality);
        const nextPose=resting();
        if(!model||resized){model=spring(nextPose);target=nextPose;setPhase('rest');}
        else if(!gesture&&nextPose.x!==target.x){target=nextPose;setPhase('settle');queue();}
        asset.paint(model.value);group.dataset.choiceOptics='1';
      }catch{
        // An unavailable canvas, font or unsupported glyph must leave the real buttons visible.
        failed=true;stopOptics();
      }
    }
    function invalidate(){if(!refreshFrame)refreshFrame=requestAnimationFrame(update);}
    function pointerDown(e){
      if(!e.isPrimary||e.button!==0)return;
      blocked=null;
      const start=buttons.indexOf(e.target.closest('button'));
      if(!asset||!model||!usable()||gesture||pressing||start<0||buttons[start].disabled)return;
      const p=local(e);
      gesture={id:e.pointerId,button:buttons[start],index:start,x:p.x,startX:p.x,startY:p.y,
        moved:performance.now(),type:e.pointerType,v:0,drag:false};
      pressing=group;setPhase('hold');queue();
    }
    function pointerMove(e){
      if(gesture?.id!==e.pointerId)return;
      const p=local(e),t=performance.now(),dx=p.x-gesture.startX,dy=p.y-gesture.startY;
      if(!gesture.drag&&Math.abs(dy)>8&&Math.abs(dy)>Math.abs(dx)*1.1){cancel();return;}
      if(!gesture.drag&&Math.abs(dx)>7&&Math.abs(dx)>Math.abs(dy)*1.12){
        gesture.drag=true;setPhase('drag');
        try{gesture.button.setPointerCapture(e.pointerId);}catch{}
      }
      gesture.v=clamp((p.x-gesture.x)*1000/Math.max(7,t-gesture.moved),-2100,2100);
      gesture.moved=t;gesture.x=p.x;
      if(gesture.drag)gesture.index=nearest(p.x);
      queue();
    }
    function release(e){
      if(gesture?.id!==e.pointerId)return;
      // Capture and the last frame are not authorization to commit: a modal,
      // resize or preference change may have happened in this same event turn.
      const visible=group.getBoundingClientRect();
      if(!usable()||!grid||Math.abs(visible.width-grid.rect.width)>.5||
        Math.abs(visible.height-grid.rect.height)>.5){cancel();return;}
      const p=local(e),drag=gesture.drag,touch=gesture.type==='touch';
      const choice=drag?buttons[nearest(p.x)]:gesture.button;
      const hit=visible&&choice.getBoundingClientRect();
      const valid=inDrop(p)&&(drag||!touch||(e.clientX>=hit.left&&e.clientX<=hit.right&&
        e.clientY>=hit.top&&e.clientY<=hit.bottom));
      finish(!valid||drag||touch);
      // Preserve mouse's normal click. In touch browsers, explicitly handle a
      // valid release: giving up implicit capture can suppress the UA's click.
      // A later trusted compatibility click is suppressed; keyboard remains native.
      if(valid&&(drag||touch)&&!choice.disabled&&usable()&&group.contains(choice)&&(!drag||!isCurrent(choice))){
        if(drag)choice.focus({preventScroll:true});
        choice.click();
      }
    }
    function finish(swallow){
      if(!gesture)return;
      const {id,button}=gesture;gesture=null;if(pressing===group)pressing=null;
      if(swallow)blocked={until:performance.now()+600,id};
      try{if(button.hasPointerCapture(id))button.releasePointerCapture(id);}catch{}
      if(model&&grid){target=resting();setPhase('settle');queue();}
    }
    function cancel(){finish(true);}
    function lost(e){if(gesture?.id===e.pointerId)cancel();}
    function rejectClick(e){
      if(blocked&&e.isTrusted&&(e.detail>0||e.pointerId===blocked.id)&&performance.now()<blocked.until){
        blocked=null;e.preventDefault();e.stopImmediatePropagation();
      }
    }
    function scrolled(event){if(gesture&&event.target.contains?.(group))cancel();}
    function escape(e){if(gesture&&e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();cancel();}}
    const listeners=new AbortController(),signal=listeners.signal;
    group.addEventListener('pointerdown',pointerDown,{signal});
    group.addEventListener('contextmenu',event=>{if(gesture?.type==='touch')event.preventDefault();},{signal});
    group.addEventListener('click',rejectClick,{capture:true,signal});
    group.addEventListener('lostpointercapture',lost,{signal});
    addEventListener('pointermove',pointerMove,{capture:true,passive:true,signal});
    addEventListener('pointerup',release,{capture:true,signal});
    addEventListener('pointercancel',lost,{capture:true,signal});
    addEventListener('scroll',scrolled,{capture:true,passive:true,signal});
    addEventListener('blur',cancel,{signal});
    addEventListener('keydown',escape,{capture:true,signal});
    const observer=new MutationObserver(records=>{
      if(records.some(record=>record.target!==group))invalidate();
    });
    observer.observe(group,{subtree:true,childList:true,characterData:true,attributes:true,
      attributeFilter:['aria-current','aria-pressed','disabled','hidden']});
    const ro=typeof ResizeObserver==='function'?new ResizeObserver(invalidate):null;
    ro?.observe(group);invalidate();
    return {group,invalidate,suspend(){if(asset)stopOptics();},dispose(){listeners.abort();observer.disconnect();ro?.disconnect();
      if(refreshFrame)cancelAnimationFrame(refreshFrame);stopOptics();},
      inspect:()=>({id:group.id,phase,committed,preview:gesture?.index??committed,
        pose:model&&{...model.value},velocity:model&&{...model.speed},target:target&&{...target},
        grid:grid&&{width:grid.width,height:grid.height,gap:grid.gap,baseRadius:grid.baseRadius,lensRadius:grid.lensRadius,boxes:grid.boxes},
        bitmap:asset?{...asset.info(),quality,maxPaintMs}:null})};
  }
  let current;
  const navController=dock?controller(dock):null;
  function connect(changes=[]){
    const group=page.querySelector(groupSelector);
    if(group!==current?.group){current?.dispose();current=group?controller(group):null;}
    current?.invalidate();
    if(changes.some(change=>change.target===root||change.type==='attributes'))navController?.invalidate();
  }
  workspace.addEventListener('keydown',e=>{
    const button=e.target.closest('button'),group=button?.parentElement;
    if(!group?.matches(groupSelector)||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
    const vertical=group===dock&&rail.matches;
    if(vertical?['ArrowLeft','ArrowRight'].includes(e.key):['ArrowUp','ArrowDown'].includes(e.key))return;
    const buttons=buttonList(group).filter(item=>!item.disabled),i=buttons.indexOf(button);
    if(i<0)return;
    const previous=(i+buttons.length-1)%buttons.length,next=(i+1)%buttons.length;
    const index={ArrowLeft:previous,ArrowRight:next,ArrowUp:previous,ArrowDown:next,Home:0,End:buttons.length-1}[e.key];
    e.preventDefault();buttons[index].focus({preventScroll:true});
  });
  const observer=new MutationObserver(connect);
  observer.observe(page,{childList:true,attributes:true,attributeFilter:['inert']});
  observer.observe(root,{attributes:true,attributeFilter:['class','data-theme','data-material','data-material-layer']});
  const refresh=()=>{
    if(allowed()){current?.invalidate();navController?.invalidate();}
    else{current?.suspend();navController?.suspend();}
  };
  const dockObserver=new MutationObserver(()=>navController?.invalidate());
  dockObserver.observe(workspace,{attributes:true,attributeFilter:['class']});
  dockObserver.observe(nav,{attributes:true,attributeFilter:['hidden','inert']});
  for(const query of [...queries,rail]){
    if(query.addEventListener)query.addEventListener('change',refresh);
    else query.addListener?.(refresh);
  }
  document.addEventListener('studio-theme-change',refresh);
  document.addEventListener('visibilitychange',refresh);
  document.fonts?.ready.then(refresh);
  document.fonts?.addEventListener?.('loadingdone',refresh);
  addEventListener('resize',refresh);
  connect();
  return Object.freeze({inspect:id=>(id==='main-choice'?navController:current)?.inspect()||null});
})();
