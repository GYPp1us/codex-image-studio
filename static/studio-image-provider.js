"use strict";

const StudioImageProvider=(()=>{
  const empty={configured:false,base_url:'',model:'gpt-image-2'};
  const current=()=>S.settings.imageAPI||empty;
  const label=()=>current().configured?current().model:'去配置';
  const textCurrent=()=>S.settings.textAPI||{configured:false,enabled:false};
  const textLabel=()=>textCurrent().configured?(textCurrent().enabled?textCurrent().model:'已配置，未启用'):'未配置';
  const sources=[['subscription','ChatGPT 订阅'],['api','第三方 API']];
  const sourceHTML=()=>`<div class="provider-choices" role="group" aria-label="图片模型来源">${sources.map(([value,name])=>
    `<button type="button" class="opt" data-act="backend-opt" data-k="source" data-v="${value}" aria-pressed="false">${icon(value==='api'?'layers':'sparkle',17)}<span>${name}</span></button>`).join('')}</div>`;

  function paint(){
    for(const host of document.querySelectorAll('[data-image-api-label]')){
      host.textContent=host.dataset.imageApiLabel==='settings'&&!current().configured?'未配置':label();
    }
    for(const host of document.querySelectorAll('[data-text-api-label]'))host.textContent=textLabel();
  }

  function open({onSaved,kind='image'}={}){
    StudioChannels.editCurrent(kind,onSaved);
  }
  return {current,label,sources,sourceHTML,open,paint,textCurrent,textLabel};
})();

const StudioChannels = (() => {
  const catalog = kind => (S.settings.providers || []).filter(p => p.kind === kind);
  const selected = () => {
    const backend = {...S.settings.imageBackend, ...S.composer.imageBackend};
    if (backend.source !== 'api') return null;
    return catalog('image').find(p => backend.profile_id ? p.id === backend.profile_id : p.active);
  };
  const names = {image:'图片渠道',text:'语言模型'};
  const ratios = ['auto','1:1','3:2','2:3','16:9','9:16'], sizes = ['auto','1024','2048','4096'];
  const label = value => ({auto:'自动','1024':'1K','2048':'2K','4096':'4K'}[value] || value);
  const options = (items, current) => items.map(([id,title]) =>
    `<option value="${esc(id)}" ${id===current?'selected':''}>${esc(title)}</option>`).join('');
  function picker() {
    const profiles = catalog('image');
    if (!profiles.length) return '';
    return `<label class="channel-picker">图片渠道<select data-channel-picker aria-label="本次图片渠道">${options([['subscription','ChatGPT 订阅'],...profiles.map(p=>[p.id,p.name])],selected()?.id || 'subscription')}</select></label>`;
  }
  function choose(id) {
    const profile = catalog('image').find(p=>p.id === id);
    if (id !== 'subscription' && !profile) return;
    S.composer.imageBackend = {...S.composer.imageBackend,source:profile?'api':'subscription',profile_id:profile?.id || null};
    const caps = profile?.capabilities;
    if (caps) {
      const c = S.composer;
      if (!caps.transparent) c.transparent = false;
      if (!caps.edit || !caps.max_references) c.stitch = '关';
      if (!caps.ratios.includes(c.ratio === '自动'?'auto':c.ratio)) c.ratio=label(caps.ratios[0]);
      if (!caps.sizes.some(v=>label(v) === c.size)) c.size=label(caps.sizes[0]);
    }
    StudioService.saveDraft();
    refresh();
    paint();
  }
  const appliedDisabled = new WeakMap();
  function guard(el, blocked, explanation) {
    if (blocked) {
      if (!appliedDisabled.has(el)) appliedDisabled.set(el,el.title || '');
      el.dataset.channelUnavailable = 'true';
      el.setAttribute('aria-disabled','true');
      el.title=explanation;
    } else if (appliedDisabled.has(el)) {
      delete el.dataset.channelUnavailable;
      el.removeAttribute('aria-disabled');
      el.title=appliedDisabled.get(el);
      appliedDisabled.delete(el);
    }
  }
  function paint() {
    const profile=selected(), caps=profile?.capabilities;
    document.querySelectorAll('[data-channel-picker]').forEach(el=>{el.value=profile?.id || 'subscription';});
    const editable = caps ? caps.edit && caps.max_references>0 : true;
    for (const el of document.querySelectorAll('[data-act="opt"],[data-act="sw"],[data-act="v-up"],[data-act="v-redraw"],#qe-send,#qs-form [type="submit"],[data-act="up-start"],[data-act="up-go"],[data-act="generate"]')) {
      const {act,k,v}=el.dataset;
      let blocked=false,why='当前渠道不支持此选项';
      if(k==='ratio') blocked=!!caps && !caps.ratios.includes(v==='自动'?'auto':v);
      if(k==='size') blocked=!!caps && !caps.sizes.some(id=>label(id)===v);
      if(k==='transparent') blocked=!!caps&&!caps.transparent;
      if(k==='stitch' && v!=='关' || ['v-up','up-go','up-start'].includes(act)) blocked=!editable;
      if(act==='v-redraw') blocked=!!caps&&!caps.inpaint;
      if(el.matches('#qe-send,#qs-form [type="submit"]') && S.settings.quick?.useRef) blocked=!editable;
      if(act==='generate'&&caps&&S.composer.refs.length>caps.max_references){blocked=true;why=`当前渠道最多接受 ${caps.max_references} 张参考图，请移除多余图片或切换渠道`;}
      guard(el,blocked,why);
    }
    document.querySelectorAll('[data-channel-boundary]').forEach(el=>{
      el.textContent=caps?`${profile.name} · 最多 ${caps.max_references} 张参考图 · ${editable?'可图生图':'仅文字生图'} · ${caps.inpaint?'可局部重绘':'不支持局部重绘'}${caps.transparent?' · 可透明背景':''}`:'';
      el.hidden=!caps;
    });
  }
  document.addEventListener('change',event=>{if(event.target?.matches?.('[data-channel-picker]'))choose(event.target.value);});
  document.addEventListener('click',event=>{
    const blocked=event.target?.closest?.('[data-channel-unavailable]');
    if(blocked){event.preventDefault();event.stopImmediatePropagation();toast(blocked.title);}
  },true);
  const field = (name,title,value,attrs='')=>`<label class="field-label">${title}<input class="input" name="${name}" value="${esc(value || '')}" ${attrs}></label>`;
  const select = (name,title,items,value)=>`<label class="field-label">${title}<select class="input" name="${name}">${options(items,value)}</select></label>`;
  const checks = (name,title,values,current)=>`<fieldset><legend>${title}</legend>${values.map(v=>`<label class="channel-check"><input type="checkbox" name="${name}" value="${v}" ${current.includes(v)?'checked':''}>${label(v)}</label>`).join('')}</fieldset>`;
  const toggle = (name,title,on)=>`<label class="channel-check"><input type="checkbox" name="${name}" ${on?'checked':''}>${title}</label>`;
  function form(kind,profile,preset,onDone,shortcut=false) {
    const text = kind==='text', p=profile || {}, type=p.preset||preset;
    const anti=type==='antigravity', google=type==='gemini_api';
    const cap=p.capabilities || {ratios,sizes,max_references:8,transparent:!anti&&!google,edit:true,inpaint:true};
    const protocol=p.protocol || (text?'chat':anti||google?'gemini':'images');
    const name=p.name || (anti?'反重力生图网关':google?'Gemini 官方 API':text?'语言模型':shortcut?'第三方 API':'兼容图片 API');
    const model=p.model || (google?'gemini-3.1-flash-image':'');
    const auth=p.auth || (google?'x-goog-api-key':'bearer');
    const layer=openSheet({title:(p.id?'编辑':'新增')+names[kind],stack:true,cls:'provider-sheet',html:
      `<form class="provider-form channel-form" autocomplete="off">
      ${field('name','档位名称',name,'required maxlength="60"')}
      ${anti?'<p class="note">填写已授权的反重力生图网关地址和模型。请按网关说明选择 Gemini 或 OpenAI Images 协议及对应认证；用量计入该网关。</p>':google?'<p class="note">此档位使用 Google Gemini API 的密钥和额度，通过 Google 公开接口生成图片。</p>':''}
      ${field('base_url',anti?'反重力网关地址':'API 地址',p.base_url || (google?'https://generativelanguage.googleapis.com/v1beta':''),'type="url" required placeholder="https://api.example.com/v1"')}
      ${field('model','模型 ID',model,'required maxlength="128"')}<datalist data-model-catalog></datalist>
      ${select('protocol','接口协议',text?[['chat','Chat Completions'],['responses','Responses'],['messages','Anthropic Messages'],['gemini','Gemini']]:[['images','OpenAI Images'],['gemini','Gemini generateContent']],protocol)}
      ${select('auth','认证方式',[['bearer','Authorization: Bearer'],['x-goog-api-key','x-goog-api-key'],['x-api-key','x-api-key'],['api-key','api-key'],['none','无认证']],auth)}
      ${field('api_key','API 密钥','','type="password" autocomplete="new-password" maxlength="2048" placeholder="'+(p.id?'已保存，留空沿用':'填写此端点的凭据')+'"')}
      ${text?field('vision_model','带图模型 ID（可选）',p.vision_model)+toggle('enabled','用于润色和超分验收',p.enabled!==false):`
        <details class="provider-advanced"><summary>能力与请求参数</summary>
        ${checks('ratios','可选画幅',ratios,cap.ratios)}${checks('sizes','可选尺寸',sizes,cap.sizes)}
        ${field('max_references','最多参考图',String(cap.max_references),'type="number" min="0" max="8" required')}
        ${toggle('transparent','透明背景',cap.transparent)}${toggle('edit','图生图与超分',cap.edit)}${toggle('inpaint','局部重绘',cap.inpaint)}
        <label class="field-label">附加请求参数 JSON<textarea class="input mono" name="parameters" rows="2">${esc(JSON.stringify(p.parameters || {}))}</textarea></label>
        <small data-param-hint></small>
        ${field('models','模型目录相对路径',p.routes?.models,'placeholder="models"')}
        ${field('generate','生成相对路径',p.routes?.generate,'placeholder="使用协议默认路径"')}
        ${field('edit_route','编辑相对路径',p.routes?.edit,'placeholder="使用协议默认路径"')}
        </details>`}
      <p class="provider-status note" role="status" aria-live="polite"></p>
      <div class="provider-actions"><button type="button" class="secondary" data-channel-test>测试连接</button><button class="primary" type="submit">${shortcut?'保存':'保存档位'}</button></div>
      ${text?'':'<button type="button" class="secondary" data-channel-sample>连接与能力自检（最多 2 次生图调用）</button>'}
      </form>`});
    const f=layer.querySelector('form'), get=n=>f.elements.namedItem(n), status=f.querySelector('[role=status]');
    const catalog=f.querySelector('[data-model-catalog]');
    catalog.id=uid('channel-models');get('model').setAttribute('list',catalog.id);
    get('base_url').addEventListener('input',()=>catalog.replaceChildren());
    const initialHint=text?'自检发送一次短文本请求。':'自检读取模型目录。图片参数可在能力设置中调整。';
    const show=(msg,tone='')=>{status.textContent=msg;status.dataset.tone=tone;};
    let controller=null;
    function updateForm() {
      const gemini=get('protocol').value==='gemini';
      if(!text){
        get('transparent').disabled=gemini;
        if(gemini)get('transparent').checked=false;
        get('inpaint').disabled=!get('edit').checked || Number(get('max_references').value)===0;
        if(get('inpaint').disabled)get('inpaint').checked=false;
        f.querySelector('[data-param-hint]').textContent=(gemini?'可用 seed、temperature、topP、topK':'可用 seed、style、moderation、response_format、output_format')+'，也可填写网关文档中的数值或开关字段。';
      }
      get('api_key').required=get('auth').value!=='none'&&(!p.id || get('base_url').value.trim()!==p.base_url || get('auth').value!==p.auth);
      get('api_key').disabled=get('auth').value==='none';
    }
    get('protocol').onchange=()=>{
      const protocol=get('protocol').value;
      get('auth').value=protocol==='messages'?'x-api-key':protocol==='gemini'&&!anti?'x-goog-api-key':'bearer';
      updateForm();
    };
    show(initialHint);updateForm();
    f.addEventListener('input',()=>{updateForm();show(initialHint);});
    function payload() {
      if(!f.reportValidity())return;
      const data={name:get('name').value.trim(),base_url:get('base_url').value.trim(),model:get('model').value.trim(),auth:get('auth').value,api_key:get('api_key').value.trim(),protocol:get('protocol').value};
      if(p.id)Object.assign(data,{id:p.id,revision:p.revision});
      if(text)return {...data,vision_model:get('vision_model').value.trim(),enabled:get('enabled').checked};
      const marked=n=>Array.from(f.querySelectorAll(`input[name="${n}"]:checked`),el=>el.value);
      const capabilities={ratios:marked('ratios'),sizes:marked('sizes'),max_references:Number(get('max_references').value),transparent:get('transparent').checked,edit:get('edit').checked,inpaint:get('inpaint').checked};
      if(!capabilities.ratios.length||!capabilities.sizes.length)throw new Error('至少选择一种画幅与尺寸');
      let parameters;
      try{parameters=JSON.parse(get('parameters').value || '{}');}catch{throw new Error('附加请求参数需要有效的 JSON 对象');}
      const routes={};for(const [key,input] of [['models','models'],['generate','generate'],['edit','edit_route']])if(get(input).value.trim())routes[key]=get(input).value.trim();
      return {...data,preset:p.preset || preset || 'compatible',capabilities,parameters,routes};
    }
    async function run(test,sample=false) {
      if(controller)return;
      try{
        const data=payload();if(!data)return;
        controller=new AbortController();const {signal}=controller;
        for(const btn of f.querySelectorAll('button'))btn.disabled=true;
        if(sample)data.sample=true;
        show(sample?'正在验证生成与带图编辑…':test?'正在查询供应商…':'正在保存…');
        const path=shortcut&&test?'/api/settings/'+kind+'-api/test':'/api/settings/providers/'+kind+(test?'/test':p.id?'/'+p.id:'');
        const result=await StudioService.api(path,{method:test||!p.id?'POST':'PUT',body:data,signal,timeout:sample?220000:30000});
        if(signal.aborted||!layer.isConnected)return;
        if(test){
          if(result.models)catalog.replaceChildren(...result.models.map(id=>{const option=document.createElement('option');option.value=id;return option;}));
          show(result.message+(result.elapsed_ms?' · '+result.elapsed_ms+' ms':''),result.status);return;
        }
        get('api_key').value='';await StudioService.reloadPreferences({render:!shortcut});StudioImageProvider.paint();await traverseHistory(()=>topSheet()===layer?1:0);
        onDone();toast('档位已保存');
      }catch(error){if(error.name!=='AbortError')show(error.message,'failed');}
      finally{controller=null;for(const btn of f.querySelectorAll('button'))btn.disabled=false;}
    }
    f.onsubmit=e=>{e.preventDefault();run(false);};
    f.querySelector('[data-channel-test]').onclick=()=>run(true);
    if(!text)f.querySelector('[data-channel-sample]').onclick=()=>run(true,true);
    layer.cleanup=()=>{controller?.abort();get('api_key').value='';};
  }
  function manage(kind) {
    const layer=openSheet({title:names[kind]+'管理',cls:'provider-sheet',stack:true,html:'<div class="channel-manager"></div>'});
    const box=layer.querySelector('.channel-manager');
    const path='/api/settings/providers/'+kind+'/';
    function render(){
      const profiles=catalog(kind);
      const selectedId=kind==='image'?(S.settings.imageBackend?.source==='api'?(S.settings.imageBackend.profile_id || profiles.find(p=>p.active)?.id):'subscription'):profiles.find(p=>p.active)?.id;
      box.innerHTML=(kind==='image'?`<section class="channel-item"><div><b>ChatGPT 订阅</b><small>使用工作台已连接的订阅</small></div><button class="pill-btn" data-default="subscription" ${selectedId==='subscription'?'disabled':''}>${selectedId==='subscription'?'当前默认':'设为默认'}</button></section>`:'')+
        profiles.map(p=>`<section class="channel-item"><div><b>${esc(p.name)}</b><small>${esc(p.model)}</small></div><div class="channel-actions"><button class="pill-btn" data-default="${p.id}" ${selectedId===p.id?'disabled':''}>${selectedId===p.id?'当前默认':'设为默认'}</button><button class="pill-btn" data-edit="${p.id}">编辑</button><button class="link-btn danger" data-remove="${p.id}">移除</button></div></section>`).join('')+
        `<div class="channel-actions">${kind==='image'?'<button class="secondary" data-add="antigravity">新增反重力生图网关</button><button class="secondary" data-add="gemini_api">新增 Gemini 官方 API</button>':''}<button class="secondary" data-add="compatible">新增${kind==='image'?'兼容图片 API':'语言模型'}</button></div><p class="note" role="status"></p>`;
    }
    render();
    box.onclick=async event=>{
      const btn=event.target.closest('button');if(!btn||btn.disabled)return;
      const {add,edit,remove,confirm,default:id}=btn.dataset;
      const profile=catalog(kind).find(p=>p.id===(edit||remove||confirm||id));
      if(add||edit){form(kind,profile,add,render);return;}
      if(remove){const status=box.querySelector('[role=status]');status.innerHTML=`移除后，该档位的待执行任务将需要重新配置。历史记录保留。 <button class="pill-btn danger" data-confirm="${profile.id}">确认移除 ${esc(profile.name)}</button>`;return;}
      btn.disabled=true;
      try{
        if(confirm)await StudioService.api(path+confirm,{method:'DELETE'});
        else if(id==='subscription')await StudioService.api('/api/settings',{method:'PATCH',body:{image_backend:{source:'subscription'}}});
        else await StudioService.api(path+id+'/select',{method:'POST'});
        await StudioService.reloadPreferences();render();refresh();
      }catch(error){box.querySelector('[role=status]').textContent=error.message;}
      finally{btn.disabled=false;}
    };
  }
  function editCurrent(kind,onSaved){
    const p=(kind==='image' && selected()) || catalog(kind).find(item=>item.active);
    form(kind,p,p?.preset||'compatible',onSaved||refresh,true);
  }
  async function portable() {
    const layer=openSheet({title:'迁移偏好与提示词',cls:'provider-sheet',stack:true,html:`<p class="note">导出创作、速改、超分、快捷设置、外观和提示词。渠道密钥、端点、账户、图片与任务保存在原工作台。</p>
      <button type="button" class="secondary" data-export>导出 JSON</button>
      <label class="field-label">导入偏好文件<input class="input" type="file" accept=".json,application/json" data-import-file></label>
      <p class="note" role="status"></p><button class="primary" data-import disabled>应用文件中的偏好</button>`});
    const status=layer.querySelector('[role=status]'), submit=layer.querySelector('[data-import]');
    let documentData=null;
    layer.querySelector('[data-export]').onclick=async()=>{
      try{const result=await StudioService.api('/api/settings/preferences/export');
        const objectURL=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
        const a=document.createElement('a');a.href=objectURL;a.download='image-studio-preferences.json';layer.append(a);a.click();a.remove();
        setTimeout(()=>URL.revokeObjectURL(objectURL),30000);status.textContent='偏好文件已生成';
      }catch(error){status.textContent=error.message;}
    };
    layer.querySelector('[data-import-file]').onchange=async e=>{
      submit.disabled=true;documentData=null;
      try{const file=e.target.files[0];if(!file)return;
        if(file.size>512*1024)throw new Error('请选择小于 512 KiB 的偏好文件');
        const parsed=JSON.parse(await file.text());
        if(parsed.format!=='image-studio/preferences'||parsed.version!==1||!parsed.preferences || typeof parsed.preferences!=='object')throw new Error('偏好文件格式或版本无效');
        documentData=parsed;status.textContent=`文件含 ${Object.keys(parsed.preferences).length} 项设置。应用后将覆盖相应偏好。`;submit.disabled=false;
      }catch(error){status.textContent=error.message;}
    };
    submit.onclick=async()=>{
      if(!documentData)return;submit.disabled=true;
      try{await StudioService.api('/api/settings/preferences/import',{method:'POST',body:documentData});await StudioService.reloadPreferences();status.textContent='偏好和提示词已保存';}
      catch(error){status.textContent=error.message;submit.disabled=false;}
    };
  }
  return {selected,picker,choose,paint,manage,portable,editCurrent};
})();
