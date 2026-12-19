"use strict";
/* Shortcuts describe values. Applying one changes the current draft immediately. */
const StudioQuickSettings=(()=>{
  const HOLD=420,SLOP=8,MAX=24;
  const imageModels=[['gpt-image-2','Image 2'],['gpt-image-2.5-sunburst','2.5 Sunburst'],['gpt-image-2.5-flare','2.5 Flare'],['gpt-image-2.6-sunburst','2.6 Sunburst'],['gpt-image-2.6-flare','2.6 Flare']];
  const groups={ratio:'画幅',size:'尺寸',count:'数量',stitch:'生成后超分',polish:'帮我润色',transparent:'透明背景',model:'文本模型',effort:'思考强度',image_model:'图片模型',api_model:'渠道模型',profile_id:'图片渠道',quality:'图片质量',source:'图片模型来源',transport:'生成通道',partial_images:'显影帧',fallback:'允许 CLI 降级'};
  const backendKeys=new Set(['image_model','api_model','profile_id','quality','source','transport','partial_images','fallback']);
  const labels={auto:'自动',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最大',images:'图片直连',responses:'Responses',cli:'CLI',subscription:'ChatGPT 订阅',api:'第三方 API'};
  const quantities={count:{min:1,max:20,unit:'张'},partial_images:{min:0,max:3,unit:'帧'}};
  let press=null,suppress=null,saving=false,frame=0,queue=Promise.resolve(),pending=0,sequence=0;
  const savedPins=()=>S.settings.quickSettings||[];
  const key=pin=>pin.key+'='+String(pin.value);
  const backend=()=>({...S.settings.imageBackend,...S.composer.imageBackend});
  const source=()=>backend().source||'subscription';
  const channelQualities=()=>{
    if(source()!=='api')return ['auto','low','medium','high','xhigh','max'];
    if(typeof StudioChannels!=='undefined')return StudioChannels.allowedQualities();
    return ['auto','low','medium','high','xhigh','max'];
  };
  const quality=()=>{
    const value=backend().quality;
    if(source()!=='api')return value;
    const allowed=channelQualities();
    if(!allowed.length)return '';
    return allowed.includes(value)?value:(allowed.includes('auto')?'auto':allowed[0]);
  };
  const canonical=(name,value)=>name==='ratio'?(value==='自动'?'auto':value):name==='size'?({'自动':'auto','1K':'1024','2K':'2048','4K':'4096'}[value]||value):name==='stitch'?(value==='关'?0:parseInt(value)):value;
  function draftValue(pin){
    if(pin.key==='source')return source();
    if(pin.key==='quality')return quality();
    if(pin.key==='api_model'&&typeof StudioChannels!=='undefined')return StudioChannels.selectedModel();
    if(pin.key==='profile_id'&&typeof StudioChannels!=='undefined')return StudioChannels.selected()?.id||'subscription';
    return backendKeys.has(pin.key)?backend()[pin.key]:canonical(pin.key,S.composer[pin.key]);
  }
  const active=pin=>pin.value==='toggle'?!!draftValue(pin):draftValue(pin)===pin.value;
  function title(pin){
    if(pin.label)return pin.label;
    const value=pin.value;
    if(value==='toggle'||value==='step')return groups[pin.key];
    if(pin.key==='image_model')return imageModels.find(x=>x[0]===value)?.[1]||value;
    if(pin.key==='profile_id'){
      if(value==='subscription')return 'ChatGPT 订阅';
      return (S.settings.providers||[]).find(p=>p.id===value)?.name||value;
    }
    if(pin.key==='model')return StudioService.modelName(value);
    if(pin.key==='count')return value+' 张';
    if(pin.key==='partial_images')return value+' 帧显影';
    if(pin.key==='stitch')return value?'超分 '+value+'×':'关闭超分';
    if(pin.key==='size')return value==='auto'?'自动尺寸':({'1024':'1K','2048':'2K','4096':'4K'}[value]||value);
    return labels[value]||value;
  }
  function pins(){
    const seen=new Set();
    return savedPins().flatMap(pin=>{
      if(!Object.hasOwn(quantities,pin.key))return [pin];
      if(seen.has(pin.key))return [];
      seen.add(pin.key);
      const custom=pin.label&&pin.label!==title({...pin,label:''});
      return [{...pin,value:'step',label:custom?pin.label:''}];
    });
  }
  function entries(items){
    const units=new Map();
    for(const pin of items){
      if(!units.has(pin.key))units.set(pin.key,{key:pin.key,pins:[]});
      units.get(pin.key).pins.push(pin);
    }
    return [...units.values()];
  }
  function shift(items,name,delta){
    const order=entries(items),from=order.findIndex(unit=>unit.key===name);
    if(from<0)return items;
    const to=clamp(from+delta,0,order.length-1);
    if(from===to)return items;
    [order[from],order[to]]=[order[to],order[from]];
    return order.flatMap(unit=>unit.pins);
  }
  function available(pin){
    const profile=typeof StudioChannels!=='undefined'?StudioChannels.selected():null;
    const caps=profile?.capabilities;
    if(caps){
      if(pin.key==='ratio'&&!caps.ratios.includes(pin.value))return false;
      if(pin.key==='size'&&!caps.sizes.includes(pin.value))return false;
      if(pin.key==='transparent'&&!caps.transparent)return false;
      if(pin.key==='stitch'&&pin.value&&(!caps.edit||!caps.max_references))return false;
    }
    if(pin.key==='model')return StudioService.models().some(model=>model.id===pin.value);
    if(pin.key==='effort')return StudioService.models().find(model=>model.id===S.composer.model)?.efforts.includes(pin.value);
    if(pin.key==='profile_id')return pin.value==='subscription'||(S.settings.providers||[]).some(p=>p.kind==='image'&&p.id===pin.value);
    if(pin.key==='api_model')return source()==='api'&&!!profile&&StudioChannels.modelsOf(profile).includes(pin.value);
    if(source()==='api'){
      if(['image_model','transport','fallback'].includes(pin.key))return false;
      if(pin.key==='partial_images'&&!caps?.stream)return false;
      if(pin.key==='quality'&&!channelQualities().includes(pin.value))return false;
    }
    return true;
  }
  function html(){
    return '<section class="quick-settings" aria-label="快速设置" hidden><div class="quick-strip" role="group" aria-label="固定的快速设置"></div></section><span class="quick-save-state" role="status"></span>';
  }
  function unitHTML(unit){
    const pin=unit.pins[0],id=esc(key(pin)),name=esc(groups[unit.key]);
    const common=`class="quick-unit quick-chip" data-quick-unit="${unit.key}"`;
    if(pin.value==='step'){
      const label=esc(title(pin));
      const control=(direction,sign)=>`<button type="button" data-quick-step="${direction}" aria-label="${direction<0?'减少':'增加'}${name}">${icon(sign,13)}</button>`;
      return `<div ${common} data-quick-kind="number" role="group" aria-label="${label}"><button type="button" class="quick-number-label" data-quick-id="${id}" aria-label="编辑${label}"><span>${label}</span></button><div class="stepper" aria-label="${name}">${control(-1,'minus')}<output aria-live="polite"></output>${control(1,'plus')}</div></div>`;
    }
    if(unit.pins.length===1){
      return `<div ${common} data-quick-kind="single" role="group" aria-label="${name}"><button type="button" class="quick-single" data-quick-id="${id}" title="${name}"><span>${esc(title(pin))}</span></button></div>`;
    }
    return `<div ${common} data-quick-kind="group" role="group" aria-label="${name}"><div class="quick-choices">${unit.pins.map(option=>
      `<button type="button" data-quick-id="${esc(key(option))}" title="${name} · ${esc(title(option))}">${esc(title(option))}</button>`).join('')}</div></div>`;
  }
  const stepHooks=new WeakMap();
  const fallbackStepPins=kind=>[
    {key:'ratio',value:'auto',label:''},{key:'ratio',value:'3:2',label:''},{key:'ratio',value:'16:9',label:''},{key:'ratio',value:'2:3',label:''},{key:'ratio',value:'1:1',label:''},
    ...(kind==='image'?[{key:'count',value:'step',label:''}]:[]),
    {key:'polish',value:'toggle',label:''},{key:'transparent',value:'toggle',label:''},
  ];
  const upscaleStepPins=[{key:'factor',value:4,label:'4×'},{key:'factor',value:16,label:'16×'},{key:'factor',value:64,label:'64×'}];
  function stepParamValue(pin,params){
    if(pin.key==='factor')return Number(params?.factor)||4;
    if(backendKeys.has(pin.key)){
      const sb=params?.image_backend||{};
      if(Object.hasOwn(sb,pin.key)&&sb[pin.key]!==undefined&&sb[pin.key]!=='')return sb[pin.key];
      return draftValue(pin);
    }
    if(Object.hasOwn(params||{},pin.key)&&params[pin.key]!==undefined&&params[pin.key]!==''){
      return canonical(pin.key,params[pin.key]);
    }
    if(pin.key==='count')return Math.max(1,Math.min(20,Number(params?.count)||1));
    if(pin.key==='ratio')return 'auto';
    if(pin.key==='size')return 'auto';
    if(pin.key==='polish'||pin.key==='transparent')return !!params?.[pin.key];
    return draftValue(pin);
  }
  // Mark only actual clipped edges. No persistent observer per list item,
  // no polling and no hint once the last shortcut is fully visible.
  let edgeFrame=0;
  const dirtyStrips=new Set();
  function syncEdges(box){
    if(!box?.isConnected)return;
    let left=false,right=false;
    if(box.clientWidth>0&&box.scrollWidth>box.clientWidth+1&&box.firstElementChild){
      const clip=box.getBoundingClientRect(),first=box.firstElementChild.getBoundingClientRect(),last=box.lastElementChild.getBoundingClientRect();
      // Physical bounds keep this correct in RTL, zoomed shells and vertical rails.
      left=Math.min(first.left,last.left)<clip.left-1;
      right=Math.max(first.right,last.right)>clip.right+1;
    }
    box.toggleAttribute('data-cut-left',left);box.toggleAttribute('data-cut-right',right);
  }
  function queueEdges(box){
    if(!box?.isConnected)return;
    dirtyStrips.add(box);
    if(!edgeFrame)edgeFrame=requestAnimationFrame(()=>{
      edgeFrame=0;for(const strip of dirtyStrips)syncEdges(strip);dirtyStrips.clear();
    });
  }
  const recheckEdges=()=>document.querySelectorAll('.quick-strip').forEach(queueEdges);
  document.addEventListener('scroll',event=>{if(event.target?.classList?.contains('quick-strip'))queueEdges(event.target);},{capture:true,passive:true});
  addEventListener('resize',recheckEdges,{passive:true});
  document.fonts?.ready?.then(recheckEdges);
  function renderStepBar(box,ctx){
    if(!box||!ctx)return;
    box.dataset.quickScope='pipeline';
    const rawItems=ctx.kind==='upscale'?upscaleStepPins:(pins().length?pins().filter(p=>ctx.kind==='image'||p.key!=='count'):fallbackStepPins(ctx.kind));
    const units=entries(rawItems),byId=new Map(rawItems.map(p=>[key(p),p]));
    stepHooks.set(box,{ctx,byId});
    const scroll=box.scrollLeft;
    syncList(box,units,u=>u.key,unit=>{
      if(unit.key==='factor'){
        return `<div class="quick-unit quick-chip" data-quick-unit="factor" data-quick-kind="group" role="group" aria-label="超分倍率"><div class="quick-choices">${unit.pins.map(o=>`<button type="button" data-quick-id="${esc(key(o))}" title="超分倍率 · ${esc(o.label)}">${esc(o.label)}</button>`).join('')}</div></div>`;
      }
      return unitHTML(unit);
    });
    for(const button of box.querySelectorAll('[data-quick-id]')){
      const pin=byId.get(button.dataset.quickId);
      if(!pin||pin.value==='step')continue;
      const cur=stepParamValue(pin,ctx.params);
      const isOn=pin.value==='toggle'?!!cur:cur===pin.value;
      button.classList.toggle('on',isOn);
      button.setAttribute('aria-pressed',String(isOn));
      const ok=pin.key==='factor'?true:available(pin);
      button.setAttribute('aria-disabled',String(!ok));
    }
    for(const unit of box.querySelectorAll('[data-quick-kind="number"]')){
      const name=unit.dataset.quickUnit,value=Number(stepParamValue({key:name},ctx.params)),{min,max,unit:suffix}=quantities[name],enabled=available({key:name,value:'step'});
      const output=$('output',unit),text=value+' '+suffix;
      if(output&&output.textContent!==text)output.textContent=text;
      const dec=$('[data-quick-step="-1"]',unit),inc=$('[data-quick-step="1"]',unit);
      if(dec)dec.disabled=!enabled||value<=min;
      if(inc)inc.disabled=!enabled||value>=max;
      unit.classList.toggle('quick-unavailable',!enabled);
    }
    box.scrollLeft=scroll;queueEdges(box);
  }
  function applyStepPin(box,pin){
    const hook=stepHooks.get(box);if(!hook)return;
    const {ctx}=hook;
    if(pin.key!=='factor'&&!available(pin)){toast('当前模型或来源不支持此选项');return;}
    const next={...(ctx.params||{})};
    const cur=stepParamValue(pin,next);
    const val=pin.value==='toggle'?!cur:pin.value;
    if(backendKeys.has(pin.key)){
      next.image_backend={...(next.image_backend||{}),[pin.key]:val};
    }else{
      next[pin.key]=val;
    }
    ctx.onChange(next);
  }
  function render(){
    const items=pins(),units=entries(items),byId=new Map(items.map(pin=>[key(pin),pin]));
    for(const box of document.querySelectorAll('.quick-strip:not([data-quick-scope="pipeline"])')){
      if(press?.box===box)continue;
      const scroll=box.scrollLeft;
      box.parentElement.hidden=!units.length;
      syncList(box,units,unit=>unit.key,unitHTML);
      for(const button of box.querySelectorAll('[data-quick-id]')){
        const pin=byId.get(button.dataset.quickId);
        if(pin.value==='step')continue;
        button.classList.toggle('on',active(pin));
        button.setAttribute('aria-pressed',String(active(pin)));
        button.setAttribute('aria-disabled',String(!available(pin)));
      }
      for(const unit of box.querySelectorAll('[data-quick-kind="number"]')){
        const name=unit.dataset.quickUnit,value=draftValue({key:name}),{min,max,unit:suffix}=quantities[name],enabled=available({key:name,value:'step'});
        const output=$('output',unit),text=value+' '+suffix;
        if(output.textContent!==text)output.textContent=text;
        $('[data-quick-step="-1"]',unit).disabled=!enabled||value<=min;
        $('[data-quick-step="1"]',unit).disabled=!enabled||value>=max;
        unit.classList.toggle('quick-unavailable',!enabled);
      }
      box.scrollLeft=scroll;queueEdges(box);
    }
    paintSaving();
    paintParameters();
  }
  function paintSaving(){
    for(const state of document.querySelectorAll('.quick-save-state'))state.textContent=saving?'正在保存快捷项':'';
  }
  function paintParameters(root=document){
    const external=source()==='api',allowedQ=channelQualities();
    for(const section of root.querySelectorAll('[data-image-params]')){
      for(const el of section.querySelectorAll('[data-for-source]'))el.hidden=el.dataset.forSource!==source();
      for(const button of section.querySelectorAll('[data-act="backend-opt"]')){
        const name=button.dataset.k,value=button.dataset.v,val=name==='partial_images'?Number(value):value,on=draftValue({key:name})===val;
        button.classList.toggle('on',on);
        button.setAttribute('aria-pressed',String(on));
        if(name==='quality')button.hidden=external&&!allowedQ.includes(value);
      }
    }
    for(const output of root.querySelectorAll('[data-composer-count]')){
      const value=String(S.composer.count);
      if(output.textContent!==value)output.textContent=value;
    }
    StudioImageProvider.paint();if(typeof StudioChannels!=='undefined')StudioChannels.paint();
  }
  function apply(pin){
    if(pin.key==='profile_id'&&typeof StudioChannels!=='undefined'){
      StudioChannels.choose(pin.value);return;
    }
    if(pin.key==='source'&&pin.value==='api'&&!StudioImageProvider.current().configured){
      StudioImageProvider.open({onSaved:()=>apply(pin)});return;
    }
    if(!available(pin)){toast('当前模型或来源不支持此选项');return;}
    const value=pin.value==='toggle'?!draftValue(pin):pin.value;
    if(pin.key==='api_model'&&typeof StudioChannels!=='undefined'){StudioChannels.chooseModel(value);return;}
    if(backendKeys.has(pin.key))S.composer.imageBackend={...S.composer.imageBackend,[pin.key]:value};
    else{
      S.composer[pin.key]=pin.key==='ratio'?(value==='auto'?'自动':value):pin.key==='size'?({'auto':'自动','1024':'1K','2048':'2K','4096':'4K'}[value]||value):pin.key==='stitch'?(value?value+'×':'关'):value;
      if(pin.key==='model'){
        const model=StudioService.models().find(model=>model.id===value);
        if(!model.efforts.includes(S.composer.effort))S.composer.effort=model.default_effort;
      }
    }
    StudioService.saveDraft();refresh();
  }
  function step(name,direction,output){
    const {min,max}=quantities[name],value=Number(draftValue({key:name}));
    const next=clamp(value+direction,min,max);
    if(next===value)return;
    apply({key:name,value:next});
    if(output?.isConnected)animateStep(output,direction);
  }
  function commit(change,button){
    const previous=queue,scope=StudioService.sessionScope();
    pending++;saving=true;paintSaving();
    const operation=StudioFeedback.run('quick-settings:save:'+ ++sequence,button,async()=>{
      await previous;
      if(scope!==StudioService.sessionScope())return false;
      const before=savedPins(),current=pins(),next=typeof change==='function'?change(current):change;
      if(next===current)return true;
      if(next.length>MAX){toast('最多固定 '+MAX+' 个选项');return false;}
      S.settings.quickSettings=next;render();
      try{await StudioService.saveQuickSettings(next);return scope===StudioService.sessionScope();}
      catch(error){if(scope===StudioService.sessionScope()){S.settings.quickSettings=before;StudioService.report(error);}return false;}
    }).finally(()=>{pending--;saving=pending>0;render();});
    queue=operation.catch(()=>false);
    return queue;
  }
  function closeOwned(layer){return traverseHistory(()=>layers.at(-1)?.type==='sheet'&&topSheet()===layer?1:0);}
  function editor(pin,source=null){
    if(saving){toast('正在保存快速设置，请稍候');return;}
    const existing=pins().find(item=>key(item)===key(pin)),original=existing||pin;
    const grouped=pins().filter(item=>item.key===pin.key).length>1,number=pin.value==='step';
    const detail=number?groups[pin.key]:[groups[pin.key],title({...pin,label:''})].filter((value,i,all)=>all.indexOf(value)===i).join(' · ');
    const move=grouped?['整组前移','整组后移']:['向前移动','向后移动'];
    const layer=openSheet({stack:true,title:existing?'编辑快速设置':'固定到快速设置',cls:'quick-editor',html:`
      <p class="note">${esc(detail)}</p>
      <label class="field-label">显示名称<input class="input" data-quick-name value="${esc(title(original))}" maxlength="40" autocomplete="off"></label>
      <p class="note">${number?'用加减号调整本次生成的数值。':grouped?'长按组内任一选项可拖动整组。':'长按拖动可调整顺序。'}</p>
      <div class="quick-editor-actions"><button class="primary" data-quick-save>${existing?'保存名称':number?'固定数字控件':'固定此选项'}</button>
        ${existing?`<div class="quick-editor-tools"><button class="secondary" data-quick-shift="-1">${move[0]}</button><button class="secondary" data-quick-shift="1">${move[1]}</button></div><button class="link-btn danger" data-quick-remove>移除快捷项</button>`:''}
      </div>`});
    const revision=layer.dataset.revision;
    layer.cleanup=()=>{
      const target=source?.isConnected?source:document.querySelector('.gen-bar [data-act="params"]');
      target?.focus({preventScroll:true});
    };
    layer.querySelector('[data-quick-save]').onclick=async event=>{
      const updated={...original,label:layer.querySelector('[data-quick-name]').value.trim()};
      const change=current=>existing?current.map(item=>key(item)===key(pin)?updated:item):current.some(item=>key(item)===key(pin))?current:[...current,updated];
      if(await commit(change,event.currentTarget)){if(layer.dataset.revision===revision)await closeOwned(layer);toast(existing?'名称已保存':'已固定到快速设置');}
    };
    const remove=layer.querySelector('[data-quick-remove]');
    if(remove)remove.onclick=async()=>{
      const index=pins().findIndex(item=>key(item)===key(pin));
      if(await commit(current=>current.filter(item=>key(item)!==key(pin)),remove)){
        await closeOwned(layer);
        toast('已移除快捷项',{action:'撤销',run:()=>commit(current=>{if(current.some(item=>key(item)===key(pin)))return current;const next=[...current];next.splice(Math.min(index,next.length),0,original);return next;},null)});
      }
    };
    const arrows=$$('[data-quick-shift]',layer);
    function paintArrows(){
      const order=entries(pins()),index=order.findIndex(unit=>unit.key===pin.key);
      for(const button of arrows)button.disabled=index<0||index+Number(button.dataset.quickShift)<0||index+Number(button.dataset.quickShift)>=order.length;
    }
    paintArrows();
    for(const button of arrows)button.onclick=async()=>{
      if(await commit(current=>shift(current,pin.key,Number(button.dataset.quickShift)),button))toast('顺序已保存');
      paintArrows();
    };
    layer.querySelector('[data-quick-name]').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();layer.querySelector('[data-quick-save]').click();}});
  }
  function fromButton(button){
    if(!button||button.disabled)return null;
    const action=button.dataset.act;
    let name,value;
    if(action==='opt'){name=button.dataset.k;value=canonical(name,button.dataset.v);}
    if(action==='backend-opt'){name=button.dataset.k;value=button.dataset.v;if(name==='partial_images')value=Number(value);}
    if(button.dataset.channelChoice){name='profile_id';value=button.dataset.channelChoice;}
    if(button.dataset.channelModel){name='api_model';value=button.dataset.channelModel;}
    if(action==='sw'){name=button.dataset.k;value='toggle';}
    if(action==='cnt'){name='count';value='step';}
    if(action==='model-select'||action==='model-default'){name='model';value=button.dataset.id;}
    if(action==='set-seg'||action==='set-toggle'||action==='set-step'){
      const path=button.dataset.p||'';
      if(path.startsWith('imageBackend.')||path.startsWith('defaults.')){
        name=path.split('.')[1];
        value=action==='set-toggle'?'toggle':action==='set-step'?'step':canonical(name,button.dataset.v);
      }
    }
    return Object.hasOwn(groups,name)&&value!==undefined?{key:name,value,label:''}:null;
  }
  function finish(cancel=false){
    const held=press;if(!held)return;
    if(!cancel&&held.ghost){cancelAnimationFrame(frame);frame=0;drag();if(press!==held)return;}
    press=null;clearTimeout(held.timer);cancelAnimationFrame(frame);frame=0;
    (held.unit||held.button).classList.remove('quick-holding','quick-dragging');held.box?.classList.remove('quick-ordering');
    StudioLayout.releasePointer(held.box,held.pointer);
    if(held.fired)suppress={button:held.unit||held.button,until:performance.now()+650};
    if(held.ghost){
      const target=held.unit.getBoundingClientRect(),moved=Math.abs(held.x-held.startX)>SLOP;
      const order=[...held.box.children].map(unit=>unit.dataset.quickUnit);
      if(!cancel&&moved&&!RM)held.ghost.animate([{transform:held.ghost.style.transform},{transform:`translate3d(${target.left-held.left}px,0,0) scale(1)`}],{duration:D(180),easing:E.emph}).finished.catch(()=>{}).finally(()=>held.ghost.remove());
      else held.ghost.remove();
      if(!cancel&&moved&&order.join('|')!==entries(pins()).map(unit=>unit.key).join('|')){
        commit(current=>order.flatMap(name=>current.filter(pin=>pin.key===name)),held.button);
        return;
      }
      if(!cancel&&!moved)editor(held.pin,held.button);
    }
    render();
  }
  function drag(){
    frame=0;const held=press;if(!held?.ghost)return;
    if(!held.unit.isConnected)return finish(true);
    const box=held.box.getBoundingClientRect();
    const speed=held.x<box.left+36?-1:held.x>box.right-36?1:0;
    if(speed)held.box.scrollLeft+=speed*7;
    const dx=clamp(held.x-held.startX,box.left-held.left-held.width*.25,box.right-held.left-held.width*.75);
    held.ghost.style.transform=`translate3d(${dx}px,0,0) scale(1.04)`;
    const others=[...held.box.children].filter(unit=>unit!==held.unit);
    // Drop follows the finger, not the centre of a wide group lifted by a side chip.
    // The ghost retains its original grip point; adjacent options stay untinted.
    const contact=clamp(held.x,box.left,box.right),rtl=getComputedStyle(held.box).direction==='rtl';
    const next=others.find(unit=>{const rect=unit.getBoundingClientRect(),mid=rect.left+rect.width/2;return rtl?contact>mid:contact<mid;});
    if((next||null)!==held.unit.nextElementSibling){
      const before=new Map(others.map(unit=>[unit,unit.getBoundingClientRect().left]));
      held.box.insertBefore(held.unit,next||null);
      for(const unit of others){const offset=before.get(unit)-unit.getBoundingClientRect().left;if(offset&&!RM)unit.animate([{transform:`translateX(${offset}px)`},{transform:'none'}],{duration:D(180),easing:E.emph});}
    }
    if(speed)frame=requestAnimationFrame(drag);
  }
  document.addEventListener('pointerdown',event=>{
    if(event.button>0)return;
    suppress=null;
    if(event.target.closest('[data-quick-scope="pipeline"]'))return;
    const unit=event.target.closest('[data-quick-unit]');
    const control=event.target.closest('button');
    if(control?.hasAttribute('data-quick-step'))return;
    const button=control||unit?.querySelector('[data-quick-id]'),id=button?.dataset.quickId;
    const pin=id?pins().find(pin=>key(pin)===id):fromButton(button);
    if(!pin)return;
    if(press){finish(true);return;}
    (unit||button).classList.add('quick-holding');
    const held={button,pin,unit,box:unit?.parentElement,pointer:event.pointerId,startX:event.clientX,startY:event.clientY,x:event.clientX};
    press=held;
    held.timer=setTimeout(()=>{
      if(press!==held||!button.isConnected)return finish(true);
      if(held.box&&!StudioLayout.claimPointer(held.box,held.pointer))return finish(true);
      held.fired=true;navigator.vibrate?.(8);
      if(!held.box){editor(pin,button);return;}
      if(saving){finish(true);toast('正在保存快速设置，请稍候');return;}
      const rect=unit.getBoundingClientRect();Object.assign(held,{left:rect.left,width:rect.width});
      held.ghost=StudioLayout.dragPreview(unit);held.ghost.removeAttribute('data-quick-unit');held.ghost.removeAttribute('data-quick-id');held.ghost.setAttribute('aria-hidden','true');held.ghost.inert=true;held.ghost.classList.remove('quick-holding');held.ghost.classList.add('quick-drag-ghost');
      Object.assign(held.ghost.style,{left:rect.left+'px',top:rect.top+'px',width:rect.width+'px',height:rect.height+'px'});
      document.body.append(held.ghost);unit.classList.add('quick-dragging');held.box.classList.add('quick-ordering');drag();
    },HOLD);
  },true);
  document.addEventListener('pointermove',event=>{
    if(!press||press.pointer!==event.pointerId)return;
    if(!press.ghost){if(Math.hypot(event.clientX-press.startX,event.clientY-press.startY)>SLOP)finish(true);return;}
    event.preventDefault();press.x=event.clientX;if(!frame)frame=requestAnimationFrame(drag);
  },{capture:true,passive:false});
  document.addEventListener('touchmove',event=>{if(press?.ghost)event.preventDefault();},{passive:false});
  document.addEventListener('pointerup',event=>{if(press&&press.pointer===event.pointerId){if(Number.isFinite(event.clientX))press.x=event.clientX;finish();}},true);
  document.addEventListener('lostpointercapture',event=>{if(press&&press.pointer===event.pointerId)finish(true);},true);
  document.addEventListener('pointercancel',()=>finish(true),true);
  document.addEventListener('contextmenu',event=>{if(fromButton(event.target.closest('button'))||event.target.closest('[data-quick-id]'))event.preventDefault();});
  document.addEventListener('click',event=>{
    if(suppress&&performance.now()<suppress.until&&suppress.button.contains(event.target)){event.preventDefault();event.stopImmediatePropagation();return;}
    const pipeBox=event.target.closest('[data-quick-scope="pipeline"]');
    if(pipeBox){
      const hook=stepHooks.get(pipeBox);if(!hook)return;
      const stepButton=event.target.closest('[data-quick-step]');
      if(stepButton){
        event.preventDefault();event.stopPropagation();
        const unit=stepButton.closest('[data-quick-kind="number"]');
        if(unit&&!stepButton.disabled){
          const name=unit.dataset.quickUnit,{min,max}=quantities[name],cur=Number(stepParamValue({key:name},hook.ctx.params));
          const dir=Number(stepButton.dataset.quickStep),next=clamp(cur+dir,min,max);
          if(next!==cur){applyStepPin(pipeBox,{key:name,value:next});const out=$('output',unit);if(out?.isConnected)animateStep(out,dir);}
        }
        return;
      }
      const button=event.target.closest('[data-quick-id]');if(!button)return;
      event.preventDefault();event.stopPropagation();
      const pin=hook.byId.get(button.dataset.quickId);
      if(pin&&pin.value!=='step')applyStepPin(pipeBox,pin);
      return;
    }
    const stepButton=event.target.closest('[data-quick-step]');
    if(stepButton){
      const unit=stepButton.closest('[data-quick-kind="number"]');
      if(unit&&!stepButton.disabled)step(unit.dataset.quickUnit,Number(stepButton.dataset.quickStep),$('output',unit));
      return;
    }
    const button=event.target.closest('[data-quick-id]');if(!button)return;
    event.preventDefault();event.stopPropagation();
    const pin=pins().find(pin=>key(pin)===button.dataset.quickId);
    if(pin?.value==='step')editor(pin,button);else if(pin)apply(pin);
  },true);
  document.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&press){event.preventDefault();finish(true);}
    const button=event.target.closest('[data-quick-id]');
    if(button&&event.altKey&&['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault();const name=button.closest('[data-quick-unit]').dataset.quickUnit,direction=event.key==='ArrowLeft'?-1:1;
      const restoreFocus=document.activeElement===button;
      commit(current=>shift(current,name,direction),button).then(()=>{if(restoreFocus&&button.isConnected)button.focus({preventScroll:true});});
    }
    if(event.shiftKey&&event.key==='F10'){const pin=button?pins().find(pin=>key(pin)===button.dataset.quickId):fromButton(event.target.closest('button'));if(pin){event.preventDefault();editor(pin,event.target.closest('button'));}}
  });
  addEventListener('resize',()=>finish(true));
  document.addEventListener('visibilitychange',()=>{if(document.hidden)finish(true);});
  return {html,render,renderStepBar,paintParameters,backend,source,quality,apply,step,fromButton,imageModels,cancel:()=>finish(true)};
})();
