// SPDX-License-Identifier: GPL-2.0-only
// Optical Glass 1.0.1, Copyright (C) 2026 Optical Glass contributors.
// See /static/NOTICE.txt for source, attribution, warranty and license.
"use strict";
// The Studio owns its controls, history and theme. The renderer borrows geometry only.
(() => {
  const app = document.getElementById('app');
  const rail = document.getElementById('tabbar');
  if (!app || !rail || !globalThis.OpticalGlass?.mount) return;

  const deviceKey = 'studio-material-v1';
  const wide = matchMedia('(min-width:600px) and (min-aspect-ratio:4/3)');
  const html = document.documentElement;
  let preference = 'glass', transient = false, status, fx;
  try { if (localStorage.getItem(deviceKey) === 'solid') preference = 'solid'; }
  catch { transient = true; }

  function explain() {
    if (preference === 'solid') return '';
    if (html.classList.contains('rm')) return '减少动效时使用实体';
    if (status?.engine !== 'css') return '';
    if (status.reason?.startsWith('(')) return '遵循系统显示偏好，暂用实体';
    if (['stalled','sustained-load'].includes(status.reason)) return '绘制负载较高，暂用实体';
    return '图形加速不可用，暂用实体';
  }
  function paintChoice() {
    const group = app.querySelector('#material-choice');
    if (!group) return;
    for (const button of group.querySelectorAll('button')) {
      const on = button.dataset.choice === preference;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    }
    const label = group.querySelector('small');
    const detail = [transient ? '仅本次有效' : '仅此设备', explain()].filter(Boolean).join(' · ');
    if (label.textContent !== detail) label.textContent = detail;
  }
  function choose() {
    // The host can request less motion independently of the OS. A temporary
    // fallback must not overwrite the user's choice, even when opening a viewer.
    const preview = html.classList.contains('viewer-present') && !app.querySelector('#viewer[inert]');
    const value = html.classList.contains('rm') || preview ? 'solid' : preference;
    if (fx && app.dataset.material !== value) fx.setMaterial(value);
    paintChoice();
    return value;
  }
  function addChoice(card) {
    if (card.querySelector('#material-choice')) return;
    card.insertAdjacentHTML('beforeend', `<div class="s-row col" id="material-choice">
      <div class="material-heading">
        <span class="s-l">材质<small role="status"></small></span>
        <a href="/static/NOTICE.txt" target="_blank" rel="noopener noreferrer">开源许可</a>
      </div>
      <div class="mini-seg" role="group" aria-label="材质">
        <button type="button" data-choice="solid">实体</button>
        <button type="button" data-choice="glass">玻璃</button>
      </div></div>`);
    paintChoice();
  }
  app.addEventListener('click', event => {
    const next = event.target.closest('#material-choice [data-choice]')?.dataset.choice;
    if (next !== 'glass' && next !== 'solid') return;
    preference = next;
    try { localStorage.setItem(deviceKey, next); transient = false; }
    catch { transient = true; }
    choose();
  });

  const tracks = '#tabbar,#mode-seg,#qseg,#works-seg,#pk-seg,#set-appearance .mini-seg';
  const surfaces = [
    [tracks, 'glass-lens'],
    ['#scroll>.card,#landscape-parameters,.dir-card,.batch,.tpl,.pipe-card,.ov-mobile-disclosure,.task-section,.settings .g-card', 'glass-card'],
    ['.gen-btn,.primary:not(.danger),.secondary', 'ceramic'],
    ['#prompt,#cu-inj,.pipe-ta,.input', 'inset'],
    ['.cu-hero,.tpl-cover', 'frame']
  ];
  const layers = '#layers>.sheet-layer,#screens>.screen';
  const settings = '#set-appearance>.g-card';
  const selector = [...surfaces.map(([q]) => q), layers, settings].join(',');
  function mark(button) {
    if (button.parentElement === rail) {
      if (button.classList.contains('active')) button.setAttribute('aria-current','page');
      else button.removeAttribute('aria-current');
    } else button.setAttribute('aria-pressed', String(button.classList.contains('on')));
  }
  function layer(el) {
    // Inertness belongs to the host wrapper, not necessarily the painted sheet.
    const face = el.matches('.screen') ? el : el.querySelector('.sheet');
    if (!face) return;
    if (el.hasAttribute('inert')) delete face.dataset.surface;
    else face.dataset.surface = 'glass-sheet';
  }
  function decorate(el) {
    if (el.matches(settings)) addChoice(el);
    if (el.matches(layers)) return layer(el);
    const role = surfaces.find(([q]) => el.matches(q))?.[1];
    if (!role) return;
    el.dataset.surface = role;
    if (role === 'glass-lens') {
      el.dataset.glassGroup = el === rail && wide.matches ? 'vertical' : 'horizontal';
      el.dataset.elastic = el === rail ? 'fluid' : el.matches('.mini-seg') ? 'firm' : 'soft';
      for (const button of el.querySelectorAll('button')) mark(button);
    }
    if (role === 'ceramic' && !el.matches('.secondary')) el.dataset.primary = '';
  }
  function scan(node) {
    if (node.nodeType !== 1 || !node.isConnected || node.matches('svg,[data-mat-render]')) return;
    if (node.matches(selector)) decorate(node);
    for (const el of node.querySelectorAll(selector)) decorate(el);
  }
  const changes = new MutationObserver(records => {
    for (const {target, type, attributeName, addedNodes} of records) {
      if (type === 'childList') { for (const node of addedNodes) scan(node); }
      else if (target === html || (target.id === 'viewer' && attributeName === 'inert')) choose();
      else if (attributeName === 'inert' && target.matches(layers)) layer(target);
      else if (target.matches('[data-glass-group]>button')) mark(target);
    }
  });
  function refresh() { fx?.refresh(); }
  function orient() { if (fx) { decorate(rail); refresh(); } }
  document.addEventListener('studio-theme-change', refresh);
  rail.addEventListener('transitionend', refresh);
  wide.addEventListener?.('change', orient);
  function start() {
    if (fx || rail.hidden) return;
    app.dataset.surface = 'canvas';
    changes.observe(app, {subtree:true, childList:true, attributes:true, attributeFilter:['class','inert']});
    scan(app);
    fx = OpticalGlass.mount(app, {
      material: choose(),
      onStatus(next) { status = next; paintChoice(); }
    });
    changes.observe(html, {attributes:true, attributeFilter:['class']});
  }
  function stop() {
    changes.disconnect();
    fx?.destroy();
    fx = null;
    delete app.dataset.surface;
    delete app.dataset.material;
  }
  function sync() {
    if (rail.hidden) return stop();
    start();
  }
  new MutationObserver(sync).observe(rail, {attributes:true, attributeFilter:['hidden']});
  sync();
})();
