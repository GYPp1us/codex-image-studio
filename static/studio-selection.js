"use strict";
/* Works selection is a page mode. History Back exits it before leaving the gallery. */
const StudioSelection=(()=>{
  let selecting=false,scope='',ids=new Set();
  const currentScope=()=>S.coll?'collection:'+S.coll:'works:'+S.worksTab;
  const visible=()=>[...new Set($$('#page .tile').map(el=>el.dataset.id))];
  function close(){selecting=false;ids.clear();$('#selection-toolbar')?.remove();$('#page').classList.remove('selecting');paint();globalThis.StudioFolders?.changed();}
  function begin(id){
    if(!selecting){selecting=true;scope=currentScope();ids=new Set();pushLayer('selection',close);}
    if(id)ids.add(id);paint();
  }
  function applyRange(next,tiles){
    for(const id of new Set([...ids,...next])){if(ids.has(id)===next.has(id))continue;for(const tile of tiles.get(id)||[]){tile.classList.toggle('batch-selected',next.has(id));tile.setAttribute('aria-pressed',String(next.has(id)));}}
    ids=new Set(next);updateCount();
  }
  function updateCount(){const bar=$('#selection-toolbar');if(!bar)return;$('.selection-count',bar).textContent=`已选 ${ids.size} 张`;for(const b of $$('[data-selection="menu"],[data-dir="move"],[data-dir="add-confirm"],[data-dir="create"]',bar))b.disabled=!ids.size;}
  function toggle(id){ids.has(id)?ids.delete(id):ids.add(id);paint();}
  function paint(){
    const page=$('#page');page.classList.toggle('selecting',selecting&&S.tab==='works');
    for(const tile of $$('#page .tile')){const selected=selecting&&ids.has(tile.dataset.id);tile.classList.toggle('batch-selected',selected);if(selecting)tile.setAttribute('aria-pressed',String(selected));else tile.removeAttribute('aria-pressed');}
    if(!selecting||S.tab!=='works'){$('#selection-toolbar')?.remove();return;}
    let bar=$('#selection-toolbar');
    if(!bar){bar=document.createElement('footer');bar.id='selection-toolbar';bar.className='selection-toolbar';bar.innerHTML=globalThis.StudioFolders?`<button class="icon-btn dir-icon" data-selection="exit" aria-label="退出多选" title="退出多选">${icon('x')}</button><span class="selection-count" role="status" aria-live="polite"></span>${StudioFolders.button('move','移动所选作品','folder')}${StudioFolders.button('create','用所选作品新建分组','folderplus')}<button class="icon-btn dir-icon" title="选已加载" aria-label="选已加载" data-selection="all">${icon('select')}</button><button class="icon-btn dir-icon" aria-label="更多操作" title="更多操作" data-selection="menu">${icon('more')}</button>`:`<button class="ghost-btn" data-selection="exit">取消</button><span class="selection-count" role="status" aria-live="polite"></span><button class="ghost-btn" data-selection="all">选已加载</button><button class="pill-btn strong" data-selection="menu">操作${icon('chevd',14)}</button>`;page.append(bar);globalThis.StudioGlass?.selection(bar);}
    updateCount();
  }
  async function execute(op,button){
    const chosen=[...ids].filter(id=>op==='favorite'?!img(id)?.fav:op==='unfavorite'?img(id)?.fav:true);if(!chosen.length)return;
    await StudioFeedback.run('asset-selection',button,async()=>{
      if(op==='reference'){
        const next=[...new Set([...S.composer.refs,...chosen])];if(next.length>8)throw new Error('参考图合计最多 8 张，请减少选择');
        StudioService.setComposerRefs(next);await back();await leave();toast(`已加入 ${chosen.length} 张参考图`,S.tab==='create'?{}:{action:'去创作',run:()=>go('create')});return;
      }
      const result=await StudioService.bulkAssets(op,chosen);result.succeeded.forEach(id=>ids.delete(id));
      await back();paint();
      if(!ids.size)await leave();
      toast(result.failed.length?`${result.succeeded.length} 张已处理，${result.failed.length} 张失败并保留选择`:`${result.succeeded.length} 张已${op==='delete'?'移到最近删除':op==='favorite'?'收藏':'取消收藏'}`,{ms:5000});
    });
  }
  function menu(){
    const starred=[...ids].filter(id=>img(id)?.fav).length,plain=ids.size-starred;
    const favorite=(action,label,detail)=>`<button class="menu-row" data-selection="${action}">${icon('star',20)}<span>${label}</span>${detail?`<small class="rt">${detail}</small>`:''}</button>`;
    const add=plain?favorite('favorite','加入收藏',starred?`${plain} 张未收藏`:''):'';
    const remove=starred?favorite('unfavorite','取消收藏',plain?`${starred} 张已收藏`:''):'';
    openSheet({title:`已选 ${ids.size} 张`,html:`${add}${remove}<button class="menu-row" data-selection="reference">${icon('imgplus',20)}<span>加入创作参考图</span><span class="rt">最多 8 张</span></button><div class="menu-sep"></div><button class="menu-row danger" data-selection="delete-confirm">${icon('trash',20)}<span>移到最近删除</span></button>`});
  }
  // Desktop browsers do not consistently dispatch a contextmenu event for a
  // focused HTML button. Keep the native menu key useful even in a long grid:
  // choose the focused photo and open its real actions without traversing 240 peers.
  app.addEventListener('keydown',event=>{
    if(S.tab!=='works'||event.defaultPrevented||event.repeat||event.isComposing||event.ctrlKey||event.altKey||event.metaKey)return;
    if(!(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')))return;
    const tile=event.target.closest?.('#page button.tile[data-id]');
    if(!tile||tile!==document.activeElement)return;
    event.preventDefault();event.stopPropagation();
    begin(tile.dataset.id);menu();
  });
  async function leave(){if(selecting)await back();}
  app.addEventListener('click',e=>{const button=e.target.closest('[data-selection]');if(!button)return;e.preventDefault();e.stopPropagation();const action=button.dataset.selection;
    Promise.resolve().then(async()=>{
      if(action==='exit')return leave();
      if(action==='all'){const loaded=visible(),all=loaded.every(id=>ids.has(id));loaded.forEach(id=>all?ids.delete(id):ids.add(id));paint();return;}
      if(action==='menu')return menu();
      if(action==='delete-confirm'){const layer=button.closest('.sheet-layer');swapSheet(layer,'移到最近删除',`<p class="note">将选中的 ${ids.size} 张图片移到最近删除，之后可以恢复。</p><button class="primary danger-soft" data-selection="delete">移入最近删除</button>`);return;}
      if(StudioFeedback.busy('asset-selection'))return;
      return execute(action,button);
    }).catch(StudioService.report);
  });
  return {begin,toggle,paint,leave,applyRange,chosen:()=>[...ids],sweeping:()=>!!globalThis.StudioSweep?.holding(),canAppend:()=>globalThis.StudioSweep?.canAppend(),reset:close,active:()=>selecting,scope:()=>scope};
})();
