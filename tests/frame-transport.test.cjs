const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function frames(fetch){
  const messages=[],revoked=[],urls=[];
  class ObjectURL extends URL {
    static createObjectURL(){const value='blob:'+urls.length;urls.push(value);return value;}
    static revokeObjectURL(url){revoked.push(url);}
  }
  const context=vm.createContext({URL:ObjectURL,Blob,AbortController,fetch,Date,Math,setTimeout,clearTimeout,
    location:{href:'https://studio.test/'},navigator:{serviceWorker:{controller:{postMessage:m=>messages.push(m)},addEventListener(){}}}});
  vm.runInContext(fs.readFileSync('static/image-cache.js','utf8'),context);
  return {images:context.StudioImages,messages,urls,revoked};
}

test('dropping a frame cancels its reader and its matching worker transfer before decode',async()=>{
  let signal,headers,received=0,failed=0,cancelled=false;
  const f=frames(async(url,options)=>{
    ({signal,headers}=options);
    const body=new ReadableStream({start(c){c.enqueue(new Uint8Array([1,2]));},cancel(){cancelled=true;}});
    return new Response(body,{headers:{'content-type':'image/png'}});
  });
  const release=f.images.frameSource('/media/abc',()=>received++,()=>failed++);
  await tick();release();release();await tick();
  assert.equal(signal.aborted,true);assert.equal(cancelled,true);
  assert.equal(f.messages.length,1);assert.equal(f.messages[0].token,headers['X-Studio-Frame']);
  assert.equal(received+failed,0);assert.deepEqual(f.urls,[]);
});

test('a decoded frame owns one URL which is released exactly once',async()=>{
  const f=frames(async()=>new Response(new Blob(['abc'],{type:'image/png'})));
  let release;const url=await new Promise((resolve,reject)=>{release=f.images.frameSource('/media/abc',resolve,reject);});
  assert.equal(url,'blob:0');assert.deepEqual(f.revoked,[]);
  release();release();assert.deepEqual(f.revoked,[url]);assert.deepEqual(f.messages,[]);
});

test('another tab cannot cancel a frame and cancelling its owner discards the partial cache entry',async()=>{
  const events={},writes=[],pending=[];
  let upstream;
  const self={location:{origin:'https://studio.test'},addEventListener:(name,fn)=>events[name]=fn};
  const cache={match:async()=>null,keys:async()=>[],put:async key=>writes.push(key)};
  const context=vm.createContext({self,caches:{open:async()=>cache},AbortController,ReadableStream,Response,Request,
    Headers,Blob,URL,Date,Promise,setTimeout,clearTimeout,fetch:async(request,options)=>{
      if(typeof request==='string')return Response.json({authenticated:true,cache_scope:'fixture'});
      upstream=options.signal;
      const body=new ReadableStream({start(c){c.enqueue(new Uint8Array([1,2]));}});
      return new Response(body,{headers:{'content-type':'image/png','content-length':'4'}});
    }});
  vm.runInContext(fs.readFileSync('static/sw.js','utf8'),context);
  const request=new Request('https://studio.test/media/'+'a'.repeat(32)+'?preview=1',{headers:{'X-Studio-Frame':'frame-1'}});
  let response;events.fetch({clientId:'first',request,respondWith:value=>response=value,waitUntil:value=>pending.push(value)});
  const reader=(await response).body.getReader();
  assert.equal((await reader.read()).value.length,2);
  const data={type:'IMAGE_FRAME_CANCEL',token:'frame-1'};
  events.message({source:{id:'another'},data});assert.equal(upstream.aborted,false);
  events.message({source:{id:'first'},data});assert.equal(upstream.aborted,true);
  await Promise.all(pending);assert.deepEqual(writes,[]);
});
