"use strict";
/* Coordinates are integer, half-open rectangles in the input image of this level. */
const TileGeometry = (() => {
  const bounds = (v, min, max) => Math.min(max, Math.max(min, v));
  const area = r => (r[2] - r[0]) * (r[3] - r[1]);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const inside = (r, x, y) => x >= r[0] && y >= r[1] && x < r[2] && y < r[3];
  const nextId = tiles => tiles.reduce((n, t) => Math.max(n, t.index + 1), 0);
  const margins = t => [t.core[0]-t.box[0], t.core[1]-t.box[1], t.box[2]-t.core[2], t.box[3]-t.core[3]];
  function applyCore(t, core, size, pad = margins(t)) {
    return {...t, core, box: [Math.max(0,core[0]-pad[0]), Math.max(0,core[1]-pad[1]),
      Math.min(size[0],core[2]+pad[2]), Math.min(size[1],core[3]+pad[3])]};
  }
  function make(index, core, size, padding = 8, patch = false) {
    return applyCore({index, mode:'auto', note:'', patch}, core, size, Array(4).fill(padding));
  }
  function split(t, axis, position, id, size) {
    if (position <= t.core[axis] || position >= t.core[axis+2]) return [t];
    const a=t.core.slice(), b=t.core.slice(), pad=margins(t);
    a[axis+2]=position;
    b[axis]=position;
    const seam=Math.max(1, Math.round((pad[axis]+pad[axis+2])/2) || 8);
    const left=pad.slice(), right=pad.slice();
    left[axis+2]=seam;
    right[axis]=seam;
    return [applyCore(t,a,size,left), applyCore({...t,index:id},b,size,right)];
  }
  function merge(a,b,size) {
    if (!a || !b || a.index===b.index || !!a.patch!==!!b.patch) return null;
    const c=a.core,d=b.core;
    const join=[0,1].some(i => c[1-i]===d[1-i] && c[3-i]===d[3-i] && (c[i]===d[i+2] || d[i]===c[i+2]));
    if (!join) return null;
    const union=r=>[Math.min(a[r][0],b[r][0]),Math.min(a[r][1],b[r][1]),Math.max(a[r][2],b[r][2]),Math.max(a[r][3],b[r][3])];
    return {...a, core:union('core'), box:union('box'), note:[...new Set([a.note,b.note].filter(Boolean))].join('\n')};
  }
  function moveLine(tiles,axis,value,desired,size) {
    let min=1,max=size[axis]-1;
    const affected=tiles.filter(t=>!t.patch && (t.core[axis]===value || t.core[axis+2]===value));
    for (const {core:r} of affected) {
      if(r[axis]===value) max=Math.min(max,r[axis+2]-1);
      if(r[axis+2]===value) min=Math.max(min,r[axis]+1);
    }
    const position=bounds(Math.round(desired),min,max);
    return tiles.map(t=>{
      if(t.patch || ![t.core[axis],t.core[axis+2]].includes(value)) return t;
      const r=t.core.slice();
      r[r[axis]===value?axis:axis+2]=position;
      return applyCore(t,r,size);
    });
  }
  function coverage(tiles,[w,h]) {
    const base=tiles.filter(t=>!t.patch), events=new Map([[0,[]],[w,[]]]);
    function event(x,t,open) {
      if(!events.has(x)) events.set(x,[]);
      events.get(x).push([t,open]);
    }
    for(const t of base) {event(t.core[0],t,true);event(t.core[2],t,false);}
    const xs=Array.from(events.keys()).sort((a,b)=>a-b),active=new Set(),gaps=[],overlaps=[];
    for(let i=0;i+1<xs.length;i++) {
      const x=xs[i],right=xs[i+1];
      for(const [t,on] of events.get(x)) {if(on) active.add(t);else active.delete(t);}
      let bottom=0;
      for(const t of [...active].sort((a,b)=>a.core[1]-b.core[1])) {
        const [,top,,end]=t.core;
        if(top>bottom) gaps.push([x,bottom,right,top]);
        if(top<bottom) overlaps.push([x,top,right,Math.min(end,bottom)]);
        bottom=Math.max(bottom,end);
      }
      if(bottom<h) gaps.push([x,bottom,right,h]);
    }
    return {gaps,overlaps};
  }
  function inspect(tiles,size,limit) {
    const result=coverage(tiles,size), unsafe=[], short=[];
    for(const t of tiles) {
      if(area(t.box)*4>limit) unsafe.push(t.index);
      if(margins(t).some((n,i)=>n<1 && t.core[i] !== (i<2?0:size[i-2]))) short.push(t.index);
    }
    return {...result,unsafe,short,ok:tiles.length>0 && tiles.length<=100000 && !result.gaps.length && !result.overlaps.length && !unsafe.length && !short.length};
  }
  function subtract(r,b) {
    const [x,y,e,f]=[Math.max(r[0],b[0]),Math.max(r[1],b[1]),Math.min(r[2],b[2]),Math.min(r[3],b[3])];
    if(x>=e || y>=f) return [r];
    return [[r[0],r[1],r[2],y],[r[0],f,r[2],r[3]],[r[0],y,x,f],[e,y,r[2],f]].filter(q=>area(q)>0);
  }
  function coveredByPatches(tiles) {
    const patches=tiles.filter(t=>t.patch),covered=new Set();
    if(!patches.length)return covered;
    for(const t of tiles){
      if(t.patch)continue;
      let remaining=[t.core];
      for(const patch of patches){
        remaining=remaining.flatMap(rect=>subtract(rect,patch.core));
        if(!remaining.length){covered.add(t.index);break;}
      }
    }
    return covered;
  }
  function fix(tiles,size,limit) {
    let id=nextId(tiles), base=[];
    if(coverage(tiles,size).overlaps.length) {
      for(const t of tiles.filter(t=>!t.patch)) {
        let pieces=[t.core];
        for(const previous of base) pieces=pieces.flatMap(r=>subtract(r,previous.core));
        base.push(...pieces.map((r,i)=>applyCore(i?{...t,index:id++}:t,r,size)));
      }
    } else base=tiles.filter(t=>!t.patch);
    base.push(...coverage(base,size).gaps.map(r=>make(id++,r,size)), ...tiles.filter(t=>t.patch));
    const work=[...base].reverse(), out=[];
    while(work.length) {
      let t=work.pop();
      t=applyCore(t,t.core,size,margins(t).map(n=>Math.max(1,n)));
      if(area(t.box)*4>limit) {
        const axis=t.core[2]-t.core[0]>=t.core[3]-t.core[1]?0:1;
        const pos=Math.floor((t.core[axis]+t.core[axis+2])/2);
        // First reduce excess context. Split only if the core itself still exceeds the budget.
        t=applyCore(t,t.core,size,[1,1,1,1]);
        if(area(t.box)*4>limit) {
          const parts=split(t,axis,pos,id++,size);
          if(parts.length===1 || out.length+work.length>100000) throw Error('当前单块预算无法覆盖原图。');
          work.push(...parts.reverse());
          continue;
        }
      }
      out.push(t);
    }
    return out;
  }
  return {area,inside,same,bounds,nextId,margins,applyCore,make,split,merge,moveLine,inspect,fix,coveredByPatches};
})();
if(typeof module!=='undefined' && module.exports) module.exports=TileGeometry;
