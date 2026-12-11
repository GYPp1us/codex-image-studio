"use strict";
/* Feedback describes the initiating action, not the lifetime of a queued job. */
const StudioFeedback = (() => {
  const HOLD = 180, CAPTION = 1100;
  const selector = '[data-act],[data-pending-key]';
  const operations = new Map(), bindings = new WeakMap();
  const keyFor = el => el.dataset.pendingKey || `action:${el.dataset.act}:${el.dataset.id || el.dataset.t || el.dataset.b || ''}`;
  const after = (ms, fn) => typeof setTimeout === 'function' ? setTimeout(fn, ms) : null;
  const clear = timer => { if (timer != null) clearTimeout(timer); };
  let focusEpoch = 0, sequence = 0, notice = null;

  // Pre-mounted, outside any aria-busy subtree. Only sustained waits and actual outcomes are spoken.
  const status = document.createElement('div');
  status.className = 'action-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  const prefix = document.createElement('span'), message = document.createElement('span');
  prefix.className = 'action-sr';
  status.append(prefix, message);
  document.body.append(status);

  function nameOf(el) {
    if (!el) return '';
    const explicit = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
      .filter(Boolean).map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
    if (explicit || el.getAttribute('aria-label')) return explicit || el.getAttribute('aria-label');
    const parts = [];
    function visit(n) {
      if (n.nodeType === 3) { parts.push(n.textContent); return; }
      if (n.nodeType !== 1 || n.hidden || n.getAttribute('aria-hidden') === 'true') return;
      if (typeof getComputedStyle === 'function') {
        const s = getComputedStyle(n);
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return;
      }
      for (const child of n.childNodes) visit(child);
    }
    for (const child of el.childNodes) visit(child);
    return parts.join(' ').replace(/\s+/g, ' ').trim() || el.title || '操作';
  }

  function anchor(op) {
    if (op.trigger?.isConnected && keyFor(op.trigger) === op.key) return op.trigger;
    for (const el of op.elements) if (el.isConnected && keyFor(el) === op.key) return el;
    return null;
  }
  function placeCaption() {
    status.removeAttribute('data-caption');
    if (!notice || !notice.open || document.hidden) return;
    const el = anchor(notice.op);
    if (!el) return;
    const box = el.getBoundingClientRect();
    const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
    if (!box.width || !box.height || !width || !height || box.right <= 0 || box.left >= width || box.bottom <= 0 || box.top >= height) return;
    const cx = Math.max(1, Math.min(width - 1, box.left + box.width / 2));
    const cy = Math.max(1, Math.min(height - 1, box.top + box.height / 2));
    const hit = document.elementFromPoint?.(cx, cy);
    if (hit && !el.contains(hit)) return; // Never leak a covered control's caption through a sheet.
    status.dataset.caption = '1';
    const size = status.getBoundingClientRect();
    status.style.left = Math.max(6, Math.min(width - size.width - 6, cx - size.width / 2)) + 'px';
    const y = box.top >= size.height + 10 ? box.top - size.height - 5 : box.bottom + 5;
    status.style.top = Math.max(3, Math.min(height - size.height - 3, y)) + 'px';
  }
  function speak(op, text, open) {
    notice = {op, open};
    prefix.textContent = text === op.pendingText && op.customCopy ? '' : `${op.label || '操作'}：`;
    message.textContent = text;
    placeCaption();
  }
  function hideCaption(op) {
    if (notice?.op !== op) return;
    notice = null;
    status.removeAttribute('data-caption');
    prefix.textContent = '';
    message.textContent = '';
  }
  document.addEventListener('scroll', () => { if (notice?.open) placeCaption(); }, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      const live = [...operations.values()].reverse().find(op => op.captionDue && anchor(op));
      if (live && notice?.op !== live) speak(live, live.pendingText, !live.localStatus);
    }
    placeCaption();
  });
  if (typeof window !== 'undefined') window.addEventListener('resize', placeCaption);
  document.addEventListener('focusin', () => { focusEpoch++; }, true);
  document.addEventListener('pointerdown', () => { focusEpoch++; }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Tab') focusEpoch++; }, true);

  function paint(el, op) {
    el.dataset.actionPhase = op.held ? 'hold' : 'press';
    const copy = el.dataset.waitCopy;
    if (!copy || !op.held || el.querySelector(':scope > .action-signal')) return;
    const caption = document.createElement('span');
    caption.className = 'action-signal';
    caption.setAttribute('aria-hidden', 'true');
    caption.textContent = copy;
    el.append(caption);
  }
  function unbind(el, op) {
    const saved = bindings.get(el);
    if (saved?.op !== op) return;
    op.elements.delete(el);
    bindings.delete(el);
    delete el.dataset.pending;
    if (saved.busy === null) el.removeAttribute('aria-busy');
    else el.setAttribute('aria-busy', saved.busy);
    if (op.manageDisabled && 'disabled' in el) el.disabled = saved.disabled;
    delete el.dataset.actionPhase;
    el.querySelector(':scope > .action-signal')?.remove();
  }
  function bind(el, op) {
    const saved = bindings.get(el);
    if (saved && saved.op !== op) {
      unbind(el, saved.op);
      if (notice?.op === saved.op && !anchor(saved.op)) hideCaption(saved.op);
    }
    if (!op) return;
    if (saved?.op !== op) {
      bindings.set(el, {op, disabled: el.disabled, busy: el.getAttribute('aria-busy')});
      op.elements.add(el);
      el.dataset.pending = '1';
      el.setAttribute('aria-busy', 'true');
      if (op.manageDisabled && 'disabled' in el) el.disabled = true;
    }
    paint(el, op);
  }
  function hydrate(root = document) {
    if (root.matches?.(selector)) bind(root, operations.get(keyFor(root)));
    for (const el of root.querySelectorAll?.(selector) || []) bind(el, operations.get(keyFor(el)));
  }
  function finish(op, value, error, failed) {
    clear(op.holdTimer); clear(op.captionTimer);
    const current = anchor(op);
    const canceled = error?.name === 'AbortError' || value === false;
    let receipt = '';
    if (!failed && !canceled && value != null && op.receipt) {
      // An optional display formatter must never keep a settled business operation locked.
      try { receipt = op.receipt(value); } catch { /* no verifiable receipt */ }
    }
    operations.delete(op.key);
    for (const el of op.elements) unbind(el, op);
    if (current && op.focusEpoch === focusEpoch && !document.hidden && !current.disabled &&
        (document.activeElement === document.body || !document.activeElement)) {
      current.focus?.({preventScroll: true});
    }
    const wasSpeaking = notice?.op === op;
    hideCaption(op);
    if (document.hidden || !current || op.localStatus) return;
    // Don't overwrite a more recent action still waiting for its own result.
    if (notice?.open) return;
    if (failed && !canceled) speak(op, '未能完成', false);
    else if (receipt) speak(op, receipt, false);
    else if (wasSpeaking) speak(op, canceled && failed ? '已取消' : '等待结束', false);
    // Do not keep a detached trigger or its former ancestors alive in the global announcer.
    if (notice?.op === op && !notice.open) notice = null;
  }
  function run(key, el, work, {immediate = false, receipt, pendingText, manageDisabled = true, localStatus = false} = {}) {
    const existing = operations.get(key);
    if (existing) return existing.task;
    const op = {key, trigger: el, receipt, manageDisabled, localStatus, elements: new Set(), label: nameOf(el),
      pendingText: pendingText || el?.dataset.waitCopy || '正在处理…', customCopy: !!pendingText,
      focusEpoch: el && document.activeElement === el ? focusEpoch : -1};
    let start;
    const action = new Promise((resolve, reject) => {
      start = () => { try { resolve(work()); } catch (error) { reject(error); } };
    });
    op.task = action.then(value => { finish(op, value, null, false); return value; },
      error => { finish(op, undefined, error, true); throw error; });
    operations.set(key, op);
    if (el && !localStatus && !notice?.open) { prefix.textContent = ''; message.textContent = ''; }
    if (el) {
      if (keyFor(el) !== key) el.dataset.pendingKey = key;
      bind(el, op);
    }
    hydrate();
    op.holdTimer = after(HOLD, () => {
      if (operations.get(key) !== op) return;
      op.held = true;
      for (const node of op.elements) if (keyFor(node) === key) bind(node, op);
    });
    op.captionTimer = after(CAPTION, () => {
      if (operations.get(key) !== op) return;
      if (op.localStatus && !el?.dataset.waitCopy) return;
      op.captionDue = true;
      const origin = anchor(op);
      if (origin && !document.hidden) {
        if (!op.label) op.label = nameOf(origin);
        speak(op, op.pendingText, !op.localStatus);
      }
    });
    if (immediate) start(); else Promise.resolve().then(start);
    return op.task;
  }

  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') { bind(record.target, operations.get(keyFor(record.target))); continue; }
      // Content renderers may replace all children, including our purely decorative layer.
      const owner = bindings.get(record.target);
      if (owner?.op.held && record.target.dataset.waitCopy && !record.target.querySelector(':scope > .action-signal'))
        bind(record.target, operations.get(keyFor(record.target)));
      if (!operations.size) continue;
      for (const node of record.addedNodes) if (node.nodeType === 1 && !node.classList.contains('action-signal')) hydrate(node);
    }
  }).observe(document.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['data-pending-key', 'data-act', 'data-id', 'data-t', 'data-b']});
  function runButton(el, work, options) {
    // Sheet-local controls without a render key must not accidentally share 'action:undefined:'.
    const key = el.dataset.pendingKey || (el.dataset.act ? keyFor(el) : 'control:' + ++sequence);
    return run(key, el, work, {immediate: true, ...options});
  }
  return {run, runButton, keyFor, busy: key => operations.has(key), hydrate};
})();
