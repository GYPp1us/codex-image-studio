"use strict";
// The encoded bevel is a coordinate field, not a screenshot or an opacity mask.
// The compositor keeps sampling the current backdrop between layout changes.
(()=>{
  const root=document.documentElement, layers=document.getElementById('layers');
  const svgNS='http://www.w3.org/2000/svg';
  if(!layers||!root.hasAttribute('data-material')||!globalThis.ResizeObserver||
     !globalThis.CSS?.supports('backdrop-filter','url("#studio-popup-bevel")'))return;
  const reduceEffects=matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
  const shell={id:'studio-popup-bevel',bevel:20,reach:32};
  const lens={id:'studio-popup-lens',bevel:10,reach:22};
  let svg,defs,frame=0;
  const schedule=()=>{if(!frame&&!document.hidden)frame=requestAnimationFrame(sync);};
  const resize=new ResizeObserver(schedule),content=new MutationObserver(schedule);
  const canvas=document.createElement('canvas'), context=canvas.getContext('2d');
  if(!context)return;

  function make(name,attributes={}){
    const node=document.createElementNS(svgNS,name);
    for(const [key,value] of Object.entries(attributes))node.setAttribute(key,value);
    return node;
  }

  function mountField(slot){
    if(!defs){
      svg=make('svg',{id:'studio-popup-fields',width:0,height:0,'aria-hidden':'true',focusable:'false'});
      defs=make('defs');svg.append(defs);layers.after(svg);
    }
    const filter=make('filter',{id:slot.id,x:'0%',y:'0%',width:'100%',height:'100%','color-interpolation-filters':'sRGB'});
    const map=make('feImage',{preserveAspectRatio:'none',result:'coordinates',x:0,y:0});
    filter.append(map,make('feDisplacementMap',{in:'SourceGraphic',in2:'coordinates',scale:slot.reach,xChannelSelector:'R',yChannelSelector:'G'}));
    defs.append(filter);slot.filter=filter;slot.map=map;
  }

  function radius(value,width,height){
    const [x,y=x]=value.split(' ');
    const length=(term,side)=>(parseFloat(term)||0)*(term.endsWith('%')?side/100:1);
    return Math.min(length(x,width),length(y,height));
  }

  function makeMap(width,height,radii,bevel){
    // A bounded, layout-time field. Never allocate a device-sized readback on scroll or pointermove.
    const density=Math.min(.8,Math.sqrt(225000/(width*height)));
    const cols=Math.ceil(width*density), rows=Math.ceil(height*density);
    canvas.width=cols;canvas.height=rows;
    const result=context.createImageData(cols,rows), data=result.data;
    const verticalRim=Math.max(bevel,...radii),
          leftEnd=Math.ceil(Math.max(bevel,radii[0],radii[3])*cols/width),
          rightStart=Math.floor((width-Math.max(bevel,radii[1],radii[2]))*cols/width);
    for(let row=0;row<rows;row++){
      const y=(row+.5)*height/rows, bottom=y>height/2, edgeY=bottom?height-y:y;
      for(let col=0;col<cols;col++){
        const i=(row*cols+col)*4;
        data[i+3]=255;data[i]=data[i+1]=128;
        if(edgeY>=verticalRim&&col>=leftEnd&&col<rightStart)continue;
        const x=(col+.5)*width/cols, right=x>width/2, edgeX=right?width-x:x;
        const corner=bottom?(right?radii[2]:radii[3]):(right?radii[1]:radii[0]);
        let depth,nx=0,ny=0;
        if(edgeX<corner&&edgeY<corner){
          const dx=corner-edgeX,dy=corner-edgeY,dist=Math.hypot(dx,dy);
          depth=corner-dist;nx=(right?1:-1)*dx/dist;ny=(bottom?1:-1)*dy/dist;
        }else if(edgeX<edgeY){depth=edgeX;nx=right?1:-1;}
        else{depth=edgeY;ny=bottom?1:-1;}
        if(depth<=0||depth>=bevel)continue;
        // A curved bevel bends coordinates inward, returning to neutral at both joins.
        const ramp=Math.min(1,depth/3.5);
        const shift=.47*255*ramp*ramp*(3-2*ramp)*(1-depth/bevel)**1.55;
        data[i]=Math.round(128-nx*shift);
        data[i+1]=Math.round(128-ny*shift);
      }
    }
    context.putImageData(result,0,0);
    return canvas.toDataURL();
  }

  function unmark(slot){
    slot.element?.removeAttribute('data-popup-bevel');
    slot.filter?.remove();slot.filter=null;slot.element=null;slot.key='';
  }

  function watch(slot,element){
    if(slot.element!==element){
      if(slot.element)resize.unobserve(slot.element);
      unmark(slot);
      slot.element=element;
      if(element)resize.observe(element);
    }
    if(!element)return;
    const {offsetWidth:width,offsetHeight:height}=element;
    if(width<12||height<12){element.removeAttribute('data-popup-bevel');return;}
    const s=getComputedStyle(element);
    const radii=[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomRightRadius,s.borderBottomLeftRadius].map(r=>radius(r,width,height));
    const fit=Math.min(1,width/(radii[0]+radii[1]||1),width/(radii[3]+radii[2]||1),
      height/(radii[0]+radii[3]||1),height/(radii[1]+radii[2]||1));
    const key=[width,height,...radii].join();
    if(key!==slot.key){
      if(!slot.filter)mountField(slot);
      try{
        const field=makeMap(width,height,radii.map(r=>r*fit),Math.min(slot.bevel,width*.23,height*.26));
        slot.map.setAttribute('width',width);
        slot.map.setAttribute('height',height);
        slot.map.setAttribute('href',field);
        slot.key=key;
      }catch{element.removeAttribute('data-popup-bevel');return;}
    }
    element.setAttribute('data-popup-bevel','');
  }

  let current;
  function sync(){
    frame=0;
    if(root.dataset.material!=='glass'||reduceEffects.matches||document.hidden){
      resize.disconnect();content.disconnect();current=null;
      unmark(shell);unmark(lens);svg?.remove();svg=null;defs=null;
      canvas.width=canvas.height=1;return;
    }
    const layer=layers.lastElementChild;
    const sheet=layer&&!layer.inert?layer.querySelector(':scope > .sheet'):null;
    if(current!==sheet){
      content.disconnect();current=sheet;
      if(sheet){
        content.observe(sheet,{attributes:true,attributeFilter:['class'],childList:true});
        const body=sheet.querySelector(':scope > .sheet-body');
        if(body)content.observe(body,{childList:true});
      }
    }
    watch(shell,sheet);
    watch(lens,sheet?.querySelector('#pk-seg>.ind'));
    if(!sheet&&svg){svg.remove();svg=null;defs=null;canvas.width=canvas.height=1;}
  }

  const layersObserver=new MutationObserver(entries=>{
    if(entries.some(entry=>entry.target===layers||entry.target.parentElement===layers))schedule();
  });
  layersObserver.observe(layers,{childList:true,subtree:true,attributes:true,attributeFilter:['inert']});
  new MutationObserver(schedule).observe(root,{attributes:true,attributeFilter:['data-material','data-theme']});
  reduceEffects.addEventListener?.('change',schedule);
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden){schedule();return;}
    if(frame)cancelAnimationFrame(frame);
    sync();
  });
  schedule();
})();
