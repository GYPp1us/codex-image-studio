'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{parseHTML}=require('linkedom');
const code=fs.readFileSync(path.join(__dirname,'../static/studio-selection.js'),'utf8');
// Unit-level action/selection contract. Native browser tests verify the actual
// surface, Esc focus return and hardware keyboard event sequence separately.
function album(){
 const {document,window}=parseHTML('<main id="app"><section id="page"><div id="works-grid"><button class="tile" data-id="a"></button><button class="tile" data-id="b"></button></div><input name="name"></section></main>');
 const app=document.querySelector('#app'),a=document.querySelector('[data-id=a]'),b=document.querySelector('[data-id=b]'),sheets=[],history=[],S={tab:'works',worksTab:'references'};
 let focus=a;Object.defineProperty(document,'activeElement',{get:()=>focus});
 const env={document,app,S,$:(s,x=document)=>x.querySelector(s),$$:(s,x=document)=>[...x.querySelectorAll(s)],img:id=>({id,fav:false}),icon:()=>'',pushLayer:(type,fn)=>history.push({type,fn}),openSheet:o=>sheets.push(o)};
 const selected=vm.runInNewContext(code+'; StudioSelection',env);
 function key(target,key,mods={}){const e=new window.Event('keydown',{bubbles:true,cancelable:true});Object.assign(e,{key,...mods});target.dispatchEvent(e);return e}
 return {app,a,b,S,sheets,history,selected,key,focus:x=>{focus=x}};
}
test('standard context shortcut selects the focused gallery photo and opens its actual actions once',()=>{
 const r=album(),ev=r.key(r.a,'F10',{shiftKey:true});assert(ev.defaultPrevented);assert.deepEqual([...r.selected.chosen()],['a']);assert.equal(r.sheets.length,1);assert.match(r.sheets[0].html,/data-selection="reference"/);assert.equal(r.history.length,1);
});
test('dedicated Menu key includes focused photo without resetting other selected images',()=>{
 const r=album();r.selected.begin('a');r.focus(r.b);r.key(r.b,'ContextMenu');assert.deepEqual([...r.selected.chosen()],['a','b']);assert.equal(r.sheets[0].title,'已选 2 张');assert.equal(r.history.length,1);
});
test('plain F10, modified shortcuts, IME and repeat leave global gestures intact',()=>{
 const r=album();for(const [key,other]of [['F10',{}],['F10',{shiftKey:true,altKey:true}],['F10',{shiftKey:true,ctrlKey:true}],['F10',{shiftKey:true,metaKey:true}],['ContextMenu',{isComposing:true}],['ContextMenu',{repeat:true}]])assert.equal(r.key(r.a,key,other).defaultPrevented,false);
 assert.equal(r.sheets.length,0);assert.equal(r.selected.active(),false);
});
test('a stale target or a different app route never opens gallery actions',()=>{
 const r=album();r.focus(r.b);assert.equal(r.key(r.a,'ContextMenu').defaultPrevented,false);r.S.tab='create';assert.equal(r.key(r.b,'F10',{shiftKey:true}).defaultPrevented,false);assert.equal(r.sheets.length,0);
});
