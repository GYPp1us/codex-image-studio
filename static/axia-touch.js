"use strict";
/**
 * Pressure is projected on a separate, non-interactive optical surface.
 * A target's geometry, transform, focus and native pointer handling never move.
 */
(function expose(root,define) {
  const api=define();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.AxiaTouch=api;
})(globalThis,()=>{
  const clamp=(x,min,max)=>Math.min(max,Math.max(min,x));
  const px=x=>Math.round(x*100)/100+"px";
  // Multiple independent views can share the module. A nested surface owns its
  // press, without event.stopPropagation() or interfering with native actions.
  const hosts=new WeakSet();
  function mount(host,{
    view=globalThis,motion=view.AxiaMotion,
    selector='button,a[href],summary,[role="button"],[role="radio"],[role="switch"]',
    ignore='[data-axia-ignore]',enabled=()=>true,
  }={}) {
    const doc=host.ownerDocument;
    if(hosts.has(host))throw new Error("A press surface is already mounted on this host");
    host.matches(selector);
    if(ignore)host.matches(ignore);
    hosts.add(host);
    const film=doc.createElement("span");
    film.className="axia-press";
    film.setAttribute("aria-hidden","true");
    film.hidden=true;
    host.append(film);
    let press=null,frame=0,returning=null,off=false;
    const listeners=[];
    function listen(target,type,fn,opts) {
      target.addEventListener(type,fn,opts);
      listeners.push(()=>target.removeEventListener(type,fn,opts));
    }
    function stopReturn() {
      returning?.cancel();
      returning=null;
    }
    function paint() {
      frame=0;
      if(!press)return;
      const {button,cx,cy,box,x,y,force}=press;
      if(!button.isConnected||!enabled()){finish(true);return;}
      const opt=motion.press(box,x-cx,y-cy,force);
      // A narrow expansion preserves adjacent text and existing icon baselines.
      const sx=1+Math.min(.105,opt.box[2]/box[2]-1)*.61;
      const sy=1+Math.min(.09,opt.box[3]/box[3]-1)*.65;
      const dx=clamp((opt.box[0]-cx)*.56,-3.8,3.8);
      const dy=clamp((opt.box[1]-cy)*.56,-2.6,2.6);
      film.style.transform=`translate3d(${px(dx)},${px(dy)},0) scale(${sx.toFixed(4)},${sy.toFixed(4)})`;
      film.style.setProperty("--axia-x",px(clamp(x-cx+box[2],0,box[2]*2)));
      film.style.setProperty("--axia-y",px(clamp(y-cy+box[3],0,box[3]*2)));
      film.style.setProperty("--axia-angle",Math.round(opt.tilt*57.29578+270)+"deg");
      film.style.opacity=(.56+opt.flash*.44).toFixed(2);
    }
    function finish(cancel=false) {
      if(frame)view.cancelAnimationFrame(frame);
      frame=0;
      if(!press){
        if(cancel){stopReturn();film.hidden=true;}
        return;
      }
      const el=press.button;
      press=null;
      delete el.dataset.axiaDown;
      if(cancel||!el.isConnected||!enabled()||!film.animate){
        film.hidden=true;return;
      }
      const a=film.animate([
        {transform:film.style.transform,opacity:film.style.opacity},
        {transform:"scale(.976,.99)",opacity:.29,offset:.49},
        {transform:"scale(1.01,1)",opacity:0},
      ],{duration:224,easing:"cubic-bezier(.17,.63,.18,1)"});
      returning=a;
      const done=()=>{if(returning===a){film.hidden=true;returning=null;}};
      a.finished.then(done,done);
    }
    function start(event,keyboard=false) {
      let button,owner;
      if(typeof event.composedPath==="function"){
        for(const node of event.composedPath()){
          if(!button&&node.matches?.(selector))button=node;
          if(hosts.has(node)){owner=node;break;}
        }
      }else{
        for(let node=event.target;node;node=node.parentElement){
          if(!button&&node.matches?.(selector))button=node;
          if(hosts.has(node)){owner=node;break;}
        }
      }
      if(owner!==host||!button||!enabled()||button.disabled||(ignore&&button.closest(ignore))||
        button.closest('[hidden],[inert],[aria-disabled="true"],[aria-busy="true"]'))return;
      const r=button.getBoundingClientRect(),root=host.getBoundingClientRect();
      if(!r.width||!r.height||!root.width||!root.height)return;
      const sx=root.width/host.offsetWidth,sy=root.height/host.offsetHeight;
      const w=r.width/sx,h=r.height/sy;
      // Large media, editor and full-card gestures have their own feedback.
      if(h>160||w*h>82000||w<6||h<6||!Number.isFinite(w+h))return;
      // rects are viewport-relative; the absolute film lives in the host's
      // scrolled padding box. RTL scrollLeft may legitimately be negative.
      const left=(r.left-root.left)/sx-(host.clientLeft||0)+(host.scrollLeft||0);
      const top=(r.top-root.top)/sy-(host.clientTop||0)+(host.scrollTop||0);
      const cx=left+w/2,cy=top+h/2;
      const style=view.getComputedStyle(button);
      const radius=style.borderRadius;
      const rr=radius&&radius!=="0px"?radius:Math.round(Math.min(11,w/3,h/3))+"px";
      stopReturn();
      press={button,id:keyboard?null:event.pointerId,key:keyboard?event.key:null,
        cx,cy,box:[cx,cy,w/2,h/2,Math.min(14,w/2,h/2)],sx,sy,
        originX:r.left-sx*left,originY:r.top-sy*top,x:cx,y:cy,force:.65};
      if(!keyboard)position(event);
      button.dataset.axiaDown="1";
      Object.assign(film.style,{left:px(left),top:px(top),width:px(w),height:px(h),borderRadius:rr});
      film.hidden=false;
      paint();
    }
    function position(e) {
      press.x=(e.clientX-press.originX)/press.sx;
      press.y=(e.clientY-press.originY)/press.sy;
      press.force=e.pointerType==="pen"?clamp(e.pressure,.17,1):e.pointerType==="touch"?.9:.72;
    }
    function move(e) {
      if(!press||e.pointerId!==press.id)return;
      position(e);
      const {cx,cy,box,x,y}=press;
      if(Math.abs(x-cx)>box[2]+12||Math.abs(y-cy)>box[3]+12||e.pointerType==="mouse"&&e.buttons===0){
        finish(true);return;
      }
      if(!frame)frame=view.requestAnimationFrame(paint);
    }
    function cancel(){finish(true);}
    listen(doc,"pointerdown",e=>{
      if(press){cancel();return;}
      if(e.button===0&&e.isPrimary!==false)start(e);
    },{capture:true,passive:true});
    listen(doc,"pointermove",move,{capture:true,passive:true});
    listen(doc,"pointerup",e=>{if(press&&e.pointerId===press.id)finish();},true);
    listen(doc,"pointercancel",e=>{if(press&&e.pointerId===press.id)cancel();},true);
    listen(doc,"lostpointercapture",e=>{if(press&&e.pointerId===press.id)cancel();},true);
    listen(doc,"scroll",()=>{if(press||returning)cancel();},{capture:true,passive:true});
    listen(doc,"visibilitychange",()=>{if(doc.hidden)cancel();});
    listen(doc,"keydown",e=>{
      if(e.key==="Escape"){cancel();return;}
      if(press||e.repeat||e.metaKey||e.ctrlKey||e.altKey)return;
      if(e.key==="Enter"||e.key===" ")start(e,true);
    },true);
    listen(doc,"keyup",e=>{if(press&&press.key===e.key)finish();},true);
    listen(doc,"focusout",e=>{if(press?.key&&e.target===press.button)cancel();},true);
    listen(view,"blur",cancel);
    listen(view,"pagehide",cancel);
    listen(view,"resize",cancel);
    return Object.freeze({
      cancel,
      dispose(){
        if(off)return;
        off=true;hosts.delete(host);cancel();film.remove();
        for(const clean of listeners)clean();
      },
    });
  }
  return Object.freeze({mount});
});
