"use strict";
/* Apply trusted layout values through CSSOM, keeping style-src 'self' intact. */
const StudioLayout=(()=>{
  const applied=new WeakMap();
  function hydrate(root){if(root.nodeType!==1&&root.nodeType!==9&&root.nodeType!==11)return;const elements=[...(root.matches?.('[data-layout]')?[root]:[]),...root.querySelectorAll('[data-layout]')];for(const el of elements){const value=el.getAttribute('data-layout');if(applied.get(el)===value)continue;el.style.cssText=value;applied.set(el,value);}}
  // A lifted copy is visual feedback, never a second tab stop, form field,
  // radio-group member or ARIA label target. Old WebViews lack inert.
  function dragPreview(source){
    const ghost=source.cloneNode(true);
    ghost.setAttribute('aria-hidden','true');ghost.setAttribute('inert','');
    ghost.style.pointerEvents='none';
    const focus='button,a[href],input,select,textarea,summary,[tabindex],[contenteditable]';
    for(const el of [ghost,...ghost.querySelectorAll('[id],[autofocus],[form],'+focus)]){
      el.removeAttribute('id');el.removeAttribute('autofocus');el.removeAttribute('form');
      if(el.matches(focus))el.setAttribute('tabindex','-1');
      if(el.matches('input,select,textarea,button'))el.removeAttribute('name');
    }
    const InputEvent=source.ownerDocument?.defaultView?.Event;
    if(InputEvent)source.dispatchEvent(new InputEvent('studio-drag-start',{bubbles:true}));
    return ghost;
  }
  function claimPointer(box,id){
    // Before capture support, each existing controller still listens for
    // document release. A known-invalid pointer must never start a ghost.
    try{box.setPointerCapture?.(id);return true}catch{return false}
  }
  function releasePointer(box,id){
    try{if(box?.hasPointerCapture?.(id))box.releasePointerCapture(id)}catch{/* already released by browser */}
  }
  // Native inert first shipped in Chromium 102. For older hosts, lock only
  // explicitly covered Studio surfaces. No global prototype patch or observer
  // over the live workspace. Overlapping locks share original tabindex values.
  const inertRoots=new WeakMap(),locks=new WeakMap();
  const targetable='a[href],area[href],button,input,select,textarea,summary,iframe,[contenteditable]:not([contenteditable="false"]),[tabindex]';
  const restore=(el,name,value)=>value===null?el.removeAttribute(name):el.setAttribute(name,value);
  function setInert(root,value){
    if(!root)return;const on=!!value;
    const proto=root.ownerDocument?.defaultView?.HTMLElement?.prototype;
    if(proto&&'inert' in proto){if(root.inert!==on)root.inert=on;return;}
    root.inert=on;
    const prior=inertRoots.get(root);
    if(!on){
      if(!prior)return;
      prior.stop();root.removeAttribute('data-studio-inert');root.removeAttribute('inert');
      if(root.getAttribute('aria-hidden')==='true')restore(root,'aria-hidden',prior.wasHidden);
      inertRoots.delete(root);return;
    }
    if(prior)return;
    const members=new Set(),wasHidden=root.getAttribute('aria-hidden');
    const lock=el=>{
      const prev=el.getAttribute('tabindex');
      if(!members.has(el)){
        members.add(el);const record=locks.get(el);
        if(record)record.count++;else locks.set(el,{count:1,previous:prev});
      }else if(prev!=='-1'){
        // A control can acquire a different natural tab order while covered.
        locks.get(el).previous=prev;
      }
      if(prev!=='-1')el.setAttribute('tabindex','-1');
    };
    const release=el=>{
      if(!members.delete(el))return;const record=locks.get(el);
      if(record&&!--record.count){
        locks.delete(el);if(el.getAttribute('tabindex')==='-1')restore(el,'tabindex',record.previous);
      }
    };
    const cover=node=>{
      if(node.nodeType!==1)return;
      if(node.matches(targetable))lock(node);
      for(const child of node.querySelectorAll(targetable))lock(child);
    };
    const guard=e=>{
      if(!root.contains(e.target))return;
      if(e.type==='focusin')e.target.blur?.();
      else{e.preventDefault();e.stopImmediatePropagation();}
    };
    const events=['focusin','click'];
    for(const type of events)root.addEventListener(type,guard,true);
    root.setAttribute('inert','');root.setAttribute('data-studio-inert','');root.setAttribute('aria-hidden','true');cover(root);
    const seen=new MutationObserver(records=>{
      if(!root.inert)return;
      let removed=false;
      for(const r of records){
        if(r.type==='attributes'){if(root.contains(r.target)&&r.target.matches(targetable))lock(r.target);}
        else{for(const n of r.addedNodes)cover(n);if(r.removedNodes.length)removed=true;}
      }
      if(removed)for(const el of members)if(!root.contains(el))release(el);
    });
    seen.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['tabindex','href','contenteditable']});
    inertRoots.set(root,{wasHidden,stop(){
      seen.disconnect();for(const type of events)root.removeEventListener(type,guard,true);
      for(const el of members)release(el);
    }});
  }
  const observer=new MutationObserver(records=>{for(const record of records){if(record.type==='attributes')hydrate(record.target);else for(const node of record.addedNodes)hydrate(node);}});
  observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['data-layout']});hydrate(document);return {hydrate,setInert,dragPreview,claimPointer,releasePointer};
})();
