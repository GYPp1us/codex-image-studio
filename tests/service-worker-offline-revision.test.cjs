'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const dir=path.resolve(__dirname,'../static'),file=fs.readFileSync(path.join(dir,'sw.js'),'utf8');
const names=['offline.html','offline.css','icons/icon-192.png'];
const hash=createHash('sha256');for(const n of names)hash.update(n+'\0').update(fs.readFileSync(path.join(dir,n)));
const expected='studio-offline-v2-'+hash.digest('hex').slice(0,12);
test('offline cache name changes with the actual HTML, CSS and icon bytes',()=>assert.ok(file.includes("const CACHE='"+expected+"';")));
function fixture({bad=false,previouslyComplete=false}={}){
 const events=new Map(),deleted=[],seen=[],scope={location:{origin:'https://studio.invalid'},addEventListener:(n,f)=>events.set(n,f),skipWaiting:async()=>{scope.skipped=true}};
 const stored=new Map(names.map(n=>['/static/'+n,previouslyComplete]));
 const cache={async addAll(reqs){seen.push(...reqs);if(bad)throw new Error('partial deployment');for(const r of reqs)stored.set(new URL(r.url).pathname,true)},async match(p){return stored.get(p)}};
 const caches={async open(key){assert.equal(key,expected);return cache},async delete(k){deleted.push(k);return true}};
 vm.runInNewContext(file,{self:scope,caches,URL,Request,console});
 return {seen,deleted,scope,install(){let task;events.get('install')({waitUntil:p=>task=p});return task}};
}
test('updating bypasses HTTP cache for just the pinned same-origin offline assets',async()=>{const f=fixture();await f.install();assert.deepEqual(f.seen.map(r=>new URL(r.url).pathname),names.map(n=>'/static/'+n));assert.ok(f.seen.every(r=>r.cache==='reload'&&r.credentials==='same-origin'));assert.equal(f.scope.skipped,true)});
test('failed new revision discards only its incomplete pack and does not activate',async()=>{const f=fixture({bad:true});await assert.rejects(f.install(),/partial/);assert.deepEqual(f.deleted,[expected]);assert.ok(!f.scope.skipped)});
test('failure on an unchanged asset revision preserves its previous coherent pack',async()=>{const f=fixture({bad:true,previouslyComplete:true});await assert.rejects(f.install());assert.deepEqual(f.deleted,[]);assert.ok(!f.scope.skipped)});
