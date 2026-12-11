const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');

function fixture(html){
  const {document}=parseHTML(`<html><body><main id="page">${html}</main></body></html>`);
  const source=readFileSync(require.resolve('../static/studio-ui.js'),'utf8');
  const start=source.indexOf('function replaceAroundChoice('),end=source.indexOf('function renderPage(',start);
  assert.ok(start>=0&&end>start);
  const context={document,$:(s,parent)=>parent.querySelector(s),$$:(s,parent)=>Array.from(parent.querySelectorAll(s))};
  return {page:document.querySelector('#page'),replace:vm.runInNewContext(`${source.slice(start,end)}\nreplaceAroundChoice`,context)};
}
const group=(id,selected)=>`<nav id="${id}" data-glass-choice><span class="ind"></span>${['one','two'].map(key=>
  `<button data-v="${key}" class="${key===selected?'on':''}" aria-pressed="${key===selected}">${key}</button>`).join('')}</nav>`;

test('asset filtering retains the existing control and replaces the content around it',()=>{
  const {page,replace}=fixture(`<header>old heading</header>${group('works-seg','one')}<section>old pane</section>`);
  const control=page.querySelector('#works-seg'),target=control.querySelector('[data-v=two]');
  const layer=page.ownerDocument.createElement('canvas');control.append(layer);
  assert.equal(replace(page,`<header>new heading</header>${group('works-seg','two')}<section>new pane</section>`,'#works-seg'),true);
  assert.equal(page.children[1],control);
  assert.equal(control.querySelector('.on'),target);
  assert.equal(target.getAttribute('aria-pressed'),'true');
  assert.equal(control.querySelector('[data-v=one]').getAttribute('aria-pressed'),'false');
  assert.equal(control.querySelector('canvas'),layer);
  assert.deepEqual(Array.from(page.children).map(node=>node.localName),['header','nav','section']);
  assert.equal(page.lastElementChild.textContent,'new pane');
});

test('changing composer mode retains the header including its existing action',()=>{
  const header=key=>`<header class="top"><button data-act="send-to-pipeline">编排</button>${group('mode-seg',key)}</header>`;
  const {page,replace}=fixture(`${header('one')}<section id="old-work"></section><aside id="old-dock"></aside>`);
  const retained=page.firstElementChild,action=retained.querySelector('[data-act=send-to-pipeline]');
  assert.equal(replace(page,`${header('two')}<section id="new-work"></section><aside id="new-dock"></aside>`,'#mode-seg'),true);
  assert.equal(page.firstElementChild,retained);
  assert.equal(page.querySelector('[data-act=send-to-pipeline]'),action);
  assert.equal(page.querySelector('#mode-seg .on').dataset.v,'two');
  assert.equal(page.querySelector('#old-dock'),null);
  assert.ok(page.querySelector('#new-work'));
});

test('retention refuses a different set of options or a missing anchor',()=>{
  const {page,replace}=fixture(group('works-seg','one'));
  const saved=page.firstElementChild;
  assert.equal(replace(page,group('works-seg','two').replace('data-v="one"','data-v="other"'),'#works-seg'),false);
  assert.equal(page.firstElementChild,saved);
  assert.equal(page.querySelector('.on').dataset.v,'one');
  assert.equal(replace(page,'<section></section>','#works-seg'),false);
});

test('no material flag does not mount optical event or drawing machinery',()=>{
  const document={documentElement:{hasAttribute:()=>false},querySelector(){throw Error('unflagged surface must not mount');}};
  const source=readFileSync(require.resolve('../static/studio-glass-selection.js'),'utf8');
  assert.equal(vm.runInNewContext(source+';StudioGlassChoice', {document}),null);
});

test('optical foundation and selected lens read the rendered curves, with a bounded fallback',()=>{
  const source=readFileSync(require.resolve('../static/studio-glass-selection.js'),'utf8');
  const start=source.indexOf('  function curve('),end=source.indexOf('  function opticalSurface(',start);
  assert.ok(start>=0&&end>start);
  const measure=vm.runInNewContext(source.slice(start,end)+';geometry',{clamp:(x,l,h)=>Math.min(Math.max(l,x),h),
    getComputedStyle:x=>x.style,relative:(rect,bounds)=>({x:rect.left-bounds.left,y:rect.top-bounds.top,w:rect.width,h:rect.height})});
  const box=(w,h,r,x=0,y=0)=>({getBoundingClientRect:()=>({left:x,top:y,width:w,height:h}),
    style:{width:w+'px',height:h+'px',paddingTop:'3px',borderTopLeftRadius:r}});
  const group=box(153,50,'18px'),button=box(48,44,'15px',3,3);
  assert.equal(measure(group,[button]).baseRadius,18);
  assert.equal(measure(group,[button]).lensRadius,15);
  group.style.borderTopLeftRadius='55px';
  button.style.borderTopLeftRadius='';
  assert.equal(measure(group,[button]).baseRadius,25);
  assert.equal(measure(group,[button]).lensRadius,22);
});
