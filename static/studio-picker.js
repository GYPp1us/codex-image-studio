"use strict";
const StudioPicker=(()=>{
  async function open(opt,store){
    const single=!!opt.single,selected=new Set(single?[]:(opt.refs||S.composer.refs));
    const initialCount=selected.size;
    const maxRefs=()=>typeof StudioChannels!=='undefined'&&typeof StudioChannels.maxReferences==='function'?StudioChannels.maxReferences():8;
    const pages={
      lib:{ids:[],offset:0,total:0,ready:false,busy:false,error:false,filter:'all'},
      works:{ids:[],offset:0,total:0,ready:false,busy:false,error:false,mode:'folders',folder:'',search:'',fallback:false,subfolders:[],path:[]},
    };
    const freq={items:[],loaded:false};
    const treeFolders=new Map(),treeChildren=new Map(),treeExpanded=new Set(['']);
    let tab=single?'works':'lib',disposed=false,observer=null,uploading=false,uploadIndex=0,uploadTotal=0,uploadController=null,worksReq=0,searchTimer=null;
    const uploadKey='reference-upload:'+uid('operation');
    const loadKey='reference-read:'+uid('operation');

    const L=openSheet({
      stack:true,
      cls:'reference-picker',
      title:opt.title||'选择参考图',
      html:`<div class="pk-topbar">
          <div class="seg" id="pk-seg" role="group" aria-label="参考图来源"><button type="button" data-pk="tab" data-v="lib">参考图库</button><button type="button" data-pk="tab" data-v="works">作品</button><span class="ind" aria-hidden="true"></span></div>
          <button type="button" class="secondary pk-upload" data-pk="upload" aria-label="从相册上传">${icon('upload',16)}<span class="pk-upload-label">上传</span></button>
          <input type="file" id="pk-file" hidden accept="image/png,image/jpeg,image/webp,image/tiff" ${single?'':'multiple'}>
        </div>
        <div class="pk-body">
          <aside class="pk-folder-side" id="pk-folder-side" hidden aria-label="作品文件夹索引"></aside>
          <div class="pk-scroll">
            <div class="pk-subbar" id="pk-lib-bar">
              <div class="pk-filter-pills">
                <button type="button" class="pk-chip on" data-pk="lib-filter" data-v="all">全部</button>
                <button type="button" class="pk-chip" data-pk="lib-filter" data-v="fav">收藏</button>
              </div>
              <span class="pk-hint-inline">点图预览${single?'':' · 右上角勾选'}</span>
            </div>
            <div class="pk-works-bar" id="pk-works-bar" hidden>
              <div class="pk-works-controls">
                <div class="pk-filter-pills">
                  <button type="button" class="pk-chip on" data-pk="works-nav" data-v="">文件夹</button>
                  <button type="button" class="pk-chip" data-pk="works-nav" data-v="~all">全部作品</button>
                  <button type="button" class="pk-chip" data-pk="works-nav" data-v="~inbox">待整理</button>
                </div>
                <label class="pk-search-box">${icon('search',14)}<input type="search" id="pk-search" placeholder="搜索文件夹或作品" autocomplete="off"></label>
              </div>
              <nav class="pk-crumbs" id="pk-crumbs" hidden aria-label="当前路径"></nav>
            </div>
            <section class="pk-freq-section" id="pk-frequent" hidden>
              <div class="pk-sec-head"><h3>常用参考图</h3><span class="muted small">按使用频次排序</span></div>
              <div class="pk-freq-row" id="pk-freq-row"></div>
            </section>
            <section class="pk-folder-section" id="pk-folders-sec" hidden>
              <div class="pk-sec-head"><h3 id="pk-folders-title">文件夹</h3><span class="muted small" id="pk-folders-count"></span></div>
              <div class="pk-folder-cards" id="pk-folder-cards"></div>
            </section>
            <div class="pk-gallery-section" hidden>
              <div class="pk-sec-head" id="pk-grid-head" hidden><h3 id="pk-grid-title">全部参考图</h3><span class="muted small" id="pk-grid-meta"></span></div>
              <div class="pick-grid" id="pk-grid"></div>
            </div>
            <p class="empty" id="pk-empty" hidden></p>
            <button type="button" class="secondary load-more" data-pk="more">加载更多</button>
          </div>
        </div>
        <footer class="pk-footer">
          ${single?'':'<div class="pk-selected-strip" id="pk-selected-strip" hidden></div>'}
          <div class="pk-footer-row">
            <span id="pk-count" aria-live="polite"></span>
            <button type="button" class="primary" id="pk-ok" data-pk="ok" ${single?'hidden':''}>加入</button>
          </div>
        </footer>`
    });

    const grid=$('#pk-grid',L),scroll=$('.pk-scroll',L),more=$('[data-pk="more"]',L),file=$('#pk-file',L);
    const side=$('#pk-folder-side',L),libBar=$('#pk-lib-bar',L),worksBar=$('#pk-works-bar',L);
    const freqSec=$('#pk-frequent',L),freqRow=$('#pk-freq-row',L);
    const foldersSec=$('#pk-folders-sec',L),folderCards=$('#pk-folder-cards',L);
    const crumbsEl=$('#pk-crumbs',L),gridHead=$('#pk-grid-head',L),selectedStrip=$('#pk-selected-strip',L);
    const gallerySection=$('.pk-gallery-section',L);
    const searchInput=$('#pk-search',L);

    function tileMarkup(im,{usage=0}={}){
      return `<div class="pick" data-id="${im.id}"><button type="button" class="pick-preview" data-pk="preview" data-id="${im.id}" aria-label="放大预览 ${esc(im.name)}"><img src="${src(im)}" alt="" loading="lazy" decoding="async"></button>${usage>0?`<span class="pk-usage-badge">×${usage}</span>`:''}${single?'':`<button type="button" class="ck" data-pk="select" data-id="${im.id}" aria-label="选择 ${esc(im.name)}">${icon('check',13)}</button>`}</div>`;
    }

    function syncSelectionMarks(container){
      if(!container)return;
      for(const tile of container.children){
        const on=selected.has(tile.dataset.id);
        tile.classList.toggle('on',on);
        tile.querySelector('.ck')?.setAttribute('aria-pressed',String(on));
      }
    }

    function renderTreeBranch(parentId=''){
      const kids=treeChildren.get(parentId)||[];
      if(!kids.length)return '';
      const activeFolder=pages.works.folder;
      return kids.map(id=>{
        const f=treeFolders.get(id);if(!f)return '';
        const isOpen=treeExpanded.has(id);
        const active=activeFolder===id;
        return `<div class="pk-tree-branch"><div class="pk-tree-row${active?' on':''}">
          <button type="button" class="pk-tree-exp" data-pk="tree-toggle" data-id="${esc(id)}" aria-label="${isOpen?'收起':'展开'}" aria-expanded="${isOpen}">${icon(isOpen?'chevd':'chevr',13)}</button>
          <button type="button" class="pk-tree-btn" data-pk="works-folder" data-id="${esc(id)}" aria-current="${active?'true':'false'}">${icon(f.template_id?'book':'folder',15)}<span>${esc(f.name)}</span><em>${f.image_count??0}</em></button>
        </div>${isOpen?renderTreeBranch(id):''}</div>`;
      }).join('');
    }

    function paintFolderSidebar(){
      const showSide=tab==='works'&&!pages.works.fallback;
      side.hidden=!showSide;
      if(!showSide)return;
      const cur=pages.works.folder;
      const html=`<div class="pk-tree-quick">
          <button type="button" class="pk-tree-btn${cur==='~all'?' on':''}" data-pk="works-nav" data-v="~all">${icon('layers',15)}<span>全部作品</span></button>
          <button type="button" class="pk-tree-btn${cur==='~inbox'?' on':''}" data-pk="works-nav" data-v="~inbox">${icon('folder',15)}<span>待整理</span></button>
          <button type="button" class="pk-tree-btn${cur===''?' on':''}" data-pk="works-nav" data-v="">${icon('grid',15)}<span>全部文件夹</span></button>
        </div>
        <div class="pk-tree-list">${renderTreeBranch('')||'<p class="pk-tree-empty">暂无子文件夹</p>'}</div>`;
      if(side.dataset.html!==html){side.innerHTML=html;side.dataset.html=html;hydrateIcons(side);}
    }

    function paintCrumbs(){
      const w=pages.works;
      const show=tab==='works'&&!w.fallback&&!!w.folder&&!w.folder.startsWith('~');
      crumbsEl.hidden=!show;
      if(!show)return;
      const trail=[{id:'',name:'作品'},...(w.path||[])];
      crumbsEl.innerHTML=trail.map((node,i)=>i===trail.length-1
        ?`<strong>${esc(node.name)}</strong>`
        :`<button type="button" data-pk="works-folder" data-id="${esc(node.id)}">${esc(node.name)}</button><span aria-hidden="true">›</span>`
      ).join('');
    }

    function paintFoldersGrid(){
      const w=pages.works;
      const list=tab==='works'&&!w.fallback&&!w.folder.startsWith('~')?w.subfolders:[];
      foldersSec.hidden=!list.length;
      if(!list.length)return;
      $('#pk-folders-title',L).textContent=w.folder?'子文件夹':'文件夹';
      $('#pk-folders-count',L).textContent=`${list.length} 个`;
      const html=list.map(f=>{
        return `<button type="button" class="pk-folder-card" data-pk="works-folder" data-id="${esc(f.id)}">
          <span class="pk-folder-cover" aria-hidden="true">${folderCoverImage(f.covers?.[0])}${icon(f.template_id?'book':'folder',22)}</span>
          <span class="pk-folder-info"><b>${esc(f.name)}</b><small>${f.image_count??0} 张</small></span>
        </button>`;
      }).join('');
      if(folderCards.dataset.html!==html){folderCards.innerHTML=html;folderCards.dataset.html=html;hydrateIcons(folderCards);}
    }

    function paintFrequent(){
      const show=tab==='lib'&&pages.lib.filter==='all'&&freq.items.length>0;
      freqSec.hidden=!show;
      if(!show)return;
      syncList(freqRow,freq.items,item=>item.id,item=>{
        const im=store.asset(item.id)||item;
        return tileMarkup(im,{usage:item.usage_count||0});
      });
      syncSelectionMarks(freqRow);
    }

    function paintSelectedStrip(){
      if(single||!selectedStrip)return;
      const ids=[...selected];
      selectedStrip.hidden=!ids.length;
      if(!ids.length){selectedStrip.innerHTML='';return;}
      syncList(selectedStrip,ids,id=>id,id=>{
        const im=store.asset(id);
        return `<button type="button" class="pk-sel-thumb" data-id="${esc(id)}" data-pk="select" aria-label="取消选择 ${esc(im?.name||id)}">${im?`<img src="${src(im)}" alt="">`:'<span>图</span>'}<i>${icon('x',10)}</i></button>`;
      });
    }

    function paint(){
      if(disposed)return;
      const page=pages[tab],cap=maxRefs();
      libBar.hidden=tab!=='lib';
      worksBar.hidden=tab!=='works';
      $$('[data-pk="lib-filter"]',L).forEach(b=>b.classList.toggle('on',b.dataset.v===pages.lib.filter));
      $$('[data-pk="works-nav"]',L).forEach(b=>{
        const v=b.dataset.v;
        const on=v===''?(!pages.works.folder||!pages.works.folder.startsWith('~')):pages.works.folder===v;
        b.classList.toggle('on',on);
      });
      paintFolderSidebar();
      paintCrumbs();
      paintFrequent();
      paintFoldersGrid();

      const items=page.ids.map(id=>store.asset(id)).filter(Boolean);
      gallerySection.hidden=!items.length;
      const showGridHead=(tab==='lib'&&freq.items.length>0&&pages.lib.filter==='all')||(tab==='works'&&!pages.works.fallback&&pages.works.subfolders.length>0&&items.length>0);
      gridHead.hidden=!showGridHead;
      if(showGridHead){
        $('#pk-grid-title',L).textContent=tab==='lib'?'全部参考图':'本目录作品';
        $('#pk-grid-meta',L).textContent=page.total?`${page.total} 张`:'';
      }

      syncList(grid,items,im=>im.id,im=>tileMarkup(im));
      syncSelectionMarks(grid);

      const hasFolders=tab==='works'&&pages.works.subfolders.length>0;
      const empty=$('#pk-empty',L);
      empty.hidden=!!page.ids.length||hasFolders;
      empty.textContent=page.busy?'正在读取图片…':page.error?'图片未能加载，请重试':page.ready?(pages.works.search&&tab==='works'?'没有匹配的作品或文件夹':'这里还没有图片'):'';

      more.dataset.pendingKey=loadKey+':'+tab;
      more.hidden=page.ready&&page.offset>=page.total&&!page.error;
      more.disabled=page.busy;
      more.textContent=page.error?'重试加载':'加载更多';
      StudioFeedback.hydrate(more);

      $('#pk-count',L).textContent=uploading?`正在上传 ${uploadIndex} / ${uploadTotal} 张`:(single?'预览后选择要使用的图片':`已选 ${selected.size} / ${cap} 张`);
      const ok=$('#pk-ok',L);
      ok.disabled=uploading||(!selected.size&&!initialCount);
      ok.textContent=selected.size?`加入选中 · ${selected.size} 张`:initialCount?'移除全部参考图':'加入';
      $('[data-pk="upload"]',L).disabled=uploading;
      $('.pk-upload-label',L).textContent='上传';
      grid.inert=uploading&&single;
      paintSelectedStrip();
      $$('#pk-seg button',L).forEach(button=>{
        const active=button.dataset.v===tab;
        button.classList.toggle('on',active);
        if(button.getAttribute('aria-pressed')!==String(active))button.setAttribute('aria-pressed',String(active));
      });
      if(!document.documentElement.dataset.material)placeInd($('#pk-seg',L),true);
    }

    async function loadFrequent(){
      if(freq.loaded||disposed)return;
      freq.loaded=true;
      try{
        const data=await store.api('/api/assets/frequent-references?limit=12',{background:true});
        if(disposed||!Array.isArray(data?.items))return;
        data.items.forEach(item=>store.remember(item));
        freq.items=data.items;
        paint();
      }catch{
        /* Optional endpoint in minimal unit fixtures; silently hide when unavailable. */
      }
    }

    async function loadTreeNode(parentId=''){
      if(disposed||pages.works.fallback)return;
      try{
        const data=await store.api(`/api/library?view=folder&part=folders&folder=${encodeURIComponent(parentId)}&folder_offset=0&limit=60`,{background:true});
        if(disposed||!Array.isArray(data?.folders))return;
        data.folders.forEach(f=>treeFolders.set(f.id,f));
        treeChildren.set(parentId,data.folders.map(f=>f.id));
        paintFolderSidebar();
      }catch{}
    }

    async function loadWorksPage(reset=false){
      const w=pages.works;
      if(disposed)return;
      if(reset){
        w.controller?.abort();
        w.ids=[];w.offset=0;w.total=0;w.ready=false;w.error=false;w.subfolders=[];
      }
      if(w.busy||(w.ready&&w.offset>=w.total&&!w.error))return;
      const reqId=++worksReq;
      return StudioFeedback.run(loadKey+':works',tab==='works'?more:null,async()=>{
        w.busy=true;w.error=false;w.controller=new AbortController();paint();
        try{
          if(!w.fallback){
            try{
              const folder=w.folder,search=w.search.trim();
              if(search){
                // Search across both folder names and generated assets
                const [fRes,aRes]=await Promise.all([
                  w.offset===0?store.api(`/api/library?view=folder&part=folders&folder=&search=${encodeURIComponent(search)}&folder_offset=0&limit=30`,{signal:w.controller.signal}).catch(()=>({folders:[]})):Promise.resolve(null),
                  store.api(`/api/assets?kind=generated&search=${encodeURIComponent(search)}&limit=40&offset=${w.offset}`,{signal:w.controller.signal}),
                ]);
                if(disposed||reqId!==worksReq)return;
                if(fRes?.folders){w.subfolders=fRes.folders;fRes.folders.forEach(f=>treeFolders.set(f.id,f));}
                (aRes.items||[]).forEach(store.remember);store.project();
                w.ids=[...new Set([...w.ids,...(aRes.items||[]).map(im=>im.id)])];
                w.offset+=(aRes.items||[]).length;w.total=aRes.total||0;w.ready=true;
              }else if(folder==='~all'||folder==='~inbox'){
                const view=folder==='~all'?'all':'inbox';
                const data=await store.api(`/api/library?view=${view}&part=assets&asset_offset=${w.offset}&limit=40`,{signal:w.controller.signal});
                if(disposed||reqId!==worksReq)return;
                w.subfolders=[];w.path=[];
                const list=data.assets||[];
                list.forEach(store.remember);store.project();
                w.ids=[...new Set([...w.ids,...list.map(im=>im.id)])];
                w.offset+=list.length;w.total=data.asset_total??list.length;w.ready=true;
              }else{
                // Folder hierarchy mode (root '' or specific folder_id)
                const tasks=[];
                if(w.offset===0){
                  tasks.push(store.api(`/api/library?view=folder&part=folders&folder=${encodeURIComponent(folder)}&folder_offset=0&limit=60`,{signal:w.controller.signal}));
                }else tasks.push(Promise.resolve(null));
                if(folder){
                  tasks.push(store.api(`/api/library?view=folder&part=assets&folder=${encodeURIComponent(folder)}&asset_offset=${w.offset}&limit=40`,{signal:w.controller.signal}));
                }else{
                  tasks.push(store.api(`/api/library?view=all&part=assets&asset_offset=${w.offset}&limit=40`,{signal:w.controller.signal}));
                }
                const [fData,aData]=await Promise.all(tasks);
                if(disposed||reqId!==worksReq)return;
                if(fData){
                  w.subfolders=fData.folders||[];
                  w.path=fData.path||[];
                  w.subfolders.forEach(f=>treeFolders.set(f.id,f));
                  w.path.forEach(f=>treeFolders.set(f.id,f));
                  treeChildren.set(folder,w.subfolders.map(f=>f.id));
                }
                const list=aData?.assets||[];
                list.forEach(store.remember);store.project();
                w.ids=[...new Set([...w.ids,...list.map(im=>im.id)])];
                w.offset+=list.length;w.total=aData?.asset_total??list.length;w.ready=true;
              }
              if(!treeChildren.has(''))loadTreeNode('');
              return;
            }catch(err){
              if(err?.name==='AbortError'||disposed||reqId!==worksReq)return;
              // Fall back to /api/assets?kind=generated when /api/library is unavailable
              w.fallback=true;w.subfolders=[];w.path=[];
            }
          }
          const data=await store.api(`/api/assets?kind=generated&limit=40&offset=${w.offset}`,{signal:w.controller.signal});
          if(disposed||reqId!==worksReq)return;
          data.items.forEach(store.remember);store.project();
          w.ids=[...new Set([...w.ids,...data.items.map(im=>im.id)])];
          w.offset+=data.items.length;w.total=data.total;w.ready=true;
        }catch(error){
          if(!disposed&&reqId===worksReq&&error?.name!=='AbortError'){w.error=true;store.report(error);}
        }finally{
          if(reqId===worksReq){w.busy=false;w.controller=null;paint();}
        }
      });
    }

    async function load(which=tab){
      if(which==='works')return loadWorksPage(false);
      const page=pages.lib;if(disposed||page.busy||(page.ready&&page.offset>=page.total&&!page.error))return;
      return StudioFeedback.run(loadKey+':lib',tab==='lib'?more:null,async()=>{
        page.busy=true;page.error=false;page.controller=new AbortController();paint();
        try{
          const fav=page.filter==='fav'?'&favorite=true':'';
          const data=await store.api(`/api/assets?kind=reference${fav}&limit=40&offset=${page.offset}`,{signal:page.controller.signal});
          if(disposed)return;
          data.items.forEach(store.remember);store.project();
          page.ids=[...new Set([...page.ids,...data.items.map(im=>im.id)])];
          page.offset+=data.items.length;page.total=data.total;page.ready=true;
        }catch(error){if(!disposed&&error?.name!=='AbortError'){page.error=true;store.report(error);}}
        finally{page.busy=false;page.controller=null;paint();}
      });
    }

    function toggle(id){
      const cap=maxRefs();
      if(selected.has(id))selected.delete(id);
      else if(selected.size<cap)selected.add(id);
      else toast(`最多选择 ${cap} 张参考图`);
      paint();
    }
    async function choose(id){if(disposed)return;if(single){await back();opt.onPick?.(id);}else toggle(id);}

    async function click(e){
      const button=e.target.closest('[data-pk]');if(!button||button.disabled)return;e.preventDefault();e.stopPropagation();
      try{switch(button.dataset.pk){
        case 'tab':{
          pages[tab].scroll=scroll.scrollTop;tab=button.dataset.v;paint();scroll.scrollTop=pages[tab].scroll||0;
          if(!pages[tab].ready)await load(tab);
          break;
        }
        case 'lib-filter':{
          const next=button.dataset.v;if(pages.lib.filter===next)break;
          pages.lib.controller?.abort();
          pages.lib={ids:[],offset:0,total:0,ready:false,busy:false,error:false,filter:next};
          scroll.scrollTop=0;paint();await load('lib');
          break;
        }
        case 'works-nav':{
          const target=button.dataset.v;
          pages.works.folder=target;pages.works.search='';if(searchInput)searchInput.value='';
          scroll.scrollTop=0;await loadWorksPage(true);
          break;
        }
        case 'works-folder':{
          const fid=button.dataset.id||'';
          pages.works.folder=fid;pages.works.search='';if(searchInput)searchInput.value='';
          if(fid)treeExpanded.add(fid);
          scroll.scrollTop=0;await loadWorksPage(true);
          break;
        }
        case 'tree-toggle':{
          const fid=button.dataset.id||'';
          if(treeExpanded.has(fid))treeExpanded.delete(fid);
          else{treeExpanded.add(fid);if(!treeChildren.has(fid))await loadTreeNode(fid);}
          paintFolderSidebar();
          break;
        }
        case 'more':await load();break;
        case 'upload':file.click();break;
        case 'select':toggle(button.dataset.id);break;
        case 'preview':{
          const pool=button.closest('#pk-freq-row')?freq.items.map(x=>x.id):[...pages[tab].ids];
          openViewer(button.dataset.id,null,{trigger:button,reference:true,ids:pool,selected:id=>selected.has(id),onSelect:choose});
          break;
        }
        case 'ok':if(opt.onCommit)opt.onCommit([...selected]);else store.commit([...selected]);await back();break;
      }}catch(error){store.report(error);}
    }

    L.addEventListener('click',click);
    searchInput?.addEventListener('input',()=>{
      clearTimeout(searchTimer);
      searchTimer=setTimeout(()=>{
        if(disposed)return;
        pages.works.search=searchInput.value;
        scroll.scrollTop=0;
        loadWorksPage(true);
      },220);
    });
    file.addEventListener('change',async()=>{
      const cap=maxRefs();
      const files=[...file.files];if(disposed||uploading||!files.length)return;if(!single&&selected.size>=cap){toast(`已选满 ${cap} 张，请先移除部分图片`);file.value='';return;}
      uploading=true;uploadIndex=1;uploadTotal=single?1:files.length;uploadController=new AbortController();let count=0;
      try{await StudioFeedback.run(uploadKey,$('[data-pk="upload"]',L),async()=>{
        for(const item of files){if(disposed)break;if(!single&&selected.size>=cap){toast(`已选满 ${cap} 张，请先移除部分图片`);break;}
          uploadIndex=count+1;paint();const body=new FormData();body.append('file',item);
          const data=await store.api('/api/assets',{method:'POST',body,signal:uploadController.signal});if(disposed)return;
          const image=store.remember(data.asset);store.project();count++;if(single){await choose(image.id);return;}if(selected.size<cap)selected.add(image.id);
        }
        if(!disposed&&count){tab='lib';pages.lib={ids:[],offset:0,total:0,ready:false,busy:false,error:false,filter:'all'};scroll.scrollTop=0;await load('lib');toast(`已上传 ${count} 张，可预览后加入`);}
      },{pendingText:'正在上传参考图…'});}catch(error){if(!disposed)store.report(error);}finally{uploading=false;uploadController=null;file.value='';paint();}
    });
    if(typeof IntersectionObserver!=='undefined'){observer=new IntersectionObserver(entries=>{if(entries.some(x=>x.isIntersecting)&&!pages[tab].error)load();},{root:scroll,rootMargin:'160px'});observer.observe(more);}
    const visibility=()=>{if(!document.hidden&&pages[tab].error)load();};document.addEventListener('visibilitychange',visibility);
    L.cleanup=()=>{disposed=true;clearTimeout(searchTimer);uploadController?.abort();for(const page of Object.values(pages))page.controller?.abort();observer?.disconnect();document.removeEventListener('visibilitychange',visibility);L.removeEventListener('click',click);};
    paint();
    loadFrequent();
    await load();
    return L;
  }
  return {open};
})();
