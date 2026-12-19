"use strict";
/**
 * Axia motion core, extracted from Glass Motion's 30 Hz control tracks.
 * Reference motion.js SHA-256 af1fd2baffa8b45757d1688fbeb2142189cc93c2e81acd1411ec202863b1f72f.
 * Camera/demo glyphs and demonstration finger tracks are intentionally omitted.
 * Pure CSS-pixel geometry. No clocks, animation loops, DOM or application state.
 */
(function expose(root, define) {
  const api = define();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AxiaMotion = api;
})(globalThis, () => {
  const splitEnvelope = [
    [0,249,481,53.2],[26,249,481,53.2],[29,242,492,58.5],[33,233,502,64],[36,259,522,64],
    [38,278,551,62],[39,273,562,61],[41,240,578,52],[44,165,592,54],[47,117,601,60],
    [50,102,609,61],[52,103,610,58],[56,115,606,54],[60,126,601,51.3],[64,131,597,50.5],
    [70,129,598,52.4],[79,126,599,53.2],[90,128,598,52.4],[104,128,598,52.2],[114,128,598,52]];
  const splitLobes = [
    [37,331,397,321,62,62,63,54],[39,334,391,343,60,59,60,51],
    [41,296,351,364,49,50,52,45],[43,262,333,373,53,52,45.5,46],[45,220,323,375,56.5,57,42.4,43],
    [47,189,311,389,61,60,40.7,40],[49,176,311,395,60,67,42,32.5],
    [51,168,310,396,58,68,45.5,27],[54,170,310,393,54,63,51.4,20.3],
    [57,173,309,389,53.4,56,55,7.5],[58.6,175,309,386,52.6,53,56,-13],[61,178,309,385,51,50.9,55.8,-27],
    [65,182,310,386,50.6,50.5,54,-38],[75,180,310,387,52.8,53,53,-38],[96,180,310,387,52,52,53.5,-38]];
  const panel = [
  [0,284,335,141],[9,284,335,141],[12,285,341,151.5],[13,285,341,151.8],
  [14,282,340,150],[15,261,337,145.5],[16,223,334,139],[17,185,332,135],[18,152,331,135],
  [20,105,332,140],[22,84,337,146.5],[24,78,341,151],[27,82,344,152.8],[32,87,347,151.5],
  [39,87,347,151],[70,87,347,151],[74,94,348,157],[75,103,349,161],[76,130,348,162],
  [78,191,344,159],[80,236,339,154],[82,266,336,148],[84,279,335,144],[88,284,335,141]
];
  const lens = [
  [0,263,97,359,364,1.307,0,1,1],[9.94,263,97,359,364,1.307,0,1,1],
  [10,184.6,185,359,361,1,35,0,0],[20,184.4,184.8,359,362,1,35,0,0],
  [25,183,181,359,363,1,35,0,0],[30,172,169.5,358,364,1,35,0,0],
  [34,148,140.5,358,365,1,35,0,0],[38,127,92.5,358,365,1,28,.05,1],
  [40,141,81.5,358,365,1.0,23,.18,1],[42,171,80.5,358,365,1.04,13,.48,.99],
  [44,210.5,86,358,365,1.09,6,.81,.94],[46,247.5,94,358,365,1.19,2,1,.86],
  [48,276,101.5,358,365,1.26,.65,1,.76],[50,290,106.5,358,365,1.19,.25,1,.22],
  [53,297,108.5,358,364,1.12,0,1,0],[57,290,105,358,364,1.03,0,1,0],
  [63,276,101,358,364,.975,0,1,0],[70,276,99.5,358,363,.97,0,1,0],
  [85,279,99.5,359,363,1,0,1,0],[97,283,100,359,364,1.012,0,1,0],
  [110,284,100.2,359,365,1.02,0,1,0],[115,283,100.1,359,366,1.011,0,1,0],
  [120,257,93,359,367,.96,0,1,0],[122,232,89,359,367,.895,0,1,.08],
  [124,189,87.5,359,367,.828,0,1,.73],[126,158,93,360,367,.79,.45,.87,1],
  [128,139,105.5,360,367,.85,.9,.64,1],[130,138,123,360,368,.91,3.6,.39,.99],
  [132,150,144.5,360,368,.99,9,.12,.85],[135,181,172,360,367,1,17,0,0],
  [139,199,192,361,367,1,23,0,0],[142,201,194,361,366,1,27,0,0],[148,190,184,361,365,1,30,0,0],
  [154,184,179,361,365,1,31,0,0],[166,185.5,184,361,364,1,33,0,0],
  [177,185.8,184.6,360,362,1,34,0,0],[190,184.6,185,359,361,1,35,0,0]];

  const clamp=(a,l=0,h=1)=>Math.max(l,Math.min(h,a)), mix=(a,b,x)=>a+(b-a)*x;
  function smooth(a,b,x){x=clamp((x-a)/(b-a));return x*x*(3-2*x)}
  function keys(t,k){
    if(t<=k[0][0])return k[0].slice(1);
    let a=0;while(a+1<k.length&&t>k[a+1][0])a++;
    if(a+1==k.length)return k[a].slice(1);
    const i=k[a],j=k[a+1],p=k[Math.max(0,a-1)],n=k[Math.min(k.length-1,a+2)],dt=j[0]-i[0],x=(t-i[0])/dt;
    // Monotone cubic tangents: no extra bounce between captured extrema.
    function m(d,e){return d*e>0?2*d*e/(d+e):0}
    return i.slice(1).map((v,r)=>{
      const z=r+1,w=j[z],b=(w-v)/dt,u=p==i?0:m((v-p[z])/(i[0]-p[0]),b),
      q=n==j?0:m(b,(n[z]-w)/(n[0]-j[0]));
      return mix(v,w,x*x*(3-2*x)) + dt*x*(1-x)*((1-x)*u-x*q);
    });
  }

  const lerp = mix;
  const round = v => Math.round(v*10000)/10000;
  function splitAt(t) {
    const [l,r,h] = keys(t,splitEnvelope);
    const glow = keys(t,[[26,0],[30,.7],[36,1],[40,.84],[44,.52],[51,.05],[56,0]])[0];
    if (t<37) return {boxes:[[(l+r)/2,207,(r-l)/2,h]], joins:[0,0],glow};
    const [x,y,w,ha,hb,hc,neck] = keys(t,splitLobes);
    const a=[x,206.6,x-l,ha], b=[y,207.7,Math.min(hb*1.012,Math.max(hb*.88,(w-y)*.91)),hb],
      c=[(w+r)/2,206.8,(r-w)/2,hc];
    // Preserve the two independent bridge widths. Simply widening the boxes
    // would deform both end caps at the instant the neck breaks.
    function tie(A,B,n) {
      const gap=B[0]-A[0]-B[2]-A[2];
      const rise=v=>Math.hypot(v,n)-v;
      return n<0?Math.max(.1,2*gap+2*n):Math.max(.1,2*gap+2*(rise(A[2])+rise(B[3])));
    }
    const k1=t<44?mix(13,48,smooth(39,44,t)):tie(a,b,neck+Math.max(0,54-t)*1.23);
    const k2=t<44?mix(3,32,smooth(38,44,t)):tie(b,c,neck);
    return {boxes:[a,b,c],joins:[k1,k2],glow};
  }
  function panelAt(t) {
    const [top,bottom,halfWidth]=keys(t,panel);
    return {top,bottom,halfWidth};
  }
  function lensAt(t) {
    const time=t<10?0:10+(t-10)%180;
    const [halfWidth,halfHeight,x,y,inkScale,blur,opacity,warp]=keys(time,lens);
    return {halfWidth,halfHeight,x,y,inkScale,blur,opacity,warp};
  }
  function pressAt(part,dx,dy,pressure) {
    // The live (not replay) branch of pressPose: circle, menu, tool strip.
    const v=clamp(pressure);
    const w=[83.3+15*v+Math.abs(dx)*.077,100.4+8.5*v+Math.abs(dx)*.22,178+16*v+Math.abs(dx)*.33][part];
    const h=[83.3+10.5*v,126.5+7*v+Math.abs(dy)*.26,50.3+3.2*v][part];
    return {x:[363,354.5,363.5][part]+dx, y:[196,199.5,201.5][part]+dy,
      w,h,r:part===1?43:Math.min(w,h),flash:[.89,.69,.62][part]*v};
  }

  /** Project the measured shell into a control without changing its hit area.
   * x,y denote the optical centre and w,h the half extents in CSS pixels. */
  function press(box,dx,dy,pressure) {
    const [x,y,w,h,r]=box;
    const part=w>h*1.55?2:h>w*1.18?1:0;
    const u=Math.tanh(dx/Math.max(30,w*.81)),v=Math.tanh(dy/Math.max(25,h));
    const src=pressAt(part,0,0,0), shape=pressAt(part,u*52,v*45,pressure);
    const sx=1+(shape.w/src.w-1)*.47, sy=1+(shape.h/src.h-1)*.48;
    return {box:[x+u*Math.min(7,w*.16),y+v*Math.min(5,h*.18),w*sx,h*sy,r*Math.min(sx,sy)],
      flash:shape.flash,tilt:Math.atan2(v-.68,u-.83)};
  }
  const project=(box,progress,other)=>box.map((v,i)=>lerp(v,other[i],progress));
  const singleton=(box,glow=0)=>({main:box,boxes:[box],joins:[0,0],glow,warp:0});
  const scale=(box,x,y)=>[box[0],box[1],box[2]*x,box[3]*y,box[4]*Math.min(x,y)];

  /** Convert a physical select → split → settle into a rail transition.
   * Reading an interpolated box at an interruption makes it a new origin.
   * The side droplets are decoration only: no tap targets are generated here. */
  function travel(from,to,progress) {
    const t=clamp(progress);
    if(t===0)return singleton(from);
    if(t===1)return singleton(to);
    const split=splitAt(26+48*t), shape=lensAt(34+36*t);
    const first=split.boxes[0], last=split.boxes.at(-1);
    const measuredHead=clamp((last[0]+last[2]-481)/118,0,1.09);
    const measuredTail=clamp((249-first[0]+first[2])/123,0,1.09);
    const distance=Math.hypot(to[0]-from[0],to[1]-from[1]);
    const spring=Math.min(1,76/Math.max(1,distance));
    const head=lerp(lerp(smooth(0,.6,t),measuredHead,.44*spring),1,smooth(.67,.97,t));
    const tail=lerp(smooth(.17,.93,t),measuredTail,.31);
    const margin=Math.min(from[3],to[3]);
    const horizontal=Math.abs(to[0]-from[0])>=Math.abs(to[1]-from[1]);
    const stretch=Math.sin(Math.PI*t)*(shape.halfWidth/278-1)*.55;
    const bounce=Math.sin(Math.PI*t)*(shape.halfHeight/100-1)*.48;
    const main=scale(project(from,head,to),horizontal?1+stretch:1+bounce,horizontal?1+bounce:1+stretch);
    const bridgeLength=Math.min(Math.abs(head-tail)*distance,margin*5.6);
    if(t<.095||t>.795||bridgeLength<1.75) return {...singleton(main,split.glow),warp:shape.warp};
    const backBy=bridgeLength/Math.max(distance,.001);
    const beadGain=smooth(.095,.278,t)*(1-smooth(.43,.795,t));
    const origin=project(from,head-backBy,to);
    const beadR=Math.max(.22,margin*beadGain*.82);
    const middle=project(origin,.47,main);
    const neckR=Math.max(.12,margin*beadGain*.56);
    const near=[origin[0],origin[1],beadR,beadR,beadR];
    const neck=[middle[0],middle[1],neckR,neckR,neckR];
    const joins=split.joins.map(k=>Math.min(margin*1.55,k*margin/53)*beadGain);
    return {main,boxes:[near,neck,main],joins,glow:split.glow,warp:shape.warp};
  }

  /** Web Animations keyframes; use a linear clock for the measured 30 Hz spline.
   * Negative open travel becomes a slight stretch, never a gap below the sheet. */
  function panelFrames({closing=false,height=1,offset=0}={}) {
    const start=closing?70:9, end=closing?88:39, frames=[];
    for(let i=start;i<=end;i++) {
      const {top,halfWidth}=panelAt(i);
      const u=(i-start)/(end-start), h=Math.max(1,height), shift=(top-87)/197;
      const rest=u===1||u===0;
      let px=closing?lerp(offset,h+16,clamp(shift)):clamp(shift)*h;
      if(rest)px=closing?(u===1?h+16:offset):(u===1?0:h);
      const sx=rest?1:clamp(1+(halfWidth-151)*.00136,.98,1.012);
      const sy=rest?1:1+Math.max(0,-shift)*.49;
      frames.push({offset:u,transform:`translate3d(0,${round(px)}px,0) scale(${round(sx)},${round(sy)})`});
    }
    return frames;
  }
  function lensFrames(axis='x',closing=false) {
    const start=closing?115:34, end=closing?146:70;
    const frames=[];
    for(let i=start;i<=end;i+=1) {
      const q=lensAt(i), u=(i-start)/(end-start);
      const envelope=closing?Math.sin(u*Math.PI):1-smooth(.62,1,u);
      const sx=1+(q.halfWidth/278-1)*.49*envelope, sy=1+(q.halfHeight/100-1)*.22*envelope;
      frames.push({offset:u,transform:axis==='x'?`scale(${round(sx)},${round(sy)})`:`scale(${round(sy)},${round(sx)})`});
    }
    return frames;
  }
  function selectionFrames(distance) {
    const frames=[];
    for(let i=26;i<=70;i++){
      const pose=splitAt(i);
      const a=pose.boxes[0],b=pose.boxes.at(-1);
      const fraction=clamp((b[0]+b[2]-a[0]+a[2]-232)/239,0,1.12);
      const offset=(i-26)/44, rest=smooth(.6,1,offset);
      const delta=(1-fraction)*(1-rest)*distance;
      const s=lerp(.77+fraction*.23,1,rest);
      frames.push({offset,transform:`translateX(${round(delta)}px) scale(${round(s)})`,
        opacity:round(smooth(26,40,i))});
    }
    return frames;
  }

  /** Direct manipulation uses net displacement. Cancel never has commit semantics.
   * In particular, cancel after a threshold crossing cannot close a modal sheet. */
  function releaseSheet({dy,elapsed,cancelled=false}) {
    return !cancelled && (dy>110 || (dy>30 && dy/Math.max(1,elapsed)>.6));
  }
  function axisGesture(primary,cross,locked=false) {
    const u=Math.abs(primary), v=Math.abs(cross);
    if(locked)return 'track';
    if(Math.max(u,v)<6)return 'pending';
    if(v>u*1.14)return 'yield';
    return u>v*1.14?'track':'pending';
  }

  return Object.freeze({splitAt,panelAt,lensAt,pressAt,press,travel,panelFrames,
    lensFrames,selectionFrames,releaseSheet,axisGesture});
});
