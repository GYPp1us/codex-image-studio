"use strict";
const StudioTilePlans = (() => {
  const key=(asset,f)=>StudioTileEditor.draftKey('applied',asset,f);
  // The composer repaints as jobs progress. Parse a large plan once per active source.
  let lastKey=null,lastLayouts=[];
  function layouts(asset,f) {
    const name=key(asset,f);
    if(name!==lastKey){
      const stored=StudioTileEditor.read(name);
      lastLayouts=Array.isArray(stored)?stored.filter(s=>s && Number.isInteger(s.level) && Array.isArray(s.tiles)):[];
      lastKey=name;
    }
    return lastLayouts;
  }
  globalThis.addEventListener('storage',event=>{if(event.key===lastKey || event.key===null)lastKey=null;});
  function describe(stage,custom){
    if(!custom)return stage;
    const tiles=custom.tiles,images=tiles.filter(t=>t.mode!=='interpolate').length;
    return {...stage, custom:true, tiles, tile_count:tiles.length, local_tile_count:tiles.length-images,
      budget:{...stage.budget,images,reviews:images?1:0}};
  }
  function previewPaths(custom){
    return custom.tiles.map(t=>'M'+t.core[0]+' '+t.core[1]+'H'+t.core[2]+'V'+t.core[3]+'H'+t.core[0]+'Z').join('');
  }
  function entry(id,f,stage){
    return '<button class="pill-btn plan-edit" data-pending-key="'+esc(planKey('edit',id,f,stage.index))+'" data-act="tile-plan" data-id="'+esc(id)+'" data-f="'+esc(f)+'" data-level="'+stage.index+'">编辑第 '+stage.index+' 级切法</button>';
  }
  async function edit(a,button) {
    const {id,f,level}=button.dataset,im=a.asset(id);
    if(!im)return;
    const plan=await a.api('/api/assets/'+id+'/upscale-plan?editable=true&factor='+parseInt(f,10));
    if(!button.isConnected||button.closest('[inert]'))return;
    const stage=plan.stages.find(s=>s.index===+level);
    if(!stage?.tiles?.length)throw Error('无法读取本级切图，请刷新预算后重试。');
    const stored=layouts(id,f).find(s=>s.level===+level);
    StudioTileEditor.launch({
      level:+level,size:stage.input_size,tiles:stage.tiles,initial:stored?.tiles,
      limit:stage.tile_output_limit||Math.floor(plan.policy.native_pixels*plan.policy.safety**2),
      key:StudioTileEditor.draftKey('edit',id,f+'-'+level),images:[{name:'原图',url:picture(im)}],
      submit:async tiles=>{
        const list=layouts(id,f).filter(s=>s.level!==+level);
        if(JSON.stringify(tiles)!==JSON.stringify(stage.tiles.map(StudioTileEditor.normalized)))list.push({level:+level,tiles});
        if(!StudioTileEditor.save(key(id,f),list.length?list:null))throw Error('设备存储不足，未能保存切法。');
        lastKey=null;
      },onApplied:a.refresh
    });
  }
  async function repair(a,button) {
    const id=button.dataset.id,level=+button.dataset.level;
    const d=await a.api('/api/upscale/jobs/'+id+'/diagnostics?level='+level);
    if(!button.isConnected||button.closest('[inert]'))return;
    if(!d.layout)throw Error('该级的检查点没有可编辑的切图。');
    const job=a.job(id),repairScreen=button.closest('.fail-screen');
    const source=a.asset(job?.options.source_asset_id)||job?.source_image;
    const states=new Map(d.tiles.map(t=>[t.index,t.state]));
    const force=repairScreen && FX.level===level?[...FX.sel]:[];
    StudioTileEditor.launch({level,repair:true,tiles:d.layout.tiles,size:d.input_size,
      limit:d.layout.tile_output_limit,states,force,key:StudioTileEditor.draftKey('repair',id,level,d.layout.revision),
      images:[{name:'本级输入',url:d.images.source},{name:'原始作品',url:source?picture(source):null},
        {name:'模型输出拼图',url:d.images.raw},{name:'仿射诊断',url:d.images.affine},{name:'融合结果',url:d.images.result}],
      submit:async (tiles,forced)=>a.post('/api/upscale/jobs/'+id+'/redraw',{
        level,tiles:forced,layout:{level,revision:d.layout.revision,tiles},
        repair_request:repairScreen?.querySelector('#fx-inj')?.value||'',
        repair_template_source:repairScreen&&FX.latest?'current':'task',append_system:repairScreen?FX.appendSystem:true
      }),
      onApplied:async()=>{if(topScreen()===button.closest('.screen'))await back();await a.refreshData();toast('修复任务已提交，可在队列查看检查点复用进度');}
    });
  }
  function repairEntries(id,stages) {
    return (stages||[]).filter(s=>s.diagnostic_available).map(s=>'<button class="secondary" data-pending-key="'+esc(planKey('repair',id,'',s.index))+'" data-act="tile-repair" data-id="'+esc(id)+'" data-level="'+s.index+'">第 '+s.index+' 级 · 改切与局部修复</button>').join('');
  }
  function planKey(action,id,f,level){return `tile:${action}:${id}:${f||''}:${level}`;}
  function openFrom(action,work){
    return (adapter,button)=>StudioFeedback.run(planKey(action,button.dataset.id,button.dataset.f,button.dataset.level),
      button,()=>work(adapter,button),{immediate:true});
  }
  return {layouts,describe,previewPaths,entry,edit:openFrom('edit',edit),repair:openFrom('repair',repair),repairEntries};
})();
