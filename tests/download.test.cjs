const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {parseHTML}=require('linkedom');const {File}=require('node:buffer');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function originalFixture(fetch){const events={};const context=vm.createContext({console,document:{querySelectorAll:()=>[]},navigator:{serviceWorker:{addEventListener:(type,fn)=>events[type]=fn}},location:{href:'https://image.test/'},URL,Date,Blob,DOMException,AbortController,fetch,setTimeout,clearTimeout,MessageChannel});vm.runInContext(fs.readFileSync('static/image-cache.js','utf8'),context);return {images:context.StudioImages,progress:data=>events.message({data:{type:'IMAGE_PROGRESS',url:'https://image.test/media/original',...data}})};}
test('saving reads the canonical original used by viewing and reports real streamed bytes',async()=>{
 const calls=[],states=[];let second;const gate=new Promise(resolve=>second=resolve);const body=new ReadableStream({start(controller){controller.enqueue(new Uint8Array([1,2,3]));gate.then(()=>{controller.enqueue(new Uint8Array([4,5,6]));controller.close();});}});
 const f=originalFixture(async(url,options)=>{calls.push({url,options});return new Response(body,{headers:{'content-type':'image/png','content-length':'6'}});});const pending=f.images.original('/media/original',{onProgress:s=>states.push(s)});await tick();assert.equal(calls[0].url,'https://image.test/media/original');assert.equal(calls[0].options.credentials,'same-origin');assert.ok(states.some(s=>s.loaded===3&&!s.done));second();const blob=await pending;assert.equal(blob.size,6);assert.equal(blob.type,'image/png');assert.equal(states.at(-1).done,true);assert.equal(states.at(-1).total,6);
});
test('worker byte events reach the download UI while the cache write is still pending',async()=>{
 let resolve;const states=[],f=originalFixture(()=>new Promise(done=>resolve=done));const pending=f.images.original('/media/original',{onProgress:s=>states.push(s)});f.progress({loaded:4,total:8,done:false});assert.equal(states.at(-1).loaded,4);resolve(new Response('12345678',{headers:{'content-type':'image/png','content-length':'8'}}));await pending;const count=states.length;f.progress({loaded:8,total:8,done:true});assert.equal(states.length,count,'Completed readers unsubscribe');
});
test('missing content length, invalid responses and interrupted downloads have accurate outcomes',async()=>{
 const states=[],unknown=originalFixture(async()=>new Response('png',{headers:{'content-type':'image/png'}}));assert.equal((await unknown.images.original('/media/original',{onProgress:s=>states.push(s)})).size,3);assert.equal(states[0].total,0);assert.equal(states.at(-1).total,3);
 const revoked=originalFixture(async()=>new Response('',{status:401}));await assert.rejects(revoked.images.original('/media/original'),/登录已失效/);
 const invalid=originalFixture(async()=>new Response('<html>error</html>',{headers:{'content-type':'text/html'}}));await assert.rejects(invalid.images.original('/media/original'),/有效图片/);
 const controller=new AbortController();controller.abort();await assert.rejects(unknown.images.original('/media/original',{signal:controller.signal}),e=>e.name==='AbortError');
});
function uiFixture({share=false}={}){
 const {document}=parseHTML('<html><body></body></html>');let resolve,reject,options,requests=0,shares=0,clicks=0;const revoked=[];const pending=new Promise((yes,no)=>{resolve=yes;reject=no;});
 const context=vm.createContext({document,console,AbortController,Blob,File,URL:{createObjectURL:()=> 'blob:fixture-original',revokeObjectURL:url=>revoked.push(url)},StudioNativeDownloads:{isApp:()=>false},navigator:{userAgent:'Mobile test',canShare:()=>share,share:()=>{shares++;return Promise.reject(Object.assign(new Error('Cancelled'),{name:'AbortError'}));}},StudioImages:{original:(url,opt)=>{requests++;options=opt;return pending;}},$: (s,r=document)=>r.querySelector(s),toast(){},setTimeout:()=>{},openSheet:({title,html})=>{const previous=document.querySelector('.sheet-layer');previous?.cleanup?.();previous?.remove();const layer=document.createElement('div');layer.className='sheet-layer';layer.dataset.revision='1';layer.innerHTML=html;document.body.append(layer);for(const a of layer.querySelectorAll('a'))a.click=()=>clicks++;return layer;}});
 const create=document.createElement.bind(document);document.createElement=(tag)=>{const el=create(tag);if(tag==='a')el.click=()=>{clicks++;el.onclick?.();};return el;};
 vm.runInContext(fs.readFileSync('static/studio-download.js','utf8'),context);const downloads=vm.runInContext('StudioDownloads',context);return {document,downloads,resolve,reject,revoked,get options(){return options;},get requests(){return requests;},get shares(){return shares;},get clicks(){return clicks;}};
}
const asset={id:'original',url:'/media/original',name:'山色.png',width:1200,height:1600};
test('the progress sheet shows byte counts, supports direct share activation and permits cancellation',async()=>{
 const f=uiFixture({share:true});f.downloads.open(asset);f.downloads.open(asset);assert.equal(f.requests,1);f.options.onProgress({loaded:1048576,total:4194304});assert.match(f.document.body.textContent,/25%/);assert.match(f.document.body.textContent,/1.0 MB \/ 4.0 MB/);
 f.resolve(new Blob([new Uint8Array([137,80,78,71,13,10,26,10])],{type:'image/png'}));await tick();const button=f.document.querySelector('.download-actions button');assert.match(button.textContent,/保存到相册/);button.onclick();assert.equal(f.shares,1,'Share is invoked synchronously in the second user gesture');await tick();assert.equal(button.disabled,false);assert.equal(f.document.querySelector('.download-error').hidden,true);assert.match(f.document.querySelector('.download-actions a').href,/blob:/);f.document.querySelector('.sheet-layer').cleanup();assert.equal(f.options.signal.aborted,true);
});
test('closing the sheet aborts pending downloads and a late result cannot create an object URL',async()=>{const f=uiFixture();const layer=f.downloads.open(asset);layer.cleanup();f.resolve(new Blob([new Uint8Array([137,80,78,71,13,10,26,10])],{type:'image/png'}));await tick();assert.equal(f.options.signal.aborted,true);assert.equal(f.document.querySelector('.download-actions a'),null);assert.equal(f.clicks,0);});
test('browsers without file sharing save the prepared blob instead of downloading a second URL',async()=>{const f=uiFixture();f.downloads.open(asset);f.resolve(new Blob([new Uint8Array([137,80,78,71,13,10,26,10])],{type:'image/png'}));await tick();assert.equal(f.clicks,1);assert.equal(f.document.querySelector('.download-actions a').getAttribute('download'),'山色.png');assert.match(f.document.body.textContent,/已交给浏览器保存/);});

test('download reuses L1 memory cache and coalesces in-flight viewer loads without a second network request',async()=>{
  let calls=0,release;
  const gate=new Promise(resolve=>release=resolve);
  const png=new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0]);
  const f=originalFixture(async(url)=>{
    calls++;
    const body=new ReadableStream({start(c){c.enqueue(png.subarray(0,6));gate.then(()=>{c.enqueue(png.subarray(6));c.close();});}});
    return new Response(body,{headers:{'content-type':'image/png','content-length':String(png.length)}});
  });
  const p1=f.images.original('/media/shared',{trackShared:true});
  await tick();
  const states=[];
  const p2=f.images.original('/media/shared',{preferCache:true,onProgress:s=>states.push(s)});
  release();
  const [b1,b2]=await Promise.all([p1,p2]);
  assert.equal(calls,1,'in-flight viewer and download must share one request');
  assert.equal(b1.size,png.length);assert.equal(b2.size,png.length);
  const cachedStates=[];
  const b3=await f.images.original('/media/shared',{preferCache:true,onProgress:s=>cachedStates.push(s)});
  assert.equal(calls,1,'subsequent download must hit L1 memory cache with zero fetch');
  assert.equal(b3.size,png.length);
  assert.equal(cachedStates.at(-1).cached,true);
  await f.images.clear();
  assert.equal(f.images.hasCached('/media/shared'),false);
});

test('StudioLinkTest runs ping, thumbnail, and original data-plane probes with no-store image-spec fetch',async()=>{
  const seen=[];
  let nowMs=100;
  const ctx=vm.createContext({
    console,URL,Date,Math,DOMException,AbortController,Promise,setTimeout,clearTimeout,
    performance:{now:()=>{nowMs+=25;return nowMs;}},
    fetch:async(url,opts)=>{
      seen.push({url,opts});
      if(url.startsWith('/api/network/ping'))return new Response(JSON.stringify({ok:true,accel:true}),{headers:{'content-type':'application/json'}});
      const size=url.includes('profile=thumbnail')?131072:2097152;
      const half=new Uint8Array(size/2);
      const body=new ReadableStream({start(c){c.enqueue(half);c.enqueue(half);c.close();}});
      return new Response(body,{headers:{'content-type':'application/octet-stream','content-length':String(size),'x-studio-data-plane':'x-accel'}});
    },
  });
  vm.runInContext(fs.readFileSync('static/studio-network.js','utf8'),ctx);
  const linkTest=vm.runInContext('StudioLinkTest',ctx);
  const report=await linkTest.run();
  assert.equal(seen.length,5);
  assert.ok(seen.slice(0,3).every(s=>s.url.startsWith('/api/network/ping')&&s.opts.cache==='no-store'&&s.opts.credentials==='same-origin'));
  assert.ok(seen[3].url.startsWith('/media/link-probe?profile=thumbnail')&&seen[3].opts.priority==='low'&&seen[3].opts.cache==='no-store');
  assert.ok(seen[4].url.startsWith('/media/link-probe?profile=original')&&seen[4].opts.priority==='low'&&seen[4].opts.cache==='no-store');
  assert.equal(report.orig.bytes,2097152);
  assert.equal(report.orig.dataPlane,'x-accel');
  assert.ok(report.verdict.grade);
});
