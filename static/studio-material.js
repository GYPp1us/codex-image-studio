"use strict";
// This appearance is reversible and is not saved to the account.
globalThis.StudioGlassDesign = (() => {
  const root = document.documentElement;
  const material = new URLSearchParams(location.search).get('material');
  if (material === 'glass' || material === 'solid') root.dataset.material = material;
  const active = () => !!root.dataset.material;
  let routeMotion,localMode;
  function syncAddress(){
    if(!localMode)return;
    const next=new URL(location.href);
    if(next.searchParams.get('material')===localMode&&!(localMode==='solid'&&next.searchParams.has('glass')))return;
    next.searchParams.set('material',localMode);
    if(localMode==='solid')next.searchParams.delete('glass');
    history.replaceState(history.state,'',next);
  }
  function setMode(value){
    if(!active()||!['glass','solid'].includes(value))return false;
    localMode=value;root.dataset.material=value;routeMotion?.cancel();
    syncAddress();return true;
  }

  function navigate(show) {
    routeMotion?.cancel();
    show();
    const contents = document.querySelector('#page .scroll, #page .pipe-shell');
    if (!contents?.animate || root.classList.contains('rm') ||
        globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
    routeMotion = contents.animate(
      [{opacity: .76, transform: 'translateY(3px)'}, {opacity: 1, transform: 'translateY(0)'}],
      {duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)'}
    );
    return routeMotion.finished.catch(() => {});
  }

  // An overlay owns blur while open. The base plate stays put between routes.
  function mount() {
    if (!active()) return;
    const layers = document.querySelector('#layers');
    const screens = document.querySelector('#screens');
    const viewer = document.querySelector('#viewer');
    if (!layers || !screens || !viewer) return;
    const sync = () => {
      root.dataset.materialLayer = layers.childElementCount ? 'sheet' :
        screens.childElementCount ? 'screen' : viewer.classList.contains('open') ? 'viewer' : 'page';
    };
    const observer = new MutationObserver(sync);
    observer.observe(layers, {childList: true});
    observer.observe(screens, {childList: true});
    observer.observe(viewer, {attributes: true, attributeFilter: ['class']});
    addEventListener('popstate',syncAddress);
    sync();
  }

  document.addEventListener('DOMContentLoaded', mount, {once: true});
  return {active, navigate, setMode, mode:()=>root.dataset.material||null};
})();
