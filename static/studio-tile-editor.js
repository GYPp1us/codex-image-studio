"use strict";
const StudioTileEditor = (() => {
  const G = TileGeometry;
  const copy = value => JSON.parse(JSON.stringify(value));
  const stamp = value => JSON.stringify(value);
  function draftKey(type,id,level,revision='') {
    return ['studio-tiles-v1',StudioService.sessionScope(),type,id,level,revision].map(encodeURIComponent).join(':');
  }
  function read(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  }
  function save(key,data) {
    try {
      if(data===null) localStorage.removeItem(key);
      else localStorage.setItem(key,stamp(data));
      return true;
    } catch { return false; }
  }
  function normalized(t) {
    return {index:t.index,core:t.core.slice(),box:t.box.slice(),mode:t.mode||'auto',note:t.note||'',patch:!!t.patch};
  }
  const colors={normal:'#f8f7ef',done:'#58ad86',failed:'#e66c50',interpolate:'#87bdf6',edited:'#c0a1ed',selected:'#ffe5a5'};
  const names={normal:'默认',done:'已完成',failed:'问题 / 缺口',interpolate:'插值',edited:'自定义'};
  function button(action,label,extra='') {return '<button type="button" data-tile="'+action+'" '+extra+'>'+label+'</button>';}
  function launch(options) {
    const {size,limit,level,images,submit,repair=false,key}=options;
    const original=options.tiles.map(normalized),lookup=new Map(original.map(t=>[t.index,stamp(t)]));
    const signature=stamp([size,limit,original]);
    const previous=read(key),valid=previous?.signature===signature;
    let tiles=valid && Array.isArray(previous.tiles)?previous.tiles.map(normalized):(options.initial||original).map(normalized);
    let force=new Set(valid?previous.force:options.force||[]);
    let current=tiles.find(t=>force.has(t.index))?.index??tiles[0]?.index, other=null, tool='seams';
    let layer=images[0], bitmap=null, closed=false, pending=false, imageToken=0;
    let frame=0, page=0, base, view={zoom:1,x:0,y:0}, trans, drag=null, pinch=null, issue;
    const pointers=new Map(),undo=[],redo=[];
    const h='<header class="te-head"><button class="icon-btn" data-act="scr-back" aria-label="返回">'+icon('back')+'</button><div><h1>'+ (repair?'改切与局部修复':'编辑超分切法')+'</h1><small>第 '+level+' 级 · '+size.join(' × ')+' → '+size.map(x=>2*x).join(' × ')+'</small></div><div class="te-history">'+button('undo','撤销')+button('redo','重做')+'</div></header>';
    const tools=[['seams','切线'],['rect','调块'],['context','重叠'],['draw','画块'],...(repair?[['patch','画补丁']]:[]),['pan','平移']];
    const panes=images.filter(a=>a.url);
    const html=h+'<div class="te-body"><main class="te-main"><div class="te-toolbar" aria-label="画布工具">'+tools.map(([k,v])=>button('tool',v,'data-tool="'+k+'"')).join('')+'</div><div class="te-frame"><canvas tabindex="0" aria-label="切图编辑画布，方向键定位，使用右侧按钮编辑"></canvas></div><div class="te-view">'+button('minus','−','aria-label="缩小画布"')+'<output class="te-scale">100%</output>'+button('plus','+','aria-label="放大画布"')+button('fit','适配全图')+(panes.length>1?'<label>底图 <select class="te-layer">'+panes.map((p,i)=>'<option value="'+i+'">'+esc(p.name)+'</option>').join('')+'</select></label>':'')+'</div><p class="te-hint" aria-live="polite"></p><div class="te-legend">'+Object.entries(names).map(([k,v])=>'<span class="te-key key-'+k+'">'+v+'</span>').join('')+'</div></main><aside class="te-side"><section><h2>切图检查</h2><output class="te-budget"></output><div class="te-issues" aria-live="polite"></div><div class="te-actions">'+button('fix','一键修正')+button('reset',repair?'恢复检查点切法':'恢复默认切法')+'</div></section><section><h2>图块 <span class="te-count"></span></h2><div class="te-list" aria-label="图块列表"></div><div class="te-pages">'+button('prev','上页')+'<output></output>'+button('next','下页')+'</div></section><section class="te-inspector"></section></aside></div><footer class="te-foot"><output class="te-status" role="status"></output>'+button('apply',repair?'提交局部修复':'应用本级切法','class="primary"')+'</footer>';
    const screen=openScreen(html,{cls:'tile-editor',onClose:dispose});
    const q=sel=>screen.querySelector(sel), canvas=q('canvas'),ctx=canvas.getContext('2d');
    const observer=new ResizeObserver(schedule);
    observer.observe(canvas);
    function selected(){return tiles.find(t=>t.index===current);}
    function modified(t){return lookup.get(t.index)!==stamp(normalized(t));}
    function snapshot(){return {tiles,force:[...force],current};}
    function restore(s) {tiles=s.tiles;force=new Set(s.force);current=s.current;other=null;changed(false);}
    function remember(s) {undo.push(s);if(undo.length>32)undo.shift();redo.length=0;}
    function storeDraft() {
      const ok=save(key,{signature,tiles,force:[...force]});
      q('.te-status').textContent=ok?'草稿已保存在此设备':'设备存储已满，返回后可能无法恢复草稿';
    }
    function changed(record=true,old) {
      if(record && old)remember(old);
      if(!selected())current=tiles[0]?.index;
      if(!tiles.some(t=>t.index===other))other=null;
      const ids=new Set(tiles.map(t=>t.index));
      force=new Set([...force].filter(i=>ids.has(i)));
      issue=G.inspect(tiles,size,limit);storeDraft();render();
    }
    function mutate(fn) {
      const s=snapshot(), before=tiles;
      tiles=fn(tiles);
      if(tiles===before)return;
      changed(true,s);
    }
    function schedule(){if(!closed && !frame)frame=requestAnimationFrame(()=>{frame=0;paint();});}
    function dispose(){
      closed=true;observer.disconnect();cancelAnimationFrame(frame);imageToken++;
      if(bitmap){bitmap.onload=null;bitmap.onerror=null;bitmap.removeAttribute('src');}
    }
    function loadImage(item) {
      layer=item;
      if(bitmap){bitmap.onload=null;bitmap.onerror=null;bitmap.removeAttribute('src');}
      bitmap=new Image();
      const token=++imageToken;
      bitmap.onload=()=>{if(!closed && token===imageToken)schedule();};
      bitmap.onerror=()=>{if(!closed && token===imageToken)q('.te-status').textContent='底图加载失败，可继续编辑或切换底图重试';};
      if(item?.url)bitmap.src=item.url;
      schedule();
    }
    function viewport() {
      const width=canvas.clientWidth,height=canvas.clientHeight;
      const fit=Math.min(width/size[0],height/size[1])*.96,k=Math.max(0.000001,fit*view.zoom);
      return {width,height,k,x:(width-size[0]*k)/2+view.x,y:(height-size[1]*k)/2+view.y};
    }
    const imagePoint=p=>[(p[0]-trans.x)/trans.k,(p[1]-trans.y)/trans.k];
    function point(e) {
      const r=canvas.getBoundingClientRect();
      return [(e.clientX-r.left)*canvas.clientWidth/r.width,(e.clientY-r.top)*canvas.clientHeight/r.height];
    }
    function zoom(focus,ratio) {
      trans=viewport();const src=imagePoint(focus);
      view.zoom=G.bounds(view.zoom*ratio,.5,24);trans=viewport();
      view.x+=focus[0]-(trans.x+src[0]*trans.k);
      view.y+=focus[1]-(trans.y+src[1]*trans.k);
      schedule();
    }
    function status(t) {
      if(t.mode==='interpolate')return 'interpolate';
      if(modified(t)||t.patch)return 'edited';
      const x=options.states?.get(t.index);
      return x?(['ready','covered'].includes(x)?'done':'failed'):'normal';
    }
    function paint(){
      trans=viewport();const {width:w,height:h,k,x,y}=trans;
      if(!w||!h)return;
      const dpr=Math.min(devicePixelRatio||1,2,Math.sqrt(2500000/(w*h)));
      if(canvas.width!==Math.round(w*dpr)||canvas.height!==Math.round(h*dpr)){canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);}
      ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);
      ctx.fillStyle='#394340';ctx.fillRect(x,y,size[0]*k,size[1]*k);
      if(bitmap?.complete && bitmap.naturalWidth)ctx.drawImage(bitmap,x,y,size[0]*k,size[1]*k);
      function rect(r,color,fill=false) {
        const a=x+r[0]*k,b=y+r[1]*k,c=(r[2]-r[0])*k,d=(r[3]-r[1])*k;
        if(fill){ctx.fillStyle=color;ctx.fillRect(a,b,c,d);}else{ctx.strokeStyle=color;ctx.strokeRect(a,b,c,d);}
      }
      const special=new Set([current,other]);
      for(const t of tiles){
        const state=status(t);
        if(state!=='normal')rect(t.core,colors[state]+'30',true);
        ctx.lineWidth=1.3;rect(t.core,colors[state]);
        if(!special.has(t.index) && !force.has(t.index))continue;
        rect(t.core,colors.selected+'32',true);
        ctx.lineWidth=2.6;rect(t.core,colors.selected);
      }
      for(const r of issue?.gaps||[])rect(r,'#ff563487',true);
      for(const r of issue?.overlaps||[])rect(r,'#ffd16186',true);
      const ids=new Set([...(issue?.short||[]),...(issue?.unsafe||[])]);
      for(const t of tiles)if(ids.has(t.index)){ctx.setLineDash([5,3]);rect(t.box,'#ff654f');ctx.setLineDash([]);}
      const t=selected();
      if(t){
        ctx.setLineDash([6,4]);ctx.lineWidth=2;rect(t.box,'#a6f2de');ctx.setLineDash([]);
        if(tool==='context'){
          ctx.setLineDash([]);
          for(const i of [0,1,2,3]){
            const a=i%2,center=[(t.box[0]+t.box[2])/2,(t.box[1]+t.box[3])/2];center[a]=t.box[i];
            ctx.beginPath();ctx.arc(x+center[0]*k,y+center[1]*k,7,0,Math.PI*2);ctx.fillStyle='#a6f2de';ctx.fill();ctx.strokeStyle='#294d40';ctx.stroke();
          }
        }
        if(tool==='rect') for(const i of [0,2])for(const j of [1,3]){
          ctx.beginPath();ctx.arc(x+t.core[i]*k,y+t.core[j]*k,6,0,2*Math.PI);ctx.fillStyle=colors.selected;ctx.fill();ctx.strokeStyle='#443d2d';ctx.stroke();
        }
      }
      if(drag?.preview){ctx.setLineDash([5,4]);rect(drag.preview,colors.selected);ctx.setLineDash([]);}
      q('.te-scale').textContent=Math.round(view.zoom*100)+'%';
    }
    function focusTile(t) {
      if(view.zoom<=1){view.x=0;view.y=0;return;}
      const r=t.core;
      trans=viewport();
      const middle=[(r[0]+r[2])/2,(r[1]+r[3])/2];
      view.x=(size[0]/2-middle[0])*trans.k;view.y=(size[1]/2-middle[1])*trans.k;
    }
    function select(id,pan=false) {
      if(other==='pick' && current!==id)other=id;
      else {current=id;other=null;}
      page=Math.floor(Math.max(0,tiles.findIndex(t=>t.index===id))/30);
      if(pan && selected())focusTile(tiles.find(t=>t.index===id));
      render();
    }
    function render(){
      const t=selected();
      const changedTiles=tiles.filter(t=>modified(t)||force.has(t.index));
      const covered=G.coveredByPatches(tiles);
      const callable=t=>t.mode!=='interpolate' && !covered.has(t.index);
      const calls=(repair?changedTiles:tiles).filter(callable).length;
      const live=new Set(tiles.map(t=>t.index));
      const removed=original.some(t=>!live.has(t.index));
      const canSubmit=issue.ok && (!repair||changedTiles.length||removed);
      q('[data-tile=apply]').disabled=pending||!canSubmit;
      q('[data-tile=undo]').disabled=!undo.length;q('[data-tile=redo]').disabled=!redo.length;
      q('[data-tile=fix]').disabled=issue.ok;
      screen.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.tool===tool));
      q('.te-hint').textContent=other==='pick'?'点选一个共用完整边的相邻块，再点「合并所选」。':({seams:'拖动内部切线调整两侧边界。点图块可查看参数。',rect:'拖动角柄调整大小，拖动块内部移动。虚线为含重叠的输入范围。',context:'拖动虚线边缘的圆点改变本块重叠范围。核心边界保持固定。',draw:'从一个角拖到对角，创建基础图块。',patch:'拖出补丁范围，补丁将覆盖跨缝区域。',pan:'拖动画布平移，滚轮或双指缩放。'})[tool];
      q('.te-budget').textContent=tiles.length+' 块 · 最多 '+calls+' 次本级生图 + '+(tiles.some(callable)?1:0)+' 次验收（首轮）';
      const problems=[[issue.gaps.length,'处缺口'],[issue.overlaps.length,'处核心交叠'],[issue.short.length,'块缺少重叠'],[issue.unsafe.length,'块超出安全尺寸']].filter(x=>x[0]);
      q('.te-issues').textContent=problems.length?problems.map(a=>a.join(' ')).join(' · '):'全图已覆盖，尺寸与重叠校验通过';
      q('.te-issues').classList.toggle('invalid',!issue.ok);
      const pages=Math.max(1,Math.ceil(tiles.length/30));page=G.bounds(page,0,pages-1);
      q('.te-count').textContent='('+tiles.length+')';
      q('.te-pages').hidden=pages===1;q('.te-pages output').textContent=(page+1)+' / '+pages;
      q('.te-list').innerHTML=tiles.slice(page*30,page*30+30).map(t=>button('select','#'+(t.index+1)+(t.patch?' 补丁':''),'data-index="'+t.index+'" data-state="'+status(t)+'" aria-pressed="'+(t.index===current||t.index===other)+'" title="'+esc(names[status(t)])+'"')).join('');
      q('.te-inspector').innerHTML=t?'<h2>图块 #'+(t.index+1)+'</h2><span class="te-coords">'+t.core.join(' · ')+' px</span><label>执行方式<select class="te-mode">'+[['auto','自动识别'],['model','模型精绘'],['interpolate','平滑插值']].map(([k,v])=>'<option value="'+k+'" '+(t.mode===k?'selected':'')+'>'+v+'</option>').join('')+'</select></label><label>重叠宽度（输入像素）<input class="te-pad" type="number" min="0" max="'+Math.max(...size)+'" placeholder="'+G.margins(t).join(' / ')+'"></label><label>专属补充说明<textarea class="te-note" rows="2" maxlength="4000">'+esc(t.note)+'</textarea></label><div class="te-actions">'+[['splitX','左右拆块'],['splitY','上下拆块'],['col','整图加列'],['row','整图加行'],['dropCol','移除列线'],['dropRow','移除行线'],['merge',typeof other==='number'?'合并所选':'选相邻块合并'],['del','删除图块']].map(([k,v])=>button(k,v)).join('')+'</div>'+(repair?'<label class="te-check"><input type="checkbox" class="te-force" '+(force.has(t.index)?'checked':'')+'>按原范围重绘本块</label>':''):'<p>使用「画块」绘制矩形，或一键修正空白区域。</p>';
      schedule();
    }
    function setField(t,fields){mutate(ts=>ts.map(a=>a.index===t.index?{...a,...fields}:a));}
    screen.addEventListener('change',e=>{
      const t=selected();
      if(e.target.matches('.te-layer'))return loadImage(panes[+e.target.value]);
      if(!t)return;
      if(e.target.matches('.te-pad')){
        const n=e.target.valueAsNumber;
        if(Number.isInteger(n)&&n>=0&&n<=Math.max(...size))setField(t,{box:G.applyCore(t,t.core,size,Array(4).fill(n)).box});
      } else if(e.target.matches('.te-mode'))setField(t,{mode:e.target.value});
      else if(e.target.matches('.te-force')){const s=snapshot();if(e.target.checked)force.add(t.index);else force.delete(t.index);changed(true,s);}
    });
    let editingNote=false;
    screen.addEventListener('focusin',e=>{if(e.target.matches('.te-note'))editingNote=false;});
    screen.addEventListener('input',e=>{
      const t=selected();
      if(t && e.target.matches('.te-note')){
        if(!editingNote){remember(snapshot());editingNote=true;}
        tiles=tiles.map(a=>a.index===t.index?{...a,note:e.target.value}:a);
        storeDraft();q('[data-tile=undo]').disabled=false;
        if(repair && issue.ok)q('[data-tile=apply]').disabled=false;
      }
    });
    screen.addEventListener('click',async e=>{
      const b=e.target.closest('[data-tile]');if(!b||pending)return;
      const t=selected(),action=b.dataset.tile;
      try{
        if(action==='select')return select(+b.dataset.index,true);
        if(action==='tool'){tool=b.dataset.tool;other=null;render();return;}
        if(action==='fit'){view={zoom:1,x:0,y:0};schedule();return;}
        if(action==='plus'||action==='minus'){zoom([canvas.clientWidth/2,canvas.clientHeight/2],action==='plus'?1.4:1/1.4);return;}
        if(action==='prev'||action==='next'){page+=action==='next'?1:-1;render();return;}
        if(action==='undo'&&undo.length){redo.push(snapshot());restore(undo.pop());return;}
        if(action==='redo'&&redo.length){undo.push(snapshot());restore(redo.pop());return;}
        if(action==='reset'){mutate(()=>copy(original));return;}
        if(action==='fix'){mutate(ts=>G.fix(ts,size,limit));return;}
        if(action==='apply'){
          if(!issue.ok)return;
          pending=true;screen.setAttribute('aria-busy','true');
          try{
            await StudioFeedback.runButton(b,async()=>{
              await submit(tiles.map(normalized),[...force]);
              if(!closed){save(key,null);await back();await options.onApplied?.();}
            });
          }
          finally{pending=false;if(!closed){screen.removeAttribute('aria-busy');render();}}
          return;
        }
        if(!t)return;
        if(action==='merge'){
          if(typeof other!=='number'){other='pick';render();return;}
          const joined=G.merge(t,tiles.find(n=>n.index===other),size);
          if(!joined)throw Error('请选择共用一条完整边且类型相同的相邻块。');
          mutate(ts=>ts.filter(n=>n.index!==other).map(n=>n.index===current?joined:n));other=null;return;
        }
        if(action==='dropCol'||action==='dropRow'){
          const axis=action==='dropCol'?0:1;
          const line=t.core[axis+2]<size[axis]?t.core[axis+2]:t.core[axis];
          const partners=new Set(),replacements=new Map();
          const left=tiles.filter(n=>!n.patch && n.core[axis+2]===line),right=tiles.filter(n=>!n.patch && n.core[axis]===line);
          if(!left.length||left.length!==right.length)throw Error('该处没有可整行或整列移除的公共切线，请选择相邻块合并。');
          for(const n of left){
            const partner=right.find(r=>r.core[1-axis]===n.core[1-axis] && r.core[3-axis]===n.core[3-axis]);
            if(!partner)throw Error('该切线两侧已有局部拆分，请逐对合并。');
            partners.add(partner.index);replacements.set(n.index,G.merge(n,partner,size));
          }
          mutate(ts=>ts.filter(n=>!partners.has(n.index)).map(n=>replacements.get(n.index)||n));return;
        }
        if(action==='del'){mutate(ts=>ts.filter(n=>n.index!==current));return;}
        if(['col','row','splitX','splitY'].includes(action)){
          const axis=['col','splitX'].includes(action)?0:1,all=['col','row'].includes(action),pos=Math.floor((t.core[axis]+t.core[axis+2])/2);
          let id=G.nextId(tiles);
          mutate(ts=>ts.flatMap(n=>(n.index===t.index || (all&&!n.patch))?G.split(n,axis,pos,id++,size):[n]));
        }
      }catch(error){q('.te-status').textContent=error.message;}
    });
    function hit(p){return [...tiles].reverse().find(t=>G.inside(t.core,...p));}
    function grip(p,t) {
      const r=t.core,near=18/trans.k;
      const i=Math.abs(p[0]-r[0])<Math.abs(p[0]-r[2])?0:2,j=Math.abs(p[1]-r[1])<Math.abs(p[1]-r[3])?1:3;
      return Math.abs(p[0]-r[i])<=near && Math.abs(p[1]-r[j])<=near?[i,j]:null;
    }
    function seam(p){
      let best=null,distance=16/trans.k;
      for(const {core:r,patch} of tiles)if(!patch)for(const axis of [0,1]){
        if(p[1-axis]<r[1-axis]-distance || p[1-axis]>r[3-axis]+distance)continue;
        for(const v of [r[axis],r[axis+2]]){
          const d=Math.abs(p[axis]-v);
          if(v>0 && v<size[axis] && d<distance){best={axis,value:v};distance=d;}
        }
      }
      return best;
    }
    function pair(){const [a,b]=[...pointers.values()];return {mid:[(a[0]+b[0])/2,(a[1]+b[1])/2],dist:Math.max(1,Math.hypot(a[0]-b[0],a[1]-b[1]))};}
    canvas.addEventListener('pointerdown',e=>{
      if(pending||e.button!==0)return;e.stopPropagation();e.preventDefault();canvas.focus({preventScroll:true});
      trans=viewport();const screenPoint=point(e),p=imagePoint(screenPoint);
      canvas.setPointerCapture(e.pointerId);pointers.set(e.pointerId,screenPoint);
      if(pointers.size===2){
        if(drag){tiles=base.tiles;current=base.current;drag=null;}
        pinch=pair();schedule();return;
      }
      if(pointers.size>2)return;
      base=snapshot();const tile=hit(p);
      const corner=tool==='rect' && selected()?grip(p,selected()):null;
      let edge=null;
      if(tool==='context' && selected()){
        const t=selected(),r=t.box;
        let distance=22/trans.k;
        for(const side of [0,1,2,3]){
          const axis=side%2,mid=(r[1-axis]+r[3-axis])/2;
          const d=Math.hypot(p[axis]-r[side],p[1-axis]-mid);
          if(d<=distance){edge=side;distance=d;}
        }
      }
      const target=corner||edge!==null?selected():tile;
      drag={id:e.pointerId,start:p,pixel:screenPoint,view:{...view},idx:target?.index,corner,edge,line:tool==='seams'?seam(p):null,moved:false};
    });
    canvas.addEventListener('pointermove',e=>{
      if(!pointers.has(e.pointerId))return;
      const s=point(e);pointers.set(e.pointerId,s);
      if(pinch && pointers.size===2){
        const now=pair();zoom(pinch.mid,now.dist/pinch.dist);view.x+=now.mid[0]-pinch.mid[0];view.y+=now.mid[1]-pinch.mid[1];pinch=now;schedule();return;
      }
      if(!drag||drag.id!==e.pointerId)return;
      const dx=s[0]-drag.pixel[0],dy=s[1]-drag.pixel[1];
      if(!drag.moved && Math.hypot(dx,dy)<4)return;
      drag.moved=true;const p=imagePoint(s);
      if(tool==='pan'){view.x=drag.view.x+dx;view.y=drag.view.y+dy;}
      else if(tool==='seams' && drag.line){const {axis,value}=drag.line;tiles=G.moveLine(base.tiles,axis,value,p[axis],size);}
      else if(tool==='context' && drag.edge!==null){
        const i=drag.edge,t=base.tiles.find(t=>t.index===drag.idx),box=t.box.slice();
        box[i]=G.bounds(Math.round(p[i%2]),i<2?0:t.core[i],i<2?t.core[i]:size[i%2]);
        tiles=base.tiles.map(n=>n.index===t.index?{...t,box}:n);
      } else if(tool==='draw'||tool==='patch'){
        const r=[Math.min(drag.start[0],p[0]),Math.min(drag.start[1],p[1]),Math.max(drag.start[0],p[0]),Math.max(drag.start[1],p[1])];
        drag.preview=r.map((v,i)=>G.bounds(Math.round(v),0,size[i%2]));
      } else if(tool==='rect' && drag.idx!=null){
        const t=base.tiles.find(t=>t.index===drag.idx),r=t.core.slice();current=t.index;
        if(drag.corner)for(const i of drag.corner)r[i]=G.bounds(Math.round(p[i%2]),i<2?0:r[i-2]+1,i<2?r[i+2]-1:size[i%2]);
        else for(const a of [0,1]){const delta=G.bounds(Math.round(p[a]-drag.start[a]),-r[a],size[a]-r[a+2]);r[a]+=delta;r[a+2]+=delta;}
        tiles=base.tiles.map(n=>n.index===current?G.applyCore(t,r,size):n);
      }
      schedule();
    });
    function finish(e,cancel){
      if(!pointers.delete(e.pointerId))return;
      if(pinch){if(pointers.size<2)pinch=null;return;}
      if(!drag||drag.id!==e.pointerId)return;
      const d=drag;drag=null;
      if(cancel){tiles=base.tiles;current=base.current;render();return;}
      if(!d.moved){const tile=hit(d.start);if(tile)select(tile.index);return;}
      if(d.preview && G.area(d.preview)>0){current=G.nextId(tiles);tiles=[...tiles,G.make(current,d.preview,size,8,tool==='patch')];}
      if(tiles!==base.tiles)changed(true,base);else render();
    }
    canvas.addEventListener('pointerup',e=>finish(e,false));
    canvas.addEventListener('pointercancel',e=>finish(e,true));
    canvas.addEventListener('lostpointercapture',e=>finish(e,true));
    canvas.addEventListener('wheel',e=>{e.preventDefault();zoom(point(e),Math.exp(-G.bounds(e.deltaY,-150,150)*.006));},{passive:false});
    canvas.addEventListener('keydown',e=>{
      if(['ArrowLeft','ArrowRight'].includes(e.key)&&tiles.length){e.preventDefault();const i=tiles.findIndex(t=>t.index===current);select(tiles[G.bounds(i+(e.key==='ArrowRight'?1:-1),0,tiles.length-1)].index,true);}
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();q('[data-tile='+(e.shiftKey?'redo':'undo')+']').click();}
    });
    issue=G.inspect(tiles,size,limit);render();loadImage(layer);
    q('.te-status').textContent=valid?'已恢复未提交草稿':'';
    return screen;
  }
  return {launch,draftKey,read,save,normalized};
})();
