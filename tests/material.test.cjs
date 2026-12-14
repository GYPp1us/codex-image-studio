'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {createHash} = require('node:crypto');
const {parseHTML} = require('linkedom');
const {setImmediate: settle} = require('node:timers/promises');
const host = new vm.Script(fs.readFileSync('static/studio-material.js', 'utf8'));

function studio({saved='glass', blocked=false} = {}) {
  const {window} = parseHTML(`<!doctype html><html><head></head><body><div id="app" data-mode="gen">
    <div id="page"><div id="scroll"><section class="card" id="prompt-card"></section></div></div>
    <nav id="tabbar" hidden><button class="active">创作</button><button>任务</button></nav>
    <div id="screens"></div><div id="layers"></div><div id="viewer"></div>
  </div></body></html>`);
  const {document, MutationObserver} = window;
  const get = selector => document.querySelector(selector);
  const display = {matches:false, addEventListener(_, fn) { this.change = fn; }};
  const events = [];
  // Exercise the host contract, not a reimplementation of the renderer.
  const OpticalGlass = {
    mount(root, options) {
      events.push('mount');
      const setMaterial = v => { root.dataset.material = v; events.push(v); };
      setMaterial(options.material);
      return {setMaterial, destroy(){events.push('destroy');}, refresh(){events.push('refresh');}};
    }
  };
  const stored = {value:saved};
  const localStorage = {
    getItem() { if (blocked) throw Error('blocked'); return stored.value; },
    setItem(_, v) { if (blocked) throw Error('blocked'); stored.value = v; }
  };
  host.runInNewContext({document, MutationObserver, localStorage, OpticalGlass, matchMedia:() => display});
  async function signIn() {
    get('#tabbar').hidden = false;
    await settle();
  }
  return {get, stored, events, display, signIn};
}

test('the editable runtime pair and GPL text match Optical Glass v1.0.1 exactly', () => {
  const pins = {
    'static/optical-glass.css':'bab27f7bbb20fed7990ef60796db066a8e878768f23740dac3cb1b775f82a74c',
    'static/optical-glass.js':'78dc0c83e910f360a294b718cbe445e9c1aeb7968a81d41e8f95852b998e7257',
    LICENSE:'edaef632cbb643e4e7a221717a6c441a4c1a7c918e6e4d56debc3d8739b233f6'
  };
  for (const [file, sha] of Object.entries(pins)) {
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sha, file);
  }
  assert.ok(fs.readFileSync('static/NOTICE.txt','utf8').endsWith(fs.readFileSync('LICENSE','utf8')));
});

test('mount only after sign-in; decorate dynamic rows without changing generation state', async () => {
  const {get, events, display, signIn} = studio();
  assert.deepEqual(events, []);
  await signIn();
  assert.equal(events[0], 'mount');
  assert.equal(get('#app').dataset.mode, 'gen');
  assert.equal(get('#prompt-card').dataset.surface, 'glass-card');
  assert.equal(get('[aria-current="page"]').textContent, '创作');
  get('#page').innerHTML = '<div id="qseg"><button class="on">进行中</button><button>已完成</button></div>';
  await settle();
  assert.equal(get('#qseg [aria-pressed=true]').textContent, '进行中');
  get('#qseg button').classList.remove('on');
  get('#qseg button:last-child').classList.add('on');
  await settle();
  assert.equal(get('#qseg [aria-pressed=true]').textContent, '已完成');
  display.matches = true;
  display.change();
  assert.equal(get('#tabbar').dataset.glassGroup, 'vertical');
  get('#tabbar').hidden = true;
  await settle();
  assert.equal(events.at(-1), 'destroy');
});

test('the selected value survives temporary rendering fallbacks and blocked storage', async () => {
  const {get, stored, signIn} = studio({blocked:true});
  await signIn();
  get('#screens').innerHTML = `<section class="screen settings">
    <section id="set-appearance"><div class="g-card"></div></section></section>`;
  await settle();
  get('#material-choice [data-choice=solid]').click();
  assert.equal(get('#app').dataset.material, 'solid');
  assert.match(get('#material-choice small').textContent, /仅本次/);
  get('html').classList.add('rm');
  get('#material-choice [data-choice=glass]').click();
  await settle();
  assert.equal(get('#app').dataset.material, 'solid');
  assert.equal(get('#material-choice [aria-pressed=true]').dataset.choice, 'glass');
  get('html').classList.remove('rm');
  await settle();
  assert.equal(get('#app').dataset.material, 'glass');
  assert.equal(stored.value, 'glass');
  get('#layers').innerHTML = '<div class="sheet-layer"><section class="sheet"></section></div>';
  await settle();
  assert.equal(get('.sheet').dataset.surface, 'glass-sheet');
  get('.sheet-layer').setAttribute('inert','');
  await settle();
  assert.equal(get('.sheet').hasAttribute('data-surface'), false);
});
