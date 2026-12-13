"use strict";
globalThis.StudioFolders=(function folders(){
  const pages=new Map(),nodes=new Map(),originNames=new Map(),anchors=new Map(),expanded=new Set(['']),pendingFrame=new WeakMap();
  const root={id:'',name:'资产'},key=()=>S.coll||'',flow=k=>k.startsWith('~');
  const recentGrids=new Map(),gridPaint=new WeakMap();
  const desktopIndex=globalThis.matchMedia?.('(min-width: 860px) and (min-aspect-ratio: 4/3)');
  let observer,revision=0,backFrame=false,serverRevision=null,dirty=false;
  function page(k){
    if(!pages.has(k))pages.set(k,{folders:[],assets:[],tasks:{},errors:{},loaded:{},total:{},rev:0});
    return pages.get(k);
  }
  function node(id){return id?nodes.get(id):root;}
  function remember(f){
    const prev=nodes.get(f.id);
    nodes.set(f.id,{...prev,...f,template:f.template_id||null});
  }
  function path(k){
    if(flow(k))return [root,{id:k,name:k==='~all'?'全部作品':k==='~inbox'?'待整理':`来源 · ${tpl(k.slice(8))?.name||originNames.get(k.slice(8))||node('tpl-'+k.slice(8))?.name||(k.slice(8)?'历史模板':'无模板')}`}];
    const result=[],visited=new Set();
    let f=node(k);
    while(f?.id&&!visited.has(f.id)){result.unshift(f);visited.add(f.id);f=node(f.parent_id);}
    return [root,...result];
  }
  function button(act,label,symbol,id='',extra=''){
    return `<button type="button" class="icon-btn dir-icon" data-dir="${act}" data-id="${esc(id)}" aria-label="${esc(label)}" title="${esc(label)}" ${extra}>${icon(symbol,20)}</button>`;
  }
  function crumbs(k){
    const trail=path(k);
    if(trail.length<2)return '';
    const last=trail.length-1;
    return `<nav aria-label="目录路径" class="dir-crumbs">${trail.map((n,i)=>{
      const part=i===last?`<strong aria-current="page" title="${esc(n.name)}">${esc(n.name)}</strong>`:
        `<button type="button" data-dir="ancestor" data-id="${esc(n.id)}" title="${esc(n.name)}">${esc(n.name)}</button>`;
      return `${i===1&&last>2?button('path','完整路径','more'):''}<span class="dir-crumb-step${i>0&&i<last-1?' dir-crumb-middle':''}">${i?icon('chevr',13):''}${part}</span>`;
    }).join('')}</nav>`;
  }
  function url(k,type,offset,limit){
    const mode=k==='~all'?'all':k==='~inbox'?'inbox':k.startsWith('~origin:')?'origin':'folder';
    return `/api/library?view=${mode}&part=${type}&folder=${encodeURIComponent(flow(k)?'':k)}&origin=${encodeURIComponent(mode==='origin'?k.slice(8):'')}&${type==='assets'?'asset_offset':'folder_offset'}=${offset}&limit=${limit}`;
  }
  function active(){return S.tab==='works'&&(!!S.coll||S.worksTab==='generated');}
  function currentPart(k,t){return active()&&(key()===k||(!key()&&k==='~all'&&t==='assets'));}
  function load(k,type,more=false,limit=30,force=false){
    const p=page(k);
    if(p.tasks[type])return p.tasks[type];
    if(!more&&!force&&p.loaded[type])return Promise.resolve(p);
    if(more&&p.loaded[type]&&p[type].length>=p.total[type])return Promise.resolve(p);
    const offset=more?p[type].length:0;
    const request=StudioService.api(url(k,type,offset,limit),{background:true}).then(data=>{
      if(p.tasks[type]!==request)return p;
      (data.path||[]).forEach(remember);
      const list=data[type]||[];
      if(type==='folders')list.forEach(remember);else StudioService.ingestLibrary(list);
      const ids=list.map(x=>x.id);
      if(!more&&force&&p[type].length>limit&&ids.join()===p[type].slice(0,limit).join()){
        p[type]=p[type].slice(0,data[type==='assets'?'asset_total':'folder_total']);
      }else p[type]=[...new Set(more?[...p[type],...ids]:ids)];
      p.total[type]=data[type==='assets'?'asset_total':'folder_total'];p.loaded[type]=true;delete p.errors[type];p.rev++;revision++;
      return p;
    }).catch(error=>{
      if(p.tasks[type]===request){
        p.rev++;
        if(error.name!=='AbortError'){p.errors[type]={message:error.message,more,limit};if(currentPart(k,type))StudioService.pageConnection(false);}
      }
      throw error;
    }).finally(()=>{
      if(p.tasks[type]===request)delete p.tasks[type];
      if(currentPart(k,type))draw();
      if(type==='folders'&&!currentPart(k,type))refreshTrees();
    });
    p.tasks[type]=request;
    if(currentPart(k,type)){p.rev++;draw();}
    return request;
  }
  function retry(k,type){
    const failed=page(k).errors[type];
    return load(k,type,failed?.more||false,failed?.limit||30,true);
  }
  function required(k,force=false){
    const tasks=[];
    if(!flow(k))tasks.push(load(k,'folders',false,30,force));
    if(k)tasks.push(load(k,'assets',false,30,force));
    else tasks.push(load('~all','assets',false,10,force));
    return Promise.all(tasks).then(()=>{if(currentPart(k,'assets'))StudioService.pageConnection(true);});
  }
  function card(id){
    const f=node(id),cover=f.covers?.[0],kind=f.template_id?'book':'folder';
    const meta=[f.child_count?`${f.child_count} 个子目录`:'',`${f.image_count??0} 张作品`].filter(Boolean).map(v=>`<span>${esc(v)}</span>`).join(' ');
    return `<button type="button" class="coll dir-card" data-dir="open" data-id="${esc(id)}"><span class="dir-card-mark" aria-hidden="true">${icon(kind,23)}</span><span class="dir-card-text"><span class="coll-name" title="${esc(f.name)}">${esc(f.name)}</span><span class="coll-meta" title="作品数包含子目录">${meta}</span></span>${folderCoverImage(cover,'dir-card-sample')}</button>`;
  }
  function layout(){
    const k=key(),normal=!flow(k);
    const actions=button('tree','目录索引','layers')+(normal?button('create','新建文件夹','folderplus'):'')+button('select','选择作品','select')+(flow(k)?button('filter','筛选作品来源','sliders'):'')+(k&&normal?button('menu','文件夹操作','more',k):'');
    const title=k?esc(node(k)?.name||path(k).at(-1)?.name||'资产'):'资产';
    const header=k?`<header class="top dir-heading">${button('up','返回上一级','back')}<h1>${title}</h1><span class="grow"></span>${actions}</header><div class="banner-slot"></div>`:topBar(title,actions);
    return `${header}${!k?worksSegments():''}<div class="dir-workspace"><aside class="dir-side" aria-label="作品目录"><h2 class="dir-index-title">目录索引</h2><nav class="dir-index" aria-label="浏览文件夹"></nav></aside><div class="scroll dir-scroll">${k?'<div id="dir-path"></div>':''}${!k?`<div class="section-h"><h2>最近生成</h2>${button('all','查看全部作品','chevr')}</div><div class="recent" id="recent"></div>`:''}${normal?'<div class="dir-section" data-section="folders" hidden><h2>文件夹</h2><span></span></div><div class="colls" id="colls"></div><div data-more-slot="folders"></div>':''}${k?'<div class="dir-section" data-section="assets" hidden><h2>作品</h2><span></span></div>':''}<div class="grid" id="grid"></div><div data-more-slot="assets"></div><div id="dir-empty"></div></div></div>`;
  }
  function moreButton(k,type){
    const p=page(k);
    if(p.tasks[type])return `<span role="status">正在读取${type==='folders'?'文件夹':'作品'}…</span>`;
    if(p.errors[type])return `<button class="secondary" data-dir="retry" data-type="${type}">${esc(p.errors[type].message)} · 重试</button>`;
    return p.loaded[type]&&p[type].length<p.total[type]?button('more','加载更多','chevd',k,`data-type="${type}"`):'';
  }
  function setHTML(el,html){if(el&&el._dirHTML!==html){el.innerHTML=html;el._dirHTML=html;}}
  // A disclosure navigation, not an ARIA tree: names navigate; separate buttons
  // expand. Retain live buttons through refreshes so keyboard focus and motion survive.
  function refreshTrees(){
    if(!active()||document.hidden)return;
    if(desktopIndex?.matches)paintTree($('#page .dir-index'));
    paintTree(topSheet()?.querySelector('.dir-navigation[data-index]'));
  }
  function paintTree(host){
    if(!host)return;
    const needed=[],focused=host.contains(document.activeElement)?document.activeElement:null;
    if(!host.firstElementChild)host.innerHTML=`<button type="button" class="dir-tree-name dir-tree-home" data-dir="ancestor" data-id="">${icon('layers',18)}资产总览</button><ul class="dir-tree-level"></ul>`;
    const k=key(),trail=flow(k)?[]:path(k).slice(1),childOf=new Map(trail.map(f=>[f.parent_id||'',f.id]));
    const location=JSON.stringify(trail.map(f=>f.id));
    const reveal=host.dataset.location!==location;
    if(reveal){
      for(const f of trail.slice(0,-1))expanded.add(f.id);
      host.dataset.location=location;
    }
    const home=host.firstElementChild;
    if(!k)home.setAttribute('aria-current','page');else home.removeAttribute('aria-current');
    function level(list,parent){
      const p=page(parent),pin=childOf.get(parent);
      // A located folder can be beyond the loaded page. Show the server's path
      // without counting it twice or changing the next page's offset.
      const ids=pin&&!p.folders.includes(pin)?[pin,...p.folders]:p.folders;
      const old=new Map([...list.children].filter(e=>e.hasAttribute('data-branch')).map(e=>[e.dataset.branch,e]));
      let index=0;
      for(const id of ids){
        const f=node(id);if(!f)continue;
        let li=old.get(id);
        if(!li){
          li=document.createElement('li');li.dataset.branch=id;li.className='dir-branch';
          li.innerHTML='<div class="dir-tree-row"><button type="button" class="dir-tree-name" data-dir="open"></button></div>';
        }
        old.delete(id);
        const position=list.children[index++];
        if(position!==li)list.insertBefore(li,position||null);
        const row=li.firstElementChild,name=row.firstElementChild,child=pages.get(id);
        name.dataset.id=id;name.title=f.name;
        if(id===k)name.setAttribute('aria-current','page');else name.removeAttribute('aria-current');
        row.classList.toggle('on',id===k);
        row.classList.toggle('on-trail',childOf.has(id));
        setHTML(name,icon(f.template_id?'book':'folder',17)+`<span>${esc(f.name)}</span>`);
        const has=childOf.has(id)||(child?.loaded.folders?child.total.folders>0:(f.child_count??child?.total.folders??1)>0);
        const open=has&&expanded.has(id);
        row.setAttribute('aria-busy',String(!!(open&&child?.tasks.folders)));
        let toggle=row.lastElementChild!==name?row.lastElementChild:null;
        if(has){
          if(!toggle){row.insertAdjacentHTML('beforeend',button('expand','展开','chevr',id));toggle=row.lastElementChild;}
          const hint=`${open?'收起':'展开'}「${f.name}」`;
          toggle.setAttribute('aria-label',hint);toggle.title=hint;toggle.setAttribute('aria-expanded',String(open));
        }else if(toggle){
          if(toggle===focused)name.focus({preventScroll:true});
          toggle.remove();
        }
        if(open){
          if(!li.children[1])li.insertAdjacentHTML('beforeend','<ul class="dir-tree-level"></ul>');
          li.children[1].hidden=false;level(li.children[1],id);
        }else if(li.children[1])li.children[1].hidden=true;
      }
      for(const obsolete of old.values())obsolete.remove();
      // Loading/failure/action lives at this level, not in the gallery's global toast.
      let tail=list.querySelector(':scope > .dir-tree-tail');
      const error=p.errors.folders,unread=!p.loaded.folders&&!p.tasks.folders&&!error;
      if(unread)needed.push(parent);
      const loading=!!p.tasks.folders||unread;
      const more=p.loaded.folders&&p.folders.length<p.total.folders;
      const msg=loading?'正在读取…':error?'重试读取目录':more?`更多文件夹（${p.total.folders-p.folders.length}）`:'';
      if(msg){
        if(!tail){tail=document.createElement('li');tail.className='dir-tree-tail';list.append(tail);}
        setHTML(tail,loading?`<span role="status">${msg}</span>`:`<button type="button" data-dir="tree-${more&&!error?'more':'load'}" data-id="${esc(parent)}">${icon(error?'refresh':'chevd',15)}${msg}</button>`);
      }else tail?.remove();
    }
    level(host.lastElementChild,'');
    if(focused?.isConnected&&document.activeElement===document.body)focused.focus({preventScroll:true});
    for(const parent of needed)load(parent,'folders').catch(()=>{});
    if(reveal&&k){
      const current=host.querySelector('[aria-current="page"]');
      if(current)requestAnimationFrame(()=>{
        if(!current.isConnected||host.dataset.location!==location||!current.hasAttribute('aria-current'))return;
        const pane=host.closest('.dir-side,.sheet-body'),row=current.getBoundingClientRect(),r=pane?.getBoundingClientRect();
        if(r&&(row.top<r.top||row.bottom>r.bottom))pane.scrollTop+=(row.top-r.top-pane.clientHeight/3)/sc();
      });
    }
  }
  // Reuse only the two most recently visited, bounded grids. Their decoded
  // thumbnails and event targets survive a trip into a folder and back.
  function restoreGrids(box,k){
    const previous=recentGrids.get(k),current=[];
    for(const id of ['colls','recent','grid']){
      let grid=box.querySelector('#'+id);
      if(!grid)continue;
      const saved=previous?.find(el=>el.id===id);
      if(saved&&!saved.isConnected&&saved.childElementCount<=120){grid.replaceWith(saved);grid=saved;}
      current.push(grid);
    }
    recentGrids.delete(k);recentGrids.set(k,current);
    while(recentGrids.size>2)recentGrids.delete(recentGrids.keys().next().value);
  }
  function paintGrid(box,id,token,ids,markup){
    const grid=box.querySelector('#'+id);
    if(!grid||gridPaint.get(grid)===token)return;
    syncList(grid,ids,value=>value,markup);gridPaint.set(grid,token);
    if(ids.length>120)recentGrids.delete(key());
  }
  function draw(){
    const box=$('#page .dir-workspace');if(!box||!active()||pendingFrame.has(box))return;
    const schedule=()=>requestAnimationFrame(()=>{
      pendingFrame.delete(box);
      if(!box.isConnected||!active())return;
      const k=key(),p=page(k),recent=page('~all');
      if(StudioSelection.sweeping?.()&&!StudioSelection.canAppend?.())return;
      const token=[k,p.rev,recent.rev,revision].join('/');
      if(box.dataset.paint===token)return;
      box.dataset.paint=token;
      setHTML($('#dir-path',box),crumbs(k));
      if(!flow(k))paintGrid(box,'colls',token,p.folders,card);
      if(!k)paintGrid(box,'recent',token,recent.assets.slice(0,10),id=>tileHTML(img(id),'dir-recent'));
      paintGrid(box,'grid',token,p.assets,id=>tileHTML(img(id),'directory'));
      for(const el of $$('[data-more-slot]',box))setHTML(el,moreButton(k,el.dataset.moreSlot));
      setHTML($('#dir-empty',box),k&&!flow(k)&&p.loaded.assets&&p.loaded.folders&&!p.folders.length&&!p.assets.length?
        `<div class="dir-empty-card">${icon('folder',24)}<h2>这个文件夹还是空的</h2><button type="button" data-dir="add" data-id="${esc(k)}">${icon('imgplus',16)}添加已有作品</button></div>`:'');
      for(const h of $$('[data-section]',box)){
        const type=h.dataset.section,total=p.total[type];
        h.hidden=!p[type].length;
        h.firstElementChild.textContent=type==='folders'?(k?'子文件夹':'文件夹'):(flow(k)?'作品':'本层作品');
        h.lastElementChild.textContent=total==null?'':String(total);
      }
      refreshTrees();
      const heading=$('#page .top h1');if(k&&heading)heading.textContent=node(k)?.name||path(k).at(-1)?.name||'作品';
      StudioSelection.paint();
      if(typeof IntersectionObserver!=='undefined'){
        observer?.disconnect();
        observer=new IntersectionObserver(entries=>{for(const {target,isIntersecting} of entries)if(isIntersecting&&target.isConnected)load(k,target.dataset.type,true).catch(()=>{});},{root:$('.dir-scroll',box),rootMargin:'120px'});
        for(const el of $$('[data-dir="more"]',box))observer.observe(el);
      }
      restore(box,k);
    });
    pendingFrame.set(box,true);
    if(pageTransition)pageTransition.finished.catch(()=>{}).then(schedule);else schedule();
  }
  function mount(){
    if(!active())return;
    const box=$('#page .dir-workspace');if(!box)return;
    if(!box.dataset.mounted){restoreGrids(box,key());box.dataset.mounted='1';box.dataset.restore='1';required(key()).catch(()=>{});}
    draw();
  }
  desktopIndex?.addEventListener?.('change',refreshTrees);
  function saveAnchor(){
    const scroller=$('#page .scroll');if(!scroller)return;
    const y=scroller.getBoundingClientRect().top;
    const first=$$('.dir-card,.tile',scroller).find(el=>el.getBoundingClientRect().bottom>y);
    anchors.set([S.tab,S.worksTab,key()].join('/'),{top:scroller.scrollTop,id:first?.dataset.id,delta:first?first.getBoundingClientRect().top-y:0});
  }
  function restore(box,k){
    if(box.dataset.restore!=='1')return;
    const a=anchors.get([S.tab,S.worksTab,k].join('/'));if(!a){box.dataset.restore='';return;}
    const scroller=$('.dir-scroll',box);
    scroller.scrollTop=a.top;
    const el=a.id&&[...scroller.querySelectorAll('.dir-card,.tile')].find(e=>e.dataset.id===a.id);
    if(!el)return;
    box.dataset.restore='';
    const top=scroller.scrollTop;
    // Measure after the saved viewport has laid out its content-visibility cards.
    requestAnimationFrame(()=>{
      if(!el.isConnected||Math.abs(scroller.scrollTop-top)>2)return;
      const drift=el.getBoundingClientRect().top-scroller.getBoundingClientRect().top-a.delta;
      if(Math.abs(drift)>1)scroller.scrollTop+=drift/sc();
    });
  }
  async function open(id,direction=1){
    await closeOverlays();
    if(id===key()&&S.tab==='works'&&S.worksTab==='generated')return;
    saveAnchor();
    const previous={tab:S.tab,worksTab:S.worksTab,coll:S.coll};
    pushLayer('coll',()=>{
      if(!backFrame)saveAnchor();
      Object.assign(S,previous);
      if(!backFrame){backFrame=true;queueMicrotask(()=>{backFrame=false;worksTransition(-direction,renderPage);});}
    });
    layers.at(-1).directory=id;layers.at(-1).fromDirectory=previous.tab==='works'&&previous.worksTab==='generated'?(previous.coll||''):null;
    worksTransition(direction,()=>{S.tab='works';S.worksTab='generated';S.coll=id||null;renderPage();});
  }
  async function ancestor(id){
    if(id===key())return;
    await closeOverlays();
    const ix=layers.findLastIndex(l=>l.type==='coll'&&l.directory===id);
    if(ix>=0)return traverseHistory(()=>layers.length-1-ix);
    if(!id&&layers[0]?.type==='coll'&&layers[0].fromDirectory==='')return traverseHistory(()=>layers.length);
    return open(id,-1);
  }
  function applyMove(target,ids,previous,created){
    // A server receipt already confirms these positions even if the following page read stalls.
    const moved=new Set(ids.filter(id=>previous[id]!==target)),removedByFolder=new Map();
    for(const id of moved){
      const from=previous[id],art=img(id);
      if(from)removedByFolder.set(from,(removedByFolder.get(from)||0)+1);
      if(art){art.folder_id=target;art.coll=target;}
    }
    for(const [from,count] of removedByFolder){
      const p=pages.get(from);if(!p)continue;
      p.assets=p.assets.filter(id=>!moved.has(id));
      if(p.total.assets!=null)p.total.assets=Math.max(0,p.total.assets-count);
      p.rev++;
    }
    const byDate=(a,b)=>(img(b)?.created||0)-(img(a)?.created||0)||a.localeCompare(b);
    if(created){
      const parent=page(created.parent||'');
      if(!parent.folders.includes(target)){
        parent.folders.unshift(target);
        if(parent.total.folders!=null)parent.total.folders++;
        const summary=node(created.parent);if(summary?.child_count!=null)summary.child_count++;
      }
      const ordered=[...ids].sort(byDate);
      remember({id:target,name:created.name,parent_id:created.parent||null,template_id:null,created:Date.now()/1000,
        child_count:0,image_count:ordered.length,covers:ordered.slice(0,3)});
      const child=page(target);child.assets=ordered.slice(0,30);child.total.assets=ordered.length;child.total.folders=0;child.rev++;parent.rev++;
    }else if(moved.size){
      const dest=page(target);
      dest.assets=[...new Set([...dest.assets,...moved])].sort(byDate).slice(0,Math.max(30,dest.assets.length));
      if(dest.total.assets!=null)dest.total.assets+=moved.size;
      dest.rev++;
    }
    revision++;draw();
  }
  function invalidate(){
    for(const p of pages.values()){p.tasks={};p.loaded={};p.errors={};p.rev++;}
    revision++;
    return active()?required(key()):Promise.resolve();
  }
  function resume(){
    for(const p of pages.values())p.tasks={};
    return active()?required(key(),true):Promise.resolve();
  }
  return {active,layout,mount,draw,open,ancestor,page,node,path,button,crumbs,load,retry,refreshTrees,expanded,saveAnchor,applyMove,invalidate,resume,
    rememberOrigins(items){for(const item of items)originNames.set(item.id,item.title);},
    observeRevision(value){if(value==null)return;const old=serverRevision;serverRevision=value;if(old!=null&&old!==value){if(StudioSelection.active())dirty=true;else invalidate().catch(()=>{});}},
    changed(){revision++;if(dirty&&!StudioSelection.active()){dirty=false;invalidate().catch(()=>{});}draw();},items:kind=>kind==='dir-recent'?page('~all').assets.slice(0,10):page(key()).assets,
    reset(){observer?.disconnect();recentGrids.clear();pages.clear();nodes.clear();originNames.clear();anchors.clear();expanded.clear();expanded.add('');serverRevision=null;dirty=false;revision++;}};
})();
