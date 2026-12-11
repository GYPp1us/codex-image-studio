"use strict";

const StudioImageProvider = (() => {
  const empty = { configured: false, base_url: '', model: 'gpt-image-2' };
  const current = () => S.settings.imageAPI || empty;
  const label = () => {
    const active = typeof StudioChannels !== 'undefined' ? StudioChannels.selected() : null;
    if (active) return StudioChannels.selectedModel(active) || active.model || '未配置';
    return current().configured ? current().model : '去配置';
  };
  const textCurrent = () => S.settings.textAPI || { configured: false, enabled: false };
  const textLabel = () => textCurrent().configured ? (textCurrent().enabled ? textCurrent().model : '已配置，未启用') : '未配置';
  const sources = [['subscription', 'ChatGPT 订阅'], ['api', '第三方 API']];
  const sourceHTML = () => `<div class="provider-choices" role="group" aria-label="图片模型来源">${sources.map(([value, name]) =>
    `<button type="button" class="opt" data-act="backend-opt" data-k="source" data-v="${value}" aria-pressed="false">${icon(value === 'api' ? 'layers' : 'sparkle', 17)}<span>${name}</span></button>`).join('')}</div>`;

  function paint() {
    for (const host of document.querySelectorAll('[data-image-api-label]')) {
      host.textContent = host.dataset.imageApiLabel === 'settings' && !current().configured ? '未配置' : label();
    }
    for (const host of document.querySelectorAll('[data-text-api-label]')) host.textContent = textLabel();
  }

  function open({ onSaved, kind = 'image' } = {}) {
    StudioChannels.editCurrent(kind, onSaved);
  }
  return { current, label, sources, sourceHTML, open, paint, textCurrent, textLabel };
})();

const StudioChannels = (() => {
  const ALL_RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '4:5', '5:4', '16:9', '9:16', '21:9'];
  const CORE_RATIOS = ['1:1', '3:2', '2:3', '16:9', '9:16', 'auto'];
  const ALL_SIZES = ['auto', '1024', '2048', '4096'];
  const ALL_QUALITIES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
  const QUALITY_LABELS = { auto: '自动', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大' };
  const PROTOCOL_LABELS = {
    images: 'OpenAI Images',
    chat_image: 'Chat 生图',
    gemini: 'Gemini 原生',
    responses: 'Responses 工具',
    chat: 'Chat Completions',
    messages: 'Anthropic Messages',
  };
  const PRESET_DEFS = {
    compatible: {
      label: 'OpenAI Images',
      desc: '中转站 Image2 / GPT Image',
      protocol: 'images',
      auth: 'bearer',
      base_url: '',
      model: '',
      models: [],
      size_mode: 'standard',
      edit_field: 'image',
      send_background: 'transparent_only',
      send_quality: true,
      send_n: true,
      prompt_mode: 'raw',
      capabilities: { ratios: ALL_RATIOS, sizes: ALL_SIZES, qualities: ALL_QUALITIES, max_references: 8, transparent: true, edit: true, inpaint: true, stream: false },
    },
    chat_image: {
      label: 'Chat 生图',
      desc: 'NewAPI / NanoBanana',
      protocol: 'chat_image',
      auth: 'bearer',
      base_url: '',
      model: 'nano-banana-2',
      models: ['nano-banana-2', 'nano-banana-pro'],
      size_mode: 'tier',
      edit_field: 'image',
      send_background: 'never',
      send_quality: false,
      send_n: false,
      prompt_mode: 'raw',
      capabilities: { ratios: ALL_RATIOS, sizes: ALL_SIZES, qualities: [], max_references: 14, transparent: false, edit: true, inpaint: true, stream: false },
    },
    gemini_api: {
      label: 'Gemini 官方',
      desc: 'Google AI Studio 直连',
      protocol: 'gemini',
      auth: 'x-goog-api-key',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.1-flash-image',
      models: ['gemini-3.1-flash-image', 'gemini-3-pro-image'],
      size_mode: 'standard',
      edit_field: 'image',
      send_background: 'never',
      send_quality: false,
      send_n: false,
      prompt_mode: 'raw',
      capabilities: { ratios: ALL_RATIOS, sizes: ALL_SIZES, qualities: [], max_references: 8, transparent: false, edit: true, inpaint: true, stream: false },
    },
    antigravity: {
      label: '反重力网关',
      desc: '自定义反重力端点',
      protocol: 'gemini',
      auth: 'bearer',
      base_url: '',
      model: '',
      models: [],
      size_mode: 'standard',
      edit_field: 'image',
      send_background: 'never',
      send_quality: false,
      send_n: false,
      prompt_mode: 'raw',
      capabilities: { ratios: ALL_RATIOS, sizes: ALL_SIZES, qualities: [], max_references: 8, transparent: false, edit: true, inpaint: true, stream: false },
    },
    responses: {
      label: 'Responses',
      desc: '托管生图工具',
      protocol: 'responses',
      auth: 'bearer',
      base_url: '',
      model: '',
      models: [],
      size_mode: 'standard',
      edit_field: 'image',
      send_background: 'transparent_only',
      send_quality: true,
      send_n: false,
      prompt_mode: 'raw',
      capabilities: { ratios: ALL_RATIOS, sizes: ALL_SIZES, qualities: ALL_QUALITIES, max_references: 8, transparent: true, edit: true, inpaint: true, stream: true },
    },
  };
  const names = { image: '图片渠道', text: '语言模型' };
  const label = value => ({ auto: '自动', '1024': '1K', '2048': '2K', '4096': '4K' }[value] || value);
  const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
  const allProviders = () => S.settings.providers || [];
  const catalog = kind => allProviders().filter(p => p.kind === kind);
  const subAccounts = () => {
    const list = S.settings.codexAccounts;
    if (Array.isArray(list) && list.length) return list;
    return [{ id: 'default', name: 'ChatGPT 订阅（默认）', is_default_home: true, active: true, authenticated: !S.disconnected, account_hint: '' }];
  };
  const selectedSubscription = () => {
    const accounts = subAccounts();
    const backend = { ...S.settings.imageBackend, ...S.composer.imageBackend };
    return accounts.find(a => backend.subscription_id ? a.id === backend.subscription_id : a.active) || accounts[0] || null;
  };
  const options = (items, current) => items.map(([id, title]) =>
    `<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(title)}</option>`).join('');

  const selected = () => {
    const backend = { ...S.settings.imageBackend, ...S.composer.imageBackend };
    if (backend.source !== 'api') return null;
    return catalog('image').find(p => backend.profile_id ? p.id === backend.profile_id : p.active) || null;
  };

  const modelsOf = profile => {
    if (!profile) return [];
    const list = [];
    for (const m of [profile.model, ...(profile.models || [])]) {
      if (m && !list.includes(m)) list.push(m);
    }
    return list;
  };

  const selectedModel = (profile = selected()) => {
    if (!profile) return '';
    const backend = { ...S.settings.imageBackend, ...S.composer.imageBackend };
    const candidate = backend.api_model;
    const list = modelsOf(profile);
    if (candidate && (!list.length || list.includes(candidate))) return candidate;
    return profile.model || list[0] || '';
  };

  const allowedRatios = (profile = selected()) => {
    if (!profile) return CORE_RATIOS;
    const caps = profile.capabilities?.ratios;
    return caps?.length ? caps : CORE_RATIOS;
  };

  const allowedQualities = (profile = selected()) => {
    if (!profile) return ALL_QUALITIES;
    if (profile.send_quality === false) return [];
    const caps = profile.capabilities?.qualities;
    if (Array.isArray(caps)) return caps;
    return profile.protocol === 'gemini' || profile.protocol === 'chat_image' ? [] : ALL_QUALITIES;
  };

  const maxReferences = (profile = selected()) => {
    return profile?.capabilities?.max_references ?? 8;
  };

  function choose(id) {
    const profile = catalog('image').find(p => p.id === id);
    if (id !== 'subscription' && !profile) return;
    const prev = S.composer.imageBackend || {};
    if (profile) {
      const list = modelsOf(profile);
      const keepModel = prev.profile_id === profile.id && prev.api_model && list.includes(prev.api_model);
      S.composer.imageBackend = {
        ...prev,
        source: 'api',
        profile_id: profile.id,
        api_model: keepModel ? prev.api_model : profile.model,
      };
      const caps = profile.capabilities;
      if (caps) {
        const c = S.composer;
        if (!caps.transparent) c.transparent = false;
        if (!caps.edit || !caps.max_references) c.stitch = '关';
        if (caps.ratios?.length && !caps.ratios.includes(c.ratio === '自动' ? 'auto' : c.ratio)) c.ratio = label(caps.ratios[0]);
        if (caps.sizes?.length && !caps.sizes.some(v => label(v) === c.size)) c.size = label(caps.sizes[0]);
      }
    } else {
      S.composer.imageBackend = { ...prev, source: 'subscription', profile_id: null, api_model: null };
      const c = S.composer;
      if (!CORE_RATIOS.includes(c.ratio === '自动' ? 'auto' : c.ratio)) c.ratio = '3:2';
    }
    StudioService.saveDraft();
    reconcileOpenParams();
    refresh();
  }

  function chooseModel(modelId) {
    const profile = selected();
    if (!profile || !modelId) return;
    S.composer.imageBackend = {
      ...S.composer.imageBackend,
      source: 'api',
      profile_id: profile.id,
      api_model: modelId,
    };
    StudioService.saveDraft();
    reconcileOpenParams();
    refresh();
  }

  function reconcileOpenParams() {
    const sheet = typeof topSheet === 'function' ? topSheet() : null;
    if (sheet && sheet.querySelector('[data-image-params]')) {
      const body = sheet.querySelector('.sheet-body');
      if (body && typeof paramsBody === 'function') {
        const scroll = body.scrollTop;
        body.innerHTML = paramsBody();
        hydrateIcons(body);
        body.scrollTop = scroll;
        StudioQuickSettings.paintParameters(sheet);
      }
    }
    const landscape = document.getElementById('landscape-parameters');
    if (landscape && landscape.querySelector('[data-image-params]') && typeof paramsBody === 'function') {
      const scroll = landscape.scrollTop;
      const html = `<div class="landscape-panel-heading"><b>生成参数</b><span>与创作一起调整</span></div>${paramsBody()}`;
      landscape.innerHTML = html;
      landscape.dataset.html = html;
      hydrateIcons(landscape);
      landscape.scrollTop = scroll;
      StudioQuickSettings.paintParameters(landscape);
    }
  }

  function boundarySummary(profile) {
    if (!profile?.capabilities) return '';
    const caps = profile.capabilities;
    const editable = caps.edit && caps.max_references > 0;
    const bits = [];
    if (profile.protocol && profile.protocol !== 'images') bits.push(PROTOCOL_LABELS[profile.protocol] || profile.protocol);
    if (!editable) bits.push('仅文生图');
    else if (caps.max_references !== 8) bits.push(`最多 ${caps.max_references} 张参考图`);
    if (!caps.inpaint) bits.push('不支持局部重绘');
    if (!caps.transparent) bits.push('不支持透明背景');
    if (profile.size_mode === 'standard' && profile.protocol === 'images') bits.push('标准像素 ≤3840');
    else if (profile.size_mode === 'tier') bits.push('档位尺寸');
    else if (profile.size_mode === 'omit') bits.push('省略 size');
    return bits.join(' · ');
  }

  /* Kept empty on Create/Upscale pages: source switching lives in Settings. */
  function barHTML() {
    return '';
  }

  /* Compact source summary + active model/quality controls inside Params Sheet & Landscape Inspector. */
  function paramsSectionHTML() {
    const active = selected();
    const sub = selectedSubscription();
    const models = active ? modelsOf(active) : [];
    const currentModel = active ? selectedModel(active) : '';
    const qualities = allowedQualities(active);
    const showStream = !active || !!active.capabilities?.stream;
    const hint = boundarySummary(active);
    const sourceName = active ? active.name : (sub?.name || 'ChatGPT 订阅');
    const sourceMeta = active
      ? [PROTOCOL_LABELS[active.protocol] || active.protocol, hint].filter(Boolean).join(' · ')
      : [sub?.authenticated ? '已连接' : '未连接', sub?.account_hint].filter(Boolean).join(' · ');
    return `<div data-image-params class="params-channel-block">
      <div class="channel-summary-row">
        <div class="channel-summary-info">
          <span class="channel-summary-k">当前图片渠道</span>
          <b>${esc(sourceName)}</b>
          ${sourceMeta ? `<small data-channel-boundary>${esc(sourceMeta)}</small>` : '<small data-channel-boundary hidden></small>'}
        </div>
        <button type="button" class="ghost-btn channel-switch-link" data-act="open-channel-settings">去设置切换${icon('chevr', 14)}</button>
      </div>
      <div data-for-source="subscription"${active ? ' hidden' : ''}>
        <div class="field-label provider-heading"><span>图片模型</span><small>长按选项可固定</small></div>
        <div class="opts backend-options">${StudioQuickSettings.imageModels.map(([value, title]) =>
          `<button type="button" class="opt" data-act="backend-opt" data-k="image_model" data-v="${value}">${title}</button>`).join('')}</div>
      </div>
      <div data-for-source="api"${active ? '' : ' hidden'}>
        ${models.length > 1 ? `<div class="field-label provider-heading"><span>渠道模型</span><button type="button" class="link-btn" data-act="image-api">编辑档位</button></div>
        <div class="opts backend-options">${models.map(m =>
          `<button type="button" class="opt${m === currentModel ? ' on' : ''}" data-act="backend-opt" data-k="api_model" data-v="${esc(m)}" aria-pressed="${m === currentModel}">${esc(m)}</button>`).join('')}</div>` : `<div class="field-label provider-heading"><span>模型：${esc(currentModel)}</span><button type="button" class="link-btn" data-act="image-api">编辑档位</button></div>`}
      </div>
      ${qualities.length ? `<div class="field-label">图片质量</div><div class="opts c4">${qualities.map(q =>
        `<button type="button" class="opt" data-act="backend-opt" data-k="quality" data-v="${q}">${QUALITY_LABELS[q] || q}</button>`).join('')}</div>` : ''}
      ${showStream && active ? `<div class="field-label">显影帧</div><div class="opts c4">${[0, 1, 2, 3].map(n =>
        `<button type="button" class="opt" data-act="backend-opt" data-k="partial_images" data-v="${n}">${n === 0 ? '关闭' : n + ' 帧'}</button>`).join('')}</div>` : ''}
    </div>`;
  }

  /* Native .s-row unified source list embedded directly inside Settings screen cards. */
  function settingsListHTML(kind) {
    const profiles = catalog(kind);
    const isApiDefault = S.settings.imageBackend?.source === 'api';
    const activeApiId = kind === 'image'
      ? (isApiDefault ? (S.settings.imageBackend.profile_id || profiles.find(p => p.active)?.id) : null)
      : profiles.find(p => p.active)?.id;

    if (kind === 'image') {
      const accounts = subAccounts();
      const activeSubId = !isApiDefault ? (S.settings.imageBackend?.subscription_id || accounts.find(a => a.active)?.id || 'default') : null;
      const subRows = accounts.map(acc => {
        const isDefault = !isApiDefault && activeSubId === acc.id;
        const badge = acc.authenticated ? '已连接' : (acc.expired ? '需重登' : '未连接');
        const subText = ['ChatGPT 订阅', badge, acc.account_hint].filter(Boolean).join(' · ');
        return `<div class="s-row channel-setting-row">
          <button type="button" class="s-l channel-row-edit" data-sub-manage="${esc(acc.id)}"><b>${esc(acc.name)}</b><small>${esc(subText)}</small></button>
          <div class="channel-row-right">
            <span class="channel-dot ${acc.authenticated ? 'ok' : 'warn'}" aria-hidden="true"></span>
            <button type="button" class="pill-btn${isDefault ? ' strong' : ''}" data-sub-default="${esc(acc.id)}" ${isDefault ? 'disabled' : ''}>${isDefault ? '默认' : '启用'}</button>
            <button type="button" class="icon-btn channel-edit-ic" data-sub-manage="${esc(acc.id)}" aria-label="管理 ${esc(acc.name)}">${icon('chevr', 16)}</button>
          </div>
        </div>`;
      });
      const apiRows = profiles.map(p => {
        const isDefault = activeApiId === p.id;
        const mCount = modelsOf(p).length;
        const sub = [PROTOCOL_LABELS[p.protocol] || p.protocol, mCount > 1 ? `${p.model} 等 ${mCount} 个模型` : p.model, hostOf(p.base_url)].filter(Boolean).join(' · ');
        return `<div class="s-row channel-setting-row">
          <button type="button" class="s-l channel-row-edit" data-channel-edit-kind="image" data-channel-edit-id="${esc(p.id)}"><b>${esc(p.name)}</b><small>${esc(sub)}</small></button>
          <div class="channel-row-right">
            <button type="button" class="pill-btn${isDefault ? ' strong' : ''}" data-channel-default="${esc(p.id)}" ${isDefault ? 'disabled' : ''}>${isDefault ? '默认' : '启用'}</button>
            <button type="button" class="icon-btn channel-edit-ic" data-channel-edit-kind="image" data-channel-edit-id="${esc(p.id)}" aria-label="编辑 ${esc(p.name)}">${icon('chevr', 16)}</button>
          </div>
        </div>`;
      });
      return [...subRows, ...apiRows,
        `<button type="button" class="s-row channel-add-row" data-act="channels-image"><span class="s-l"><b>新增或管理图片渠道</b><small>支持多 ChatGPT 订阅账号、OpenAI Images、Chat 生图、Gemini 与 Responses</small></span><span class="s-r">${icon('plus', 16)}</span></button>`,
      ].join('');
    }

    const textRows = [
      ...profiles.map(p => {
        const isDefault = activeApiId === p.id;
        const sub = [PROTOCOL_LABELS[p.protocol] || p.protocol, p.model, p.enabled === false ? '未启用' : '润色与验收', hostOf(p.base_url)].filter(Boolean).join(' · ');
        return `<div class="s-row channel-setting-row">
          <button type="button" class="s-l channel-row-edit" data-channel-edit-kind="text" data-channel-edit-id="${esc(p.id)}"><b>${esc(p.name)}</b><small>${esc(sub)}</small></button>
          <div class="channel-row-right">
            <button type="button" class="pill-btn${isDefault ? ' strong' : ''}" data-text-default="${esc(p.id)}" ${isDefault ? 'disabled' : ''}>${isDefault ? '默认' : '启用'}</button>
            <button type="button" class="icon-btn channel-edit-ic" data-channel-edit-kind="text" data-channel-edit-id="${esc(p.id)}" aria-label="编辑 ${esc(p.name)}">${icon('chevr', 16)}</button>
          </div>
        </div>`;
      }),
      `<button type="button" class="s-row channel-add-row" data-act="channels-text"><span class="s-l"><b>${profiles.length ? '新增或管理语言模型' : '配置自定义语言模型 API'}</b><small>用于提示词润色与超分视觉验收，可复用已有图片渠道密钥</small></span><span class="s-r">${icon('plus', 16)}</span></button>`,
    ];
    return textRows.join('');
  }

  /* Legacy alias kept for compatibility with any caller calling StudioChannels.picker() */
  function picker() {
    return barHTML();
  }

  const appliedDisabled = new WeakMap();
  function guard(el, blocked, explanation) {
    if (blocked) {
      if (!appliedDisabled.has(el)) appliedDisabled.set(el, el.title || '');
      el.dataset.channelUnavailable = 'true';
      el.setAttribute('aria-disabled', 'true');
      el.title = explanation;
    } else if (appliedDisabled.has(el)) {
      delete el.dataset.channelUnavailable;
      el.removeAttribute('aria-disabled');
      el.title = appliedDisabled.get(el);
      appliedDisabled.delete(el);
    }
  }

  function paint() {
    const profile = selected(), caps = profile?.capabilities;
    const activeId = profile?.id || 'subscription';
    const currentModel = selectedModel(profile);
    document.querySelectorAll('[data-channel-choice]').forEach(el => {
      const on = el.dataset.channelChoice === activeId;
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('[data-channel-model]').forEach(el => {
      const on = el.dataset.channelModel === currentModel;
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    });
    const editable = caps ? caps.edit && caps.max_references > 0 : true;
    for (const el of document.querySelectorAll('[data-act="opt"],[data-act="sw"],[data-act="v-up"],[data-act="v-redraw"],#qe-send,#qs-form [type="submit"],[data-act="up-start"],[data-act="up-go"],[data-act="generate"]')) {
      const { act, k, v } = el.dataset;
      let blocked = false, why = '当前渠道不支持此选项';
      if (k === 'ratio') blocked = !!caps && !caps.ratios.includes(v === '自动' ? 'auto' : v);
      if (k === 'size') blocked = !!caps && !caps.sizes.some(id => label(id) === v);
      if (k === 'transparent') blocked = !!caps && !caps.transparent;
      if (k === 'stitch' && v !== '关' || ['v-up', 'up-go', 'up-start'].includes(act)) blocked = !editable;
      if (act === 'v-redraw') blocked = !!caps && !caps.inpaint;
      if (el.matches('#qe-send,#qs-form [type="submit"]') && S.settings.quick?.useRef) blocked = !editable;
      if (act === 'generate' && caps && S.composer.refs.length > caps.max_references) {
        blocked = true;
        why = `当前渠道最多接受 ${caps.max_references} 张参考图，请移除多余图片或切换渠道`;
      }
      guard(el, blocked, why);
    }
    const hint = boundarySummary(profile);
    document.querySelectorAll('[data-channel-boundary]').forEach(el => {
      el.textContent = hint;
      el.hidden = !hint;
    });
  }

  document.addEventListener('click', async event => {
    const blocked = event.target?.closest?.('[data-channel-unavailable]');
    if (blocked) {
      event.preventDefault();
      event.stopImmediatePropagation();
      toast(blocked.title);
      return;
    }
    const choice = event.target?.closest?.('[data-channel-choice]');
    if (choice) {
      event.preventDefault();
      choose(choice.dataset.channelChoice);
      return;
    }
    const modelBtn = event.target?.closest?.('[data-channel-model]');
    if (modelBtn) {
      event.preventDefault();
      chooseModel(modelBtn.dataset.channelModel);
      return;
    }
    const editBtn = event.target?.closest?.('[data-channel-edit-id]');
    if (editBtn) {
      event.preventDefault();
      const kind = editBtn.dataset.channelEditKind;
      const profile = catalog(kind).find(p => p.id === editBtn.dataset.channelEditId);
      if (profile) form(kind, profile, profile.preset, () => StudioService.reloadPreferences());
      return;
    }
    const subManage = event.target?.closest?.('[data-sub-manage]');
    if (subManage) {
      event.preventDefault();
      const acc = subAccounts().find(a => a.id === subManage.dataset.subManage);
      if (acc) subscriptionSheet(acc, () => StudioService.reloadPreferences());
      return;
    }
    const subDef = event.target?.closest?.('[data-sub-default]');
    if (subDef && !subDef.disabled) {
      event.preventDefault();
      const id = subDef.dataset.subDefault;
      try {
        await StudioFeedback.runButton(subDef, async () => {
          subDef.disabled = true;
          await StudioService.api('/api/settings/codex-accounts/' + id + '/select', { method: 'POST' });
          await StudioService.reloadPreferences();
          S.composer.imageBackend = null;
          StudioService.saveDraft();
          reconcileOpenParams();
          refresh();
          toast('已切换默认订阅账号');
        }, {manageDisabled: false});
      } catch (error) {
        StudioService.report(error);
        subDef.disabled = false;
      }
      return;
    }
    const defBtn = event.target?.closest?.('[data-channel-default]');
    if (defBtn && !defBtn.disabled) {
      event.preventDefault();
      const id = defBtn.dataset.channelDefault;
      try {
        await StudioFeedback.runButton(defBtn, async () => {
          defBtn.disabled = true;
          if (id === 'subscription') {
            await StudioService.api('/api/settings', { method: 'PATCH', body: { image_backend: { source: 'subscription' } } });
          } else {
            await StudioService.api('/api/settings/providers/image/' + id + '/select', { method: 'POST' });
          }
          await StudioService.reloadPreferences();
          S.composer.imageBackend = null;
          StudioService.saveDraft();
          reconcileOpenParams();
          refresh();
          toast('已切换默认图片渠道');
        }, {manageDisabled: false});
      } catch (error) {
        StudioService.report(error);
        defBtn.disabled = false;
      }
      return;
    }
    const textDef = event.target?.closest?.('[data-text-default]');
    if (textDef && !textDef.disabled) {
      event.preventDefault();
      try {
        await StudioFeedback.runButton(textDef, async () => {
          textDef.disabled = true;
          await StudioService.api('/api/settings/providers/text/' + textDef.dataset.textDefault + '/select', { method: 'POST' });
          await StudioService.reloadPreferences();
          toast('已切换默认语言模型');
        }, {manageDisabled: false});
      } catch (error) {
        StudioService.report(error);
        textDef.disabled = false;
      }
    }
  }, true);

  const field = (name, title, value, attrs = '') =>
    `<label class="field-label"><span>${title}</span><input class="input" name="${name}" value="${esc(value || '')}" ${attrs}></label>`;
  const select = (name, title, items, value) =>
    `<label class="field-label"><span>${title}</span><select class="input" name="${name}">${options(items, value)}</select></label>`;

  function form(kind, profile, preset, onDone, shortcut = false) {
    const text = kind === 'text';
    const p = profile || {};
    const initialPreset = !text ? (p.preset || preset || 'compatible') : 'compatible';
    const def = PRESET_DEFS[initialPreset] || PRESET_DEFS.compatible;
    const cap = p.capabilities ? { ...def.capabilities, ...p.capabilities } : { ...def.capabilities };
    const protocol = p.protocol || (text ? 'chat' : def.protocol);
    const name = p.name || (text ? '语言模型' : (p.id ? '图片渠道' : (initialPreset === 'gemini_api' ? 'Gemini 官方 API' : initialPreset === 'chat_image' ? 'NanoBanana / Chat 生图' : initialPreset === 'antigravity' ? '反重力生图网关' : initialPreset === 'responses' ? 'Responses 生图' : '中转图片 API')));
    const baseUrl = p.base_url ?? (text ? '' : def.base_url);
    const model = p.model ?? (text ? '' : def.model);
    const auth = p.auth || (text ? 'bearer' : def.auth);
    const sizeMode = p.size_mode || def.size_mode || 'standard';
    const editField = p.edit_field || def.edit_field || 'image';
    const sendBg = p.send_background || def.send_background || 'transparent_only';
    const sendQuality = p.send_quality ?? def.send_quality ?? (protocol !== 'gemini' && protocol !== 'chat_image');
    const sendN = p.send_n ?? def.send_n ?? (protocol === 'images');
    const promptMode = p.prompt_mode || 'raw';
    const promptTemplate = p.prompt_template || '';
    const proxyMode = p.proxy_mode || 'inherit';
    const proxyOptions = [['inherit', '跟随全局出站代理'], ['direct', '强制直连（不走代理，适合桥接层）'], ['proxy', '强制走代理']];
    const selectedModels = new Set(p.id ? modelsOf(p) : [model, ...(def.models || [])].filter(Boolean));
    const reusable = allProviders().filter(item => item.id !== p.id && item.auth !== 'none');

    const toggleRow = (key, title, sub, checked) =>
      `<label class="channel-switch-row"><span class="rl">${title}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" name="${key}" ${checked ? 'checked' : ''}><span class="switch-track" aria-hidden="true"></span></label>`;

    const pillGroup = (groupName, title, values, activeList, labelFn = v => v) =>
      `<div class="channel-pill-group" data-pill-group="${groupName}"><div class="field-label"><span>${title}</span></div><div class="opts channel-toggle-opts">${values.map(v =>
        `<button type="button" class="opt${activeList.includes(v) ? ' on' : ''}" data-toggle-group="${groupName}" data-toggle-val="${esc(v)}" aria-pressed="${activeList.includes(v)}">${esc(labelFn(v))}</button>`).join('')}</div></div>`;

    const layer = openSheet({
      title: (p.id ? '编辑' : '新增') + names[kind],
      stack: true,
      cls: 'provider-sheet',
      html: `<form class="provider-form channel-form" autocomplete="off">
        ${!text && !p.id ? `<div class="channel-preset-bar" role="group" aria-label="渠道模板">${Object.entries(PRESET_DEFS).map(([k, item]) =>
          `<button type="button" class="opt tall${k === initialPreset ? ' on' : ''}" data-preset-pick="${k}" aria-pressed="${k === initialPreset}">${esc(item.label)}<small>${esc(item.desc)}</small></button>`).join('')}</div>` : ''}
        <input type="hidden" name="preset" value="${esc(initialPreset)}">
        <div class="provider-fields">
          ${field('name', '档位名称', name, 'required maxlength="60" placeholder="例如：可乐AI / Gemini 官方"')}
          ${reusable.length ? `<label class="field-label"><span>复用已有站点凭证（可选）</span><select class="input" name="inherit_from"><option value="">不复用，单独填写地址与密钥</option>${reusable.map(item =>
            `<option value="${esc(item.id)}" data-url="${esc(item.base_url)}" data-auth="${esc(item.auth)}">${esc(item.name)} · ${esc(hostOf(item.base_url))}</option>`).join('')}</select></label>` : ''}
          ${field('base_url', 'API 地址（HTTPS）', baseUrl, 'type="url" required placeholder="https://api.example.com/v1"')}
          ${select('protocol', '接口协议', text
            ? [['chat', 'Chat Completions'], ['responses', 'Responses'], ['messages', 'Anthropic Messages'], ['gemini', 'Gemini']]
            : [['images', 'OpenAI Images (/images/*)'], ['chat_image', 'Chat 生图 (/chat/completions)'], ['gemini', 'Gemini 原生 (:generateContent)'], ['responses', 'Responses 工具 (/responses)']], protocol)}
          ${select('auth', '认证方式', [['bearer', 'Authorization: Bearer'], ['x-goog-api-key', 'x-goog-api-key'], ['x-api-key', 'x-api-key'], ['api-key', 'api-key'], ['none', '无认证']], auth)}
          <label class="field-label field-full"><span>API 密钥</span><input class="input" name="api_key" value="" type="password" autocomplete="new-password" maxlength="2048" placeholder="${p.id ? '已保存，留空沿用原密钥' : '填写此站点的 API 密钥'}"></label>
        </div>
        <div class="channel-model-section">
          <div class="channel-model-head">
            ${field('model', text ? '主模型 ID' : '默认模型 ID', model, 'required maxlength="128" placeholder="例如：gpt-image-2.6-sunburst"')}
            ${!text ? '<button type="button" class="secondary channel-fetch-btn" data-channel-test>拉取模型</button>' : ''}
          </div>
          <datalist data-model-catalog></datalist>
          ${!text ? `<div class="channel-models-box">
            <div class="field-label provider-heading"><span>本渠道可切换模型</span><small>创作页可一键切换，不用重复填密钥</small></div>
            <div class="channel-selected-models" data-selected-models></div>
            <div class="channel-add-model-row"><input class="input" type="text" data-add-model-input placeholder="输入模型 ID 回车添加（如 gpt-image-2.5-sunburst）" maxlength="128"><button type="button" class="pill-btn" data-add-model-btn>添加</button></div>
            <div class="channel-catalog-picker" data-catalog-picker hidden></div>
          </div>` : `${field('vision_model', '带图模型 ID（可选）', p.vision_model, 'placeholder="留空则沿用主模型"')}${select('proxy_mode', '代理策略', proxyOptions, proxyMode)}${toggleRow('enabled', '启用为润色与超分验收模型', '开启后替代订阅文本通道执行润色和验收', p.enabled !== false)}`}
        </div>
        ${!text ? `<div class="channel-cap-section">
          ${pillGroup('ratios', '支持画幅', ALL_RATIOS, cap.ratios || ALL_RATIOS, label)}
          ${pillGroup('sizes', '支持尺寸档位', ALL_SIZES, cap.sizes || ALL_SIZES, label)}
          <div data-quality-section>
            ${pillGroup('qualities', '支持图片质量（全不选则不传 quality）', ALL_QUALITIES, sendQuality ? (cap.qualities || []) : [], q => QUALITY_LABELS[q] || q)}
          </div>
          <div class="provider-fields channel-compact-grid">
            ${select('size_mode', '尺寸参数发送方式', [
              ['standard', '标准像素（≤3840，16:9 4K=3840×2160，推荐）'],
              ['pixels', '长边像素（4K=4096×2304）'],
              ['tier', '档位字符串（1K / 2K / 4K）'],
              ['omit', '不传 size 参数'],
            ], sizeMode)}
            ${field('max_references', '最多参考图数量（0–14）', String(cap.max_references ?? 8), 'type="number" min="0" max="14" required')}
          </div>
          <div class="channel-switches">
            ${toggleRow('edit', '图生图与超分', '支持携带参考图进行编辑、速改和超分', cap.edit !== false)}
            ${toggleRow('inpaint', '局部重绘', '支持查看器框选区域局部重绘', cap.inpaint !== false)}
            ${toggleRow('transparent', '透明背景', '允许请求 background=transparent', !!cap.transparent)}
            ${toggleRow('stream', '流式显影预览', '仅当上游支持 SSE partial_images 时开启', !!cap.stream)}
          </div>
        </div>
        <details class="provider-advanced channel-adv">
          <summary>高级协议与提示词设置</summary>
          <div class="channel-adv-body">
            <div class="provider-fields">
              ${select('edit_field', '多参考图上传字段', [
                ['image', '重复 image 字段（NewAPI / 可乐AI 推荐）'],
                ['image[]', 'image[] 数组字段'],
                ['json', 'JSON images 数组'],
              ], editField)}
              ${select('send_background', 'background 字段发送策略', [
                ['transparent_only', '仅开透明背景时发送（推荐）'],
                ['always', '总是发送（含 auto）'],
                ['never', '从不发送'],
              ], sendBg)}
              ${select('prompt_mode', '生图提示词包装', [
                ['raw', '纯净直传（不拼订阅模板，推荐）'],
                ['global', '沿用全局生图模板'],
                ['custom', '渠道专属模板'],
              ], promptMode)}
              ${select('proxy_mode', '出站代理策略', proxyOptions, proxyMode)}
            </div>
            <label class="field-label" data-custom-prompt-wrap${promptMode === 'custom' ? '' : ' hidden'}><span>渠道专属模板（需含 {prompt}）</span><textarea class="input mono" name="prompt_template" rows="3" placeholder="{prompt}">${esc(promptTemplate)}</textarea></label>
            ${toggleRow('send_n', '附带 n=1 参数', '部分 OpenAI Images 中转站推荐显式传 n: 1', !!sendN)}
            <label class="field-label"><span>附加请求参数 JSON（支持字符串与嵌套对象如 extra_body）</span><textarea class="input mono" name="parameters" rows="3">${esc(JSON.stringify(p.parameters || {}, null, 2))}</textarea></label>
            <div class="provider-fields">
              ${field('models_route', '模型目录相对路径', p.routes?.models, 'placeholder="models"')}
              ${field('generate_route', '生成相对路径', p.routes?.generate, 'placeholder="使用协议默认路径"')}
              ${field('edit_route', '编辑相对路径', p.routes?.edit, 'placeholder="使用协议默认路径"')}
            </div>
          </div>
        </details>` : ''}
        <p class="provider-status note" role="status" aria-live="polite"></p>
        <div class="channel-form-footer">
          <div class="provider-actions">
            <button type="button" class="secondary" data-channel-test>测试连接</button>
            ${text ? '<button type="submit" class="primary">保存档位</button>' : '<button type="button" class="secondary" data-channel-sample>生图自检（消耗 1–2 次）</button>'}
          </div>
          ${text ? '' : `<button type="submit" class="primary channel-save-btn">${shortcut ? '保存' : '保存档位'}</button>`}
          ${p.id ? `<button type="button" class="link-btn danger channel-delete-inline" data-inline-delete>移除此档位</button>` : ''}
        </div>
      </form>`
    });

    const f = layer.querySelector('form'), get = n => f.elements.namedItem(n), status = f.querySelector('[role=status]');
    const catalogList = f.querySelector('[data-model-catalog]');
    catalogList.id = uid('channel-models');
    get('model').setAttribute('list', catalogList.id);
    const initialHint = text ? '测试连接会发送一次短文本请求。' : '点击「测试连接」或「拉取模型」查询可用模型并一键勾选。';
    const show = (msg, tone = '') => { status.textContent = msg; status.dataset.tone = tone; };
    let controller = null, discoveredModels = [], pendingDelete = false;

    const pillValues = group => [...f.querySelectorAll(`[data-toggle-group="${group}"].on`)].map(b => b.dataset.toggleVal);
    const setPillValues = (group, values) => {
      const set = new Set(values);
      f.querySelectorAll(`[data-toggle-group="${group}"]`).forEach(b => {
        const on = set.has(b.dataset.toggleVal);
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      });
    };

    function renderSelectedModels() {
      if (text) return;
      const box = f.querySelector('[data-selected-models]');
      const primary = get('model').value.trim();
      if (primary) selectedModels.add(primary);
      const list = [...selectedModels].filter(Boolean);
      box.innerHTML = list.length
        ? list.map(m => `<span class="model-tag${m === primary ? ' primary-model' : ''}"><button type="button" data-set-primary="${esc(m)}" title="设为默认模型">${esc(m)}${m === primary ? ' · 默认' : ''}</button>${list.length > 1 ? `<button type="button" class="tag-x" data-rm-model="${esc(m)}" aria-label="移除 ${esc(m)}">×</button>` : ''}</span>`).join('')
        : '<span class="note">填写默认模型后将显示在这里</span>';
      renderDiscoveredModels();
    }

    function renderDiscoveredModels() {
      if (text) return;
      const pickerBox = f.querySelector('[data-catalog-picker]');
      if (!discoveredModels.length) { pickerBox.hidden = true; return; }
      pickerBox.hidden = false;
      const primary = get('model').value.trim();
      pickerBox.innerHTML = `<div class="field-label"><span>从接口目录勾选模型（${discoveredModels.length}）</span></div><div class="catalog-chips">${discoveredModels.slice(0, 60).map(m => {
        const on = selectedModels.has(m) || m === primary;
        return `<button type="button" class="opt${on ? ' on' : ''}" data-catalog-toggle="${esc(m)}" aria-pressed="${on}">${esc(m)}</button>`;
      }).join('')}</div>`;
    }

    function applyPreset(key) {
      const target = PRESET_DEFS[key];
      if (!target || text) return;
      get('preset').value = key;
      get('protocol').value = target.protocol;
      get('auth').value = target.auth;
      if (target.base_url || key === 'antigravity') get('base_url').value = target.base_url;
      get('model').value = target.model;
      selectedModels.clear();
      for (const m of [target.model, ...(target.models || [])]) if (m) selectedModels.add(m);
      get('size_mode').value = target.size_mode;
      get('edit_field').value = target.edit_field;
      get('send_background').value = target.send_background;
      get('prompt_mode').value = target.prompt_mode;
      get('send_n').checked = !!target.send_n;
      get('max_references').value = String(target.capabilities.max_references);
      get('edit').checked = !!target.capabilities.edit;
      get('inpaint').checked = !!target.capabilities.inpaint;
      get('transparent').checked = !!target.capabilities.transparent;
      get('stream').checked = !!target.capabilities.stream;
      setPillValues('ratios', target.capabilities.ratios);
      setPillValues('sizes', target.capabilities.sizes);
      setPillValues('qualities', target.capabilities.qualities);
      f.querySelectorAll('[data-preset-pick]').forEach(btn => {
        const on = btn.dataset.presetPick === key;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', String(on));
      });
      renderSelectedModels();
      updateForm();
    }

    function updateForm() {
      const proto = get('protocol').value;
      const inheritId = get('inherit_from')?.value || '';
      if (!text) {
        const noTransparent = proto === 'gemini' || proto === 'chat_image';
        get('transparent').disabled = noTransparent;
        if (noTransparent) get('transparent').checked = false;
        get('inpaint').disabled = !get('edit').checked || Number(get('max_references').value) === 0;
        if (get('inpaint').disabled) get('inpaint').checked = false;
        const qWrap = f.querySelector('[data-quality-section]');
        if (qWrap) qWrap.hidden = noTransparent;
        const customWrap = f.querySelector('[data-custom-prompt-wrap]');
        if (customWrap) customWrap.hidden = get('prompt_mode').value !== 'custom';
      }
      const needsKey = get('auth').value !== 'none' && !inheritId && (!p.id || get('base_url').value.trim() !== p.base_url || get('auth').value !== p.auth);
      get('api_key').required = needsKey;
      get('api_key').disabled = get('auth').value === 'none';
      if (inheritId) get('api_key').placeholder = '已复用所选渠道的服务器密钥（留空即可）';
      else if (p.id) get('api_key').placeholder = '已保存，留空沿用原密钥';
      else get('api_key').placeholder = '填写此站点的 API 密钥';
    }

    get('inherit_from')?.addEventListener('change', () => {
      const opt = get('inherit_from').selectedOptions[0];
      if (opt?.value) {
        if (opt.dataset.url) get('base_url').value = opt.dataset.url;
        if (opt.dataset.auth) get('auth').value = opt.dataset.auth;
        get('api_key').value = '';
        show('将复用所选渠道的服务器密钥（仅限同域名，密钥不下发到浏览器）', 'ok');
      }
      updateForm();
    });

    get('protocol').onchange = () => {
      const proto = get('protocol').value;
      const isGeminiOfficial = !text && get('preset')?.value === 'gemini_api';
      get('auth').value = proto === 'messages' ? 'x-api-key' : proto === 'gemini' && isGeminiOfficial ? 'x-goog-api-key' : 'bearer';
      updateForm();
    };

    get('model').addEventListener('change', renderSelectedModels);

    f.addEventListener('click', async event => {
      const presetBtn = event.target.closest('[data-preset-pick]');
      if (presetBtn) { applyPreset(presetBtn.dataset.presetPick); return; }

      const toggleBtn = event.target.closest('[data-toggle-group]');
      if (toggleBtn) {
        const on = !toggleBtn.classList.contains('on');
        toggleBtn.classList.toggle('on', on);
        toggleBtn.setAttribute('aria-pressed', String(on));
        updateForm();
        return;
      }

      const rmBtn = event.target.closest('[data-rm-model]');
      if (rmBtn) {
        const target = rmBtn.dataset.rmModel;
        selectedModels.delete(target);
        if (get('model').value.trim() === target) {
          const next = [...selectedModels][0] || '';
          get('model').value = next;
        }
        renderSelectedModels();
        return;
      }

      const primaryBtn = event.target.closest('[data-set-primary]');
      if (primaryBtn) {
        get('model').value = primaryBtn.dataset.setPrimary;
        renderSelectedModels();
        return;
      }

      const catBtn = event.target.closest('[data-catalog-toggle]');
      if (catBtn) {
        const id = catBtn.dataset.catalogToggle;
        if (selectedModels.has(id) && selectedModels.size > 1) {
          selectedModels.delete(id);
          if (get('model').value.trim() === id) get('model').value = [...selectedModels][0] || '';
        } else {
          selectedModels.add(id);
          if (!get('model').value.trim()) get('model').value = id;
        }
        renderSelectedModels();
        return;
      }

      if (event.target.closest('[data-add-model-btn]')) {
        const inp = f.querySelector('[data-add-model-input]');
        const val = inp.value.trim();
        if (val) {
          selectedModels.add(val);
          if (!get('model').value.trim()) get('model').value = val;
          inp.value = '';
          renderSelectedModels();
        }
        return;
      }

      const delBtn = event.target.closest('[data-inline-delete]');
      if (delBtn && p.id) {
        if (!pendingDelete) {
          pendingDelete = true;
          delBtn.textContent = `确认移除「${p.name}」？`;
          return;
        }
        try {
          await StudioFeedback.runButton(delBtn, async () => {
            delBtn.disabled = true;
            await StudioService.api(`/api/settings/providers/${kind}/${p.id}`, { method: 'DELETE' });
            await StudioService.reloadPreferences();
            StudioImageProvider.paint();
            await traverseHistory(() => topSheet() === layer ? 1 : 0);
            onDone?.();
            toast('档位已移除');
          }, {manageDisabled: false});
        } catch (error) {
          show(error.message, 'failed');
          delBtn.disabled = false;
          pendingDelete = false;
          delBtn.textContent = '移除此档位';
        }
      }
    });

    f.querySelector('[data-add-model-input]')?.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        f.querySelector('[data-add-model-btn]')?.click();
      }
    });

    show(initialHint);
    renderSelectedModels();
    updateForm();
    f.addEventListener('input', event => {
      if (event.target.name === 'base_url') { catalogList.replaceChildren(); discoveredModels = []; renderDiscoveredModels(); }
      updateForm();
    });

    function payload() {
      if (!f.reportValidity()) return;
      const primaryModel = get('model').value.trim();
      const data = {
        name: get('name').value.trim(),
        base_url: get('base_url').value.trim(),
        model: primaryModel,
        auth: get('auth').value,
        api_key: get('api_key').value.trim(),
        protocol: get('protocol').value,
        proxy_mode: get('proxy_mode')?.value || 'inherit',
      };
      if (get('inherit_from')?.value) data.inherit_from = get('inherit_from').value;
      if (p.id) Object.assign(data, { id: p.id, revision: p.revision });
      if (text) return { ...data, vision_model: get('vision_model').value.trim(), enabled: get('enabled').checked };

      const ratios = pillValues('ratios');
      const sizes = pillValues('sizes');
      const qualities = (data.protocol === 'gemini' || data.protocol === 'chat_image') ? [] : pillValues('qualities');
      if (!ratios.length || !sizes.length) throw new Error('至少选择一种画幅与尺寸档位');
      let parameters;
      try { parameters = JSON.parse(get('parameters').value || '{}'); }
      catch { throw new Error('附加请求参数需要有效的 JSON 对象'); }
      const routes = {};
      for (const [key, input] of [['models', 'models_route'], ['generate', 'generate_route'], ['edit', 'edit_route']]) {
        const val = get(input)?.value.trim();
        if (val) routes[key] = val;
      }
      const models = [primaryModel, ...[...selectedModels].filter(m => m && m !== primaryModel)];
      return {
        ...data,
        preset: get('preset').value || 'compatible',
        models,
        capabilities: {
          ratios,
          sizes,
          qualities,
          max_references: Number(get('max_references').value),
          transparent: get('transparent').checked,
          edit: get('edit').checked,
          inpaint: get('inpaint').checked,
          stream: get('stream').checked,
        },
        size_mode: get('size_mode').value,
        edit_field: get('edit_field').value,
        send_background: get('send_background').value,
        send_quality: qualities.length > 0,
        send_n: get('send_n').checked,
        prompt_mode: get('prompt_mode').value,
        prompt_template: get('prompt_template')?.value || '',
        parameters,
        routes,
      };
    }

    async function run(test, sample = false) {
      if (controller) return;
      let peers;
      try {
        const data = payload();
        if (!data) return;
        controller = new AbortController();
        const { signal } = controller;
        peers = [...f.querySelectorAll('button')].map(button => [button, button.disabled]);
        for (const [button] of peers) button.disabled = true;
        if (sample) data.sample = true;
        show(sample ? '正在验证生成与带图编辑…' : test ? '正在查询供应商与模型目录…' : '正在保存…');
        const path = shortcut && test ? '/api/settings/' + kind + '-api/test' : '/api/settings/providers/' + kind + (test ? '/test' : p.id ? '/' + p.id : '');
        const result = await StudioService.api(path, { method: test || !p.id ? 'POST' : 'PUT', body: data, signal, timeout: sample ? 220000 : 30000 });
        if (signal.aborted || !layer.isConnected) return;
        if (test) {
          if (result.models?.length) {
            discoveredModels = result.models;
            catalogList.replaceChildren(...result.models.map(id => { const o = document.createElement('option'); o.value = id; return o; }));
            renderDiscoveredModels();
          }
          show(result.message + (result.elapsed_ms ? ' · ' + result.elapsed_ms + ' ms' : ''), result.status);
          return;
        }
        get('api_key').value = '';
        await StudioService.reloadPreferences({ render: !shortcut });
        StudioImageProvider.paint();
        reconcileOpenParams();
        await traverseHistory(() => topSheet() === layer ? 1 : 0);
        onDone?.();
        toast('档位已保存');
      } catch (error) {
        if (error.name !== 'AbortError') show(error.message, 'failed');
      } finally {
        controller = null;
        for (const [button, disabled] of peers || []) button.disabled = disabled;
      }
    }

    // This form owns its peer locks and already announces the specific provider probe.
    const runFrom = (button, test, sample) => StudioFeedback.runButton(button, () => run(test, sample),
      {manageDisabled: false, localStatus: true});
    f.onsubmit = e => { e.preventDefault(); return runFrom(e.submitter || f.querySelector('[type=submit]'), false); };
    f.querySelectorAll('[data-channel-test]').forEach(btn => { btn.onclick = () => runFrom(btn, true); });
    const sampleBtn = f.querySelector('[data-channel-sample]');
    if (sampleBtn) sampleBtn.onclick = () => runFrom(sampleBtn, true, true);
    layer.cleanup = () => { controller?.abort(); get('api_key').value = ''; };
  }

  function subscriptionSheet(acc, onDone) {
    const isNew = !acc;
    const layer = openSheet({
      title: isNew ? '新增 ChatGPT 订阅账号' : `订阅账号 · ${acc.name}`,
      cls: 'provider-sheet',
      stack: true,
      html: `<form class="provider-form channel-form" autocomplete="off">
        ${isNew ? '<p class="note">每个订阅账号拥有独立的隔离 CODEX_HOME 目录，互不覆盖登录态，也不影响现有默认登录。</p>'
          : `<div class="provider-status note" data-tone="${acc.authenticated ? 'ok' : 'unverified'}">${acc.authenticated ? '已连接' : (acc.expired ? '登录已过期，请重新授权' : '尚未连接')}${acc.account_hint ? ' · ' + esc(acc.account_hint) : ''}</div>`}
        <div class="provider-fields">
          <label class="field-label field-full"><span>账号名称</span><input class="input" name="name" value="${esc(acc?.name || '')}" required maxlength="60" placeholder="例如：主号 Plus / 备用 Team"></label>
        </div>
        ${isNew ? '' : `<div class="channel-sub-actions">
          <button type="button" class="secondary" data-sub-act="login">${acc.authenticated ? '重新授权登录' : '去登录授权'}</button>
          <button type="button" class="secondary" data-sub-act="probe">运行生图检查</button>
          <button type="button" class="secondary" data-sub-act="logout">清除登录态</button>
        </div>`}
        <p class="provider-status note" role="status" aria-live="polite"></p>
        <div class="channel-form-footer">
          <button type="submit" class="primary channel-save-btn">${isNew ? '创建并去授权' : '保存名称'}</button>
          ${acc && !acc.is_default_home ? '<button type="button" class="link-btn danger channel-delete-inline" data-sub-act="delete">移除此订阅账号</button>' : ''}
        </div>
      </form>`,
    });
    const f = layer.querySelector('form'), status = f.querySelector('[role=status]');
    const show = (msg, tone = '') => { status.textContent = msg; status.dataset.tone = tone; };
    let pendingDelete = false;
    f.addEventListener('click', async event => {
      const btn = event.target.closest('[data-sub-act]');
      if (!btn || btn.disabled || !acc) return;
      const act = btn.dataset.subAct;
      if (act === 'login') {
        StudioService.connection(acc.id);
        return;
      }
      if (act === 'probe') {
        try {
          await StudioFeedback.runButton(btn, async () => {
            btn.disabled = true;
            show('正在提交生图检查任务…');
            await StudioService.api('/api/setup/probe?account_id=' + encodeURIComponent(acc.id), { method: 'POST', body: {} });
            await StudioService.refreshTasks();
            show('检查任务已加入队列，请前往任务页查看结果', 'ok');
            toast('生图检查已加入任务');
          }, {manageDisabled: false, localStatus: true});
        } catch (error) {
          show(error.message, 'failed');
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (act === 'logout') {
        try {
          await StudioFeedback.runButton(btn, async () => {
            btn.disabled = true;
            await StudioService.api('/api/settings/codex-accounts/' + acc.id + '/logout', { method: 'POST' });
            await StudioService.reloadPreferences();
            onDone?.();
            show('已清除该账号登录凭据', 'unverified');
            toast('已退出该订阅账号');
          }, {manageDisabled: false});
        } catch (error) {
          show(error.message, 'failed');
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (act === 'delete') {
        if (!pendingDelete) {
          pendingDelete = true;
          btn.textContent = `确认移除「${acc.name}」并清理其隔离目录？`;
          return;
        }
        try {
          await StudioFeedback.runButton(btn, async () => {
            btn.disabled = true;
            await StudioService.api('/api/settings/codex-accounts/' + acc.id, { method: 'DELETE' });
            await StudioService.reloadPreferences();
            await traverseHistory(() => topSheet() === layer ? 1 : 0);
            onDone?.();
            toast('订阅账号已移除');
          }, {manageDisabled: false});
        } catch (error) {
          show(error.message, 'failed');
          btn.disabled = false;
          pendingDelete = false;
          btn.textContent = '移除此订阅账号';
        }
      }
    });
    f.onsubmit = async event => {
      event.preventDefault();
      if (!f.reportValidity()) return;
      const name = f.elements.namedItem('name').value.trim();
      const submitBtn = f.querySelector('[type=submit]');
      try {
        await StudioFeedback.runButton(submitBtn, async () => {
          submitBtn.disabled = true;
          if (isNew) {
            const created = await StudioService.api('/api/settings/codex-accounts', { method: 'POST', body: { name } });
            await StudioService.reloadPreferences();
            await traverseHistory(() => topSheet() === layer ? 1 : 0);
            onDone?.();
            StudioService.connection(created.id);
          } else {
            await StudioService.api('/api/settings/codex-accounts/' + acc.id, { method: 'PATCH', body: { name } });
            await StudioService.reloadPreferences();
            await traverseHistory(() => topSheet() === layer ? 1 : 0);
            onDone?.();
            toast('订阅账号名称已保存');
          }
        }, {manageDisabled: false});
      } catch (error) {
        show(error.message, 'failed');
        submitBtn.disabled = false;
      }
    };
  }

  function manage(kind) {
    const layer = openSheet({ title: names[kind] + '管理', cls: 'provider-sheet', stack: true, html: '<div class="channel-manager"></div>' });
    const box = layer.querySelector('.channel-manager');
    const path = '/api/settings/providers/' + kind + '/';
    function render() {
      const profiles = catalog(kind);
      const isApiDefault = S.settings.imageBackend?.source === 'api';
      const selectedApiId = kind === 'image'
        ? (isApiDefault ? (S.settings.imageBackend.profile_id || profiles.find(p => p.active)?.id) : null)
        : profiles.find(p => p.active)?.id;
      const accounts = kind === 'image' ? subAccounts() : [];
      const activeSubId = kind === 'image' && !isApiDefault
        ? (S.settings.imageBackend?.subscription_id || accounts.find(a => a.active)?.id || 'default')
        : null;
      const subItems = accounts.map(acc => {
        const isDefault = activeSubId === acc.id;
        const desc = ['ChatGPT 订阅', acc.authenticated ? '已连接' : '未连接', acc.account_hint].filter(Boolean).join(' · ');
        return `<section class="channel-item"><div><b>${esc(acc.name)}</b><small>${esc(desc)}</small></div><div class="channel-actions"><button type="button" class="pill-btn${isDefault ? ' strong' : ''}" data-sub-pick="${esc(acc.id)}" ${isDefault ? 'disabled' : ''}>${isDefault ? '当前默认' : '设为默认'}</button><button type="button" class="pill-btn" data-sub-edit="${esc(acc.id)}">管理</button></div></section>`;
      }).join('');
      const apiItems = profiles.length ? profiles.map(p => {
        const mCount = modelsOf(p).length;
        const desc = [PROTOCOL_LABELS[p.protocol] || p.protocol, mCount > 1 ? `${p.model} 等 ${mCount} 个模型` : p.model].filter(Boolean).join(' · ');
        return `<section class="channel-item"><div><b>${esc(p.name)}</b><small>${esc(desc)}</small></div><div class="channel-actions"><button type="button" class="pill-btn${selectedApiId === p.id ? ' strong' : ''}" data-default="${esc(p.id)}" ${selectedApiId === p.id ? 'disabled' : ''}>${selectedApiId === p.id ? '当前默认' : '设为默认'}</button><button type="button" class="pill-btn" data-edit="${esc(p.id)}">编辑</button><button type="button" class="link-btn danger" data-remove="${esc(p.id)}">移除</button></div></section>`;
      }).join('') : (kind === 'text' ? '<p class="note channel-empty-note">尚未配置自定义语言模型，润色与验收将使用默认通道。</p>' : '');

      box.innerHTML = `<div class="g-card channel-list-card">${subItems + apiItems}</div>
        <div class="channel-add-grid">${kind === 'image'
          ? [['subscription', 'ChatGPT 订阅', '独立隔离多账号'], ['compatible', '中转 / Images', 'GPT Image 2 / 2.5 / 2.6'], ['chat_image', 'Chat 生图', 'NewAPI NanoBanana'], ['gemini_api', 'Gemini 官方', 'AI Studio 直连'], ['antigravity', '反重力网关', '自定义端点']].map(([k, t, d]) =>
            `<button type="button" class="opt tall" data-add="${k}">${t}<small>${d}</small></button>`).join('')
          : `<button type="button" class="primary" data-add="compatible">新增语言模型</button>`}</div>
        <p class="note" role="status"></p>`;
    }
    render();
    box.onclick = async event => {
      const btn = event.target.closest('button');
      if (!btn || btn.disabled) return;
      const { add, edit, remove, confirm, default: id, subPick, subEdit } = btn.dataset;
      if (add === 'subscription') { subscriptionSheet(null, render); return; }
      if (subEdit) {
        const acc = subAccounts().find(a => a.id === subEdit);
        if (acc) subscriptionSheet(acc, render);
        return;
      }
      const profile = catalog(kind).find(p => p.id === (edit || remove || confirm || id));
      if (add || edit) { form(kind, profile, add, render); return; }
      if (remove) {
        const status = box.querySelector('[role=status]');
        status.innerHTML = `移除后，该档位的待执行任务将需要重新配置。历史记录保留。 <button type="button" class="pill-btn danger" data-confirm="${esc(profile.id)}">确认移除 ${esc(profile.name)}</button>`;
        return;
      }
      try {
        await StudioFeedback.runButton(btn, async () => {
          btn.disabled = true;
          if (subPick) {
            await StudioService.api('/api/settings/codex-accounts/' + subPick + '/select', { method: 'POST' });
            S.composer.imageBackend = null;
            StudioService.saveDraft();
          } else if (confirm) {
            await StudioService.api(path + confirm, { method: 'DELETE' });
          } else if (id === 'subscription') {
            await StudioService.api('/api/settings', { method: 'PATCH', body: { image_backend: { source: 'subscription' } } });
            S.composer.imageBackend = null;
            StudioService.saveDraft();
          } else {
            await StudioService.api(path + id + '/select', { method: 'POST' });
            S.composer.imageBackend = null;
            StudioService.saveDraft();
          }
          await StudioService.reloadPreferences();
          reconcileOpenParams();
          render();
          refresh();
        }, {manageDisabled: false});
      } catch (error) {
        box.querySelector('[role=status]').textContent = error.message;
      } finally {
        btn.disabled = false;
      }
    };
  }

  function editCurrent(kind, onSaved) {
    const p = (kind === 'image' && selected()) || catalog(kind).find(item => item.active);
    form(kind, p, p?.preset || 'compatible', onSaved || refresh, true);
  }

  async function portable() {
    const layer = openSheet({
      title: '迁移偏好与提示词',
      cls: 'provider-sheet',
      stack: true,
      html: `<p class="note">导出创作、速改、超分、快捷设置、外观和提示词。渠道密钥、端点、账户、图片与任务保存在原工作台。</p>
      <button type="button" class="secondary" data-export>导出 JSON</button>
      <label class="field-label"><span>导入偏好文件</span><input class="input" type="file" accept=".json,application/json" data-import-file></label>
      <p class="note" role="status"></p><button type="button" class="primary" data-import disabled>应用文件中的偏好</button>`,
    });
    const status = layer.querySelector('[role=status]'), submit = layer.querySelector('[data-import]');
    let documentData = null;
    const exportButton = layer.querySelector('[data-export]');
    exportButton.onclick = async () => {
      try {
        const result = await StudioFeedback.runButton(exportButton, () => StudioService.api('/api/settings/preferences/export'));
        const objectURL = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = objectURL;
        a.download = 'image-studio-preferences.json';
        layer.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectURL), 30000);
        status.textContent = '偏好文件已生成';
      } catch (error) {
        status.textContent = error.message;
      }
    };
    layer.querySelector('[data-import-file]').onchange = async e => {
      submit.disabled = true;
      documentData = null;
      try {
        const file = e.target.files[0];
        if (!file) return;
        if (file.size > 512 * 1024) throw new Error('请选择小于 512 KiB 的偏好文件');
        const parsed = JSON.parse(await file.text());
        if (parsed.format !== 'image-studio/preferences' || parsed.version !== 1 || !parsed.preferences || typeof parsed.preferences !== 'object') {
          throw new Error('偏好文件格式或版本无效');
        }
        documentData = parsed;
        submit.disabled = false;
        status.textContent = `已检查文件，包含 ${Object.keys(parsed.preferences).length} 组偏好设置`;
      } catch (error) {
        status.textContent = error.message;
      }
    };
    submit.onclick = async () => {
      if (!documentData) return;
      try {
        await StudioFeedback.runButton(submit, async () => {
          submit.disabled = true;
          await StudioService.api('/api/settings/preferences/import', { method: 'POST', body: documentData });
          await StudioService.reloadPreferences();
          status.textContent = '偏好和提示词已保存';
          toast('偏好和提示词已保存');
        }, {manageDisabled: false});
      } catch (error) {
        status.textContent = error.message;
        submit.disabled = false;
      }
    };
  }

  function proxySummary() {
    const cfg = S.settings.outboundProxy || {};
    if (!cfg.enabled || !cfg.url) return '未启用（直连）';
    const scopes = [cfg.codex_cli && 'CLI', cfg.first_party && '一方', cfg.third_party && '三方'].filter(Boolean);
    const host = hostOf(cfg.url) || cfg.url;
    return scopes.length ? `${host} · ${scopes.join(' / ')}` : `${host} · 未勾选范围`;
  }

  function proxySheet() {
    const cfg = {
      enabled: false,
      url: '',
      codex_cli: true,
      first_party: true,
      third_party: true,
      bypass: [],
      ...(S.settings.outboundProxy || {}),
    };
    const toggleRow = (key, title, sub, checked) =>
      `<label class="channel-switch-row"><span class="rl">${title}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" name="${key}" ${checked ? 'checked' : ''}><span class="switch-track" aria-hidden="true"></span></label>`;
    const layer = openSheet({
      title: '出站代理',
      cls: 'provider-sheet',
      stack: true,
      html: `<form class="provider-form channel-form" autocomplete="off">
        <div class="channel-switches">
          ${toggleRow('enabled', '启用出站代理', '按下方分类和排除规则分流出站请求', !!cfg.enabled)}
        </div>
        <div class="provider-fields">
          <label class="field-label field-full"><span>代理地址（支持 http:// 与 socks5://）</span><input class="input mono" name="url" value="${esc(cfg.url || '')}" placeholder="http://127.0.0.1:7890" maxlength="512"></label>
        </div>
        <div class="channel-cap-section">
          <div class="field-label"><span>代理适用范围（可按需勾选）</span></div>
          <div class="channel-switches">
            ${toggleRow('codex_cli', 'Codex CLI 子进程', '注入 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 与 NO_PROXY', cfg.codex_cli !== false)}
            ${toggleRow('first_party', '第一方直连请求', 'ChatGPT 订阅的图片与文本直连 API 请求', cfg.first_party !== false)}
            ${toggleRow('third_party', '第三方渠道请求', '自定义图片与语言模型 API 的探测、生图和图片下载', cfg.third_party !== false)}
          </div>
          <label class="field-label"><span>直连排除列表（不走代理，逗号或换行分隔）</span><textarea class="input mono" name="bypass" rows="3" placeholder="例如：agy.example.com&#10;*.internal.local&#10;10.0.0.0/8">${esc((cfg.bypass || []).join('\n'))}</textarea></label>
          <p class="note">本机回环地址（localhost / 127.0.0.1 / ::1）始终直连。可在此排除 agy 桥接层域名，或在单个渠道的「高级设置」里单独强制直连。</p>
        </div>
        <p class="provider-status note" role="status" aria-live="polite"></p>
        <div class="channel-form-footer">
          <div class="provider-actions">
            <button type="button" class="secondary" data-proxy-test>测试代理</button>
            <button type="submit" class="primary">保存设置</button>
          </div>
        </div>
      </form>`,
    });
    const f = layer.querySelector('form'), get = n => f.elements.namedItem(n), status = f.querySelector('[role=status]');
    const show = (msg, tone = '') => { status.textContent = msg; status.dataset.tone = tone; };
    show(cfg.from_env ? '当前使用环境变量默认配置；保存后将写入工作台设置。' : '修改后会立即作用于后续请求与新启动的 Codex CLI 进程。');
    const draft = () => ({
      enabled: get('enabled').checked,
      url: get('url').value.trim(),
      codex_cli: get('codex_cli').checked,
      first_party: get('first_party').checked,
      third_party: get('third_party').checked,
      bypass: get('bypass').value.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean),
    });
    layer.querySelector('[data-proxy-test]').onclick = async e => {
      const btn = e.currentTarget;
      try {
        await StudioFeedback.runButton(btn, async () => {
          btn.disabled = true;
          show('正在经代理测试公网连通性…');
          const res = await StudioService.api('/api/settings/outbound-proxy/test', { method: 'POST', body: draft() });
          show(res.message || '代理测试完成', res.status === 'ok' ? 'ok' : 'failed');
        }, {manageDisabled: false, localStatus: true});
      } catch (error) {
        show(error.message, 'failed');
      } finally {
        btn.disabled = false;
      }
    };
    f.onsubmit = async e => {
      e.preventDefault();
      const submitBtn = f.querySelector('[type=submit]');
      try {
        await StudioFeedback.runButton(submitBtn, async () => {
          submitBtn.disabled = true;
          show('正在保存…');
          await StudioService.api('/api/settings', { method: 'PATCH', body: { outbound_proxy: draft() } });
          await StudioService.reloadPreferences();
          document.querySelectorAll('[data-proxy-summary]').forEach(el => { el.textContent = proxySummary(); });
          await traverseHistory(() => topSheet() === layer ? 1 : 0);
          toast('出站代理设置已保存');
        }, {manageDisabled: false, localStatus: true});
      } catch (error) {
        show(error.message, 'failed');
      } finally {
        submitBtn.disabled = false;
      }
    };
  }

  return {
    selected,
    selectedSubscription,
    selectedModel,
    modelsOf,
    allowedRatios,
    allowedQualities,
    maxReferences,
    picker,
    barHTML,
    paramsSectionHTML,
    settingsListHTML,
    proxySummary,
    proxySheet,
    choose,
    chooseModel,
    paint,
    manage,
    editCurrent,
    portable,
  };
})();
