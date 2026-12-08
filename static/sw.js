"use strict";
const CACHE='studio-offline-v1';
const SHELL='studio-shell-v1';
const SHELL_VERSION=/^[a-f0-9]{24}$/;
const SHELL_ASSET=/^\/studio-shell\/([a-f0-9]{24})\.(css|js)$/;
const IMAGE_PREFIX='studio-images-v1-';
const OFFLINE=['/static/offline.html','/static/offline.css','/static/icons/icon-192.png'];
const MAX_BYTES=192*1024*1024,MAX_FULL_ITEMS=300,MAX_THUMB_ITEMS=1200,MAX_IMAGE=MAX_BYTES,AUTH_TTL=5*60*1000;
let identity=null,checkedAt=0,authPending=null,epoch=0,revocation=0,maintenance=Promise.resolve();
const inflight=new Map();
const liveTransfers=new Set();
const cacheIndexes=new Map();
const isThumbUrl=url=>{try{return new URL(url,self.location.origin).searchParams.has('thumbnail');}catch{return false;}};
const controller=()=>typeof AbortController==='function'?new AbortController():null;
function deadline(work,ms,abort=()=>{}){
  if(typeof setTimeout!=='function')return Promise.resolve().then(work);
  let timer;return Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>{timer=setTimeout(()=>{abort();reject(new Error('网络长时间无响应'));},ms);})]).finally(()=>clearTimeout(timer));
}

async function clearImages(revoke=true){
  if(revoke)revocation++;
  epoch++;identity=null;checkedAt=0;authPending=null;
  inflight.clear();
  cacheIndexes.clear();
  for(const transfer of liveTransfers)transfer.abort();
  await maintenance.catch(()=>{});
  try{await Promise.all((await caches.keys()).filter(k=>k.startsWith('studio-images-')).map(k=>caches.delete(k)));}catch{/* Storage may be disabled; the authorization gate still resets. */}
}
async function authorize(){
  if(identity&&Date.now()-checkedAt<AUTH_TTL)return identity;
  if(authPending)return authPending;
  const version=epoch,previous=identity;
  const promise=(async()=>{
    const request=controller();
    let response,state;
    try{
      ({response,state}=await deadline(async()=>{const response=await fetch('/api/auth/state',{credentials:'same-origin',cache:'no-store',...(request?{signal:request.signal}:{})});return {response,state:await response.json()};},8000,()=>request?.abort()));
    }catch(error){
      // Transient network hiccup after an already-verified session: keep serving local private cache
      // instead of bypassing cache to re-download images over a shaky link.
      if(previous&&version===epoch&&identity===previous){checkedAt=Date.now()-AUTH_TTL+30000;return previous;}
      throw error;
    }
    if(version!==epoch)return null;
    if(!response.ok||!state.authenticated||!state.cache_scope){await clearImages();return null;}
    const next=IMAGE_PREFIX+state.cache_scope;
    if(identity&&identity!==next){const clearing=clearImages(false),clearedVersion=epoch;await clearing;if(clearedVersion!==epoch)return null;}
    identity=next;checkedAt=Date.now();return identity;
  })();
  authPending=promise;
  try{return await promise;}finally{if(authPending===promise)authPending=null;}
}
async function entries(cache){
  const result=[];
  for(const request of await cache.keys()){
    const response=await cache.match(request);
    result.push({request,url:request.url,size:Number(response?.headers.get('x-studio-bytes')||0),time:Number(response?.headers.get('x-studio-stored')||0),thumb:isThumbUrl(request.url)});
  }
  return result.sort((a,b)=>a.time-b.time);
}
async function getIndex(name,cache){
  let idx=cacheIndexes.get(name);
  if(idx)return idx;
  const list=await entries(cache);
  idx={map:new Map(),bytes:0,thumbCount:0,fullCount:0};
  for(const item of list){
    idx.map.set(item.url,{request:item.request,size:item.size,time:item.time,thumb:item.thumb});
    idx.bytes+=item.size;
    if(item.thumb)idx.thumbCount++;else idx.fullCount++;
  }
  cacheIndexes.set(name,idx);
  return idx;
}
function dropFromIndex(idx,url){
  const prev=idx.map.get(url);
  if(!prev)return;
  idx.map.delete(url);
  idx.bytes=Math.max(0,idx.bytes-prev.size);
  if(prev.thumb)idx.thumbCount=Math.max(0,idx.thumbCount-1);
  else idx.fullCount=Math.max(0,idx.fullCount-1);
}
async function store(name,key,response,version,explicitBytes=0){
  const size=explicitBytes||Number(response.headers.get('content-length'));
  if(!response.ok||!response.headers.get('content-type')?.startsWith('image/')||!size||size>MAX_IMAGE)return;
  const copy=response.clone(),thumb=isThumbUrl(key);
  const write=async()=>{
    if(version!==epoch||identity!==name)return;
    const cache=await caches.open(name),idx=await getIndex(name,cache);
    dropFromIndex(idx,key);
    const needEvict=()=>idx.bytes+size>MAX_BYTES||(thumb?idx.thumbCount>=MAX_THUMB_ITEMS:idx.fullCount>=MAX_FULL_ITEMS);
    if(needEvict()){
      const ordered=[...idx.map.entries()].sort((a,b)=>a[1].time-b[1].time);
      // First evict oldest items of the same pool if item-cap exceeded, then oldest overall for byte budget
      for(const [url,item] of ordered){
        if(!needEvict())break;
        const onlyCountCap=idx.bytes+size<=MAX_BYTES;
        if(onlyCountCap&&item.thumb!==thumb)continue;
        await cache.delete(item.request);
        dropFromIndex(idx,url);
      }
    }
    if(version!==epoch||identity!==name)return;
    const storedAt=Date.now();
    const headers=new Headers(copy.headers);headers.delete('vary');headers.set('x-studio-bytes',String(size));headers.set('x-studio-stored',String(storedAt));
    await cache.put(key,new Response(copy.body,{status:copy.status,statusText:copy.statusText,headers}));
    if(version===epoch&&identity===name){
      idx.map.set(key,{request:key,size,time:storedAt,thumb});
      idx.bytes+=size;
      if(thumb)idx.thumbCount++;else idx.fullCount++;
    }
  };
  // Keep serialization and waitUntil tied to the actual Cache API write. Its input
  // is already guarded by fetchImage's idle timeout; a locked body cannot be cancelled here.
  maintenance=maintenance.catch(()=>{}).then(write);await maintenance;
}
async function fetchImage(request,shared=null){
  const transfer=controller(),cancel=()=>transfer?.abort();let idle;
  const finish=()=>{if(typeof clearTimeout==='function')clearTimeout(idle);if(transfer)liveTransfers.delete(transfer);if(shared){shared.finished=true;for(const consumer of shared.consumers)consumer.signal?.removeEventListener('abort',consumer.cancel);shared.consumers.clear();}else request.signal?.removeEventListener('abort',cancel);};
  if(transfer){liveTransfers.add(transfer);transfer.signal.addEventListener('abort',finish,{once:true});}
  if(shared)shared.cancel=cancel;else if(request.signal?.aborted)cancel();else request.signal?.addEventListener('abort',cancel,{once:true});
  let response;try{response=await deadline(()=>fetch(request,transfer?{signal:transfer.signal}:undefined),15000,cancel);}catch(error){finish();throw error;}const url=request.url;
  if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('image/')||typeof TransformStream==='undefined'){finish();return response;}
  const total=Number(response.headers.get('content-length')||0);let loaded=0,last=0;
  const publish=done=>{
    if(new URL(url).searchParams.has('thumbnail'))return;
    if(!done&&loaded!==0&&loaded<total&&Date.now()-last<120)return;last=Date.now();
    self.clients.matchAll({type:'window',includeUncontrolled:true}).then(clients=>clients.forEach(client=>client.postMessage({type:'IMAGE_PROGRESS',url,loaded,total,done}))).catch(()=>{});
  };
  publish(false);
  const reset=()=>{if(typeof setTimeout!=='function')return;clearTimeout(idle);idle=setTimeout(cancel,20000);};reset();
  const body=response.body.pipeThrough(new TransformStream({transform(chunk,controller){reset();loaded+=chunk.byteLength;publish(false);controller.enqueue(chunk);},flush(){finish();publish(true);}}));
  return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
}
function cachedHit(response){
  const headers=new Headers(response.headers);headers.set('x-studio-cache','hit');
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
async function image(request,event){
  const generation=revocation,key=request.url;let name,cached,version=null;
  const fallback=()=>generation===revocation&&(version===null||version===epoch)?fetchImage(request):new Response('',{status:401});
  try{name=await authorize();}catch{return fallback();}
  if(generation!==revocation)return new Response('',{status:401});
  version=epoch;
  if(!name)return fallback();
  try{cached=await (await caches.open(name)).match(key,{ignoreVary:true});}catch{return fallback();}
  if(version!==epoch)return new Response('',{status:401});
  if(cached)return cachedHit(cached);
  const id=name+':'+key;
  if(!inflight.has(id)){
    const shared={consumers:new Set(),finished:false,cancel:null};const pending=fetchImage(request,shared);shared.promise=pending;inflight.set(id,shared);
    pending.then(response=>{
      const caching=(response.status===401||response.status===403)&&version===epoch?clearImages():store(name,key,response,version);
      const settled=caching.catch(()=>{});event?.waitUntil?.(settled);
      // Release the unused tee after current consumers clone it, rather than buffering an entire original.
      Promise.resolve().then(()=>{if(inflight.get(id)===shared)inflight.delete(id);response.body?.cancel().catch(()=>{});});
    },()=>{if(inflight.get(id)===shared)inflight.delete(id);});
  }
  const shared=inflight.get(id),consumer={signal:request.signal};
  consumer.cancel=()=>{shared.consumers.delete(consumer);consumer.signal?.removeEventListener('abort',consumer.cancel);if(!shared.finished&&!shared.consumers.size){if(inflight.get(id)===shared)inflight.delete(id);shared.cancel?.();}};
  if(!shared.finished){shared.consumers.add(consumer);if(consumer.signal?.aborted)consumer.cancel();else consumer.signal?.addEventListener('abort',consumer.cancel,{once:true});}
  const response=await shared.promise;
  if(request.signal?.aborted){const error=new Error('图片读取已取消');error.name='AbortError';throw error;}
  return version===epoch?response.clone():new Response('',{status:401});
}
function shellNetwork(input,timeout=10000){
  const network=controller();
  return deadline(()=>fetch(input,{cache:'reload',credentials:'omit',...(network?{signal:network.signal}:{})}),timeout,()=>network?.abort());
}
function shellVersion(response){return response?.headers.get('X-Studio-Shell-Version');}
const bundlePaths=version=>['css','js'].map(kind=>'/studio-shell/'+version+'.'+kind);
async function completeShell(cache,page){
  const version=shellVersion(page);
  if(!SHELL_VERSION.test(version||''))return false;
  const assets=await Promise.all(bundlePaths(version).map(path=>cache.match(path,{ignoreVary:true})));
  return assets.every(asset=>shellVersion(asset)===version);
}
async function shellAsset(request,version){
  let cache,hit;
  try{cache=await caches.open(SHELL);hit=await cache.match(request,{ignoreVary:true});}catch{}
  if(hit)return hit;
  const response=await shellNetwork(request);
  if(cache&&response.ok&&shellVersion(response)===version)await cache.put(request,response.clone()).catch(()=>{});
  return response;
}
let warming=Promise.resolve();
function cacheShell(response){
  const version=shellVersion(response);
  if(!response.ok||!SHELL_VERSION.test(version||''))return Promise.resolve();
  warming=warming.catch(()=>{}).then(async()=>{
    const cache=await caches.open(SHELL);
    const existing=await cache.match('/');
    if(shellVersion(existing)===version&&await completeShell(cache,existing))return;
    await Promise.all(bundlePaths(version).map(path=>shellAsset(path,version)));
    if(!await completeShell(cache,response))return;
    await cache.put('/',response);
    const keep=new Set([version,shellVersion(existing)]);
    for(const key of await cache.keys()){
      const found=new URL(key.url,self.location.origin).pathname.match(SHELL_ASSET);
      if(found&&!keep.has(found[1]))await cache.delete(key);
    }
  });
  return warming;
}
async function warmShell(version){
  if(!SHELL_VERSION.test(version||''))return;
  const cache=await caches.open(SHELL);
  const existing=await cache.match('/');
  if(shellVersion(existing)===version&&await completeShell(cache,existing))return;
  const response=await shellNetwork('/');
  if(shellVersion(response)===version)await cacheShell(response);
}
function workspaceNavigation(event,url){
  const fresh=SHELL_VERSION.test(url.searchParams.get('studio-refresh')||'');
  const existing=caches.open(SHELL).then(async cache=>{
    const page=await cache.match('/');
    return await completeShell(cache,page)?page:null;
  }).catch(()=>null);
  const response=existing.then(hit=>hit&&!fresh?hit:shellNetwork(event.request,45000).catch(async()=>hit||await caches.match('/static/offline.html')||new Response('暂时无法连接，请重试',{status:503})));
  event.waitUntil(response.then(page=>cacheShell(page.clone())).catch(()=>{}));
  return response;
}
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(OFFLINE)).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  await Promise.all((await caches.keys()).filter(k=>(k.startsWith('studio-offline-')&&k!==CACHE)||(k.startsWith('studio-images-')&&!k.startsWith(IMAGE_PREFIX))).map(k=>caches.delete(k)));
  await self.clients.claim();
})()));
// Cache only complete frames. Some WebViews do not propagate aborts after
// response headers, so each page can also release its own pending transfer.
const frames=new Map();
async function viewerFrame(event,token){
  const {request}=event,key=event.clientId+':'+token,transfer=new AbortController();
  const cancel=()=>transfer.abort();
  frames.set(key,cancel);liveTransfers.add(transfer);
  request.signal.addEventListener('abort',cancel,{once:true});
  const generation=revocation;
  let streaming=false;
  const finish=()=>{
    frames.delete(key);liveTransfers.delete(transfer);request.signal.removeEventListener('abort',cancel);
  };
  try{
    const name=await authorize().catch(()=>null),version=epoch;
    if(generation!==revocation)return new Response('',{status:401});
    if(name){
      const cached=await caches.open(name).then(cache=>cache.match(request.url,{ignoreVary:true})).catch(()=>null);
      if(version!==epoch)return new Response('',{status:401});
      if(cached)return cachedHit(cached);
    }
    if(request.signal.aborted)cancel();
    const response=await fetch(request,{signal:transfer.signal});
    if(response.status===401||response.status===403){
      event.waitUntil(clearImages().catch(()=>{}));return response;
    }
    if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('image/'))return response;
    const reader=response.body.getReader(),headers=new Headers(response.headers);
    headers.delete('content-encoding');
    const length=Number(headers.get('content-length'))||0;
    // A private cache entry is written only after all bytes arrive. Support both known
    // Content-Length and chunked transfers as long as total size stays within MAX_IMAGE.
    let parts=name&&(length===0||length<=MAX_IMAGE)?[]:null,received=0,settled=false,resolveLifetime;
    const lifetime=new Promise(resolve=>{resolveLifetime=resolve;});
    event.waitUntil(lifetime);streaming=true;
    const complete=(cacheWrite=false)=>{
      if(settled)return;
      settled=true;finish();transfer.signal.removeEventListener('abort',aborted);
      let saved;
      const validLen=length>0?received===length:(received>0&&received<=MAX_IMAGE);
      if(cacheWrite&&parts&&validLen&&version===epoch&&generation===revocation){
        const blob=new Blob(parts,{type:headers.get('content-type')});
        if(!length)headers.set('content-length',String(blob.size));
        saved=store(name,request.url,new Response(blob,{headers}),version,blob.size);
      }
      parts=null;Promise.resolve(saved).catch(()=>{}).finally(resolveLifetime);
    };
    const aborted=()=>{reader.cancel().catch(()=>{});complete();};
    transfer.signal.addEventListener('abort',aborted,{once:true});
    const body=new ReadableStream({
      async pull(target){
        try{
          const {value,done}=await reader.read();
          if(transfer.signal.aborted||version!==epoch||generation!==revocation)throw new Error('读取已取消');
          if(done){target.close();complete(true);return;}
          received+=value.byteLength;
          if(received>(length||MAX_IMAGE))parts=null;
          parts?.push(value);target.enqueue(value);
        }catch(error){target.error(error);complete();}
      },
      cancel(){cancel();complete();}
    });
    return new Response(body,{headers});
  }finally{if(!streaming)finish();}
}
self.addEventListener('message',event=>{
  if(event.data?.type==='IMAGE_FRAME_CANCEL'){
    frames.get(event.source?.id+':'+event.data.token)?.();return;
  }
  if(event.data?.type==='STUDIO_SHELL_WARM'){
    event.waitUntil(warmShell(event.data.version).catch(()=>{}));return;
  }
  if(!['IMAGE_CACHE_CLEAR','IMAGE_CACHE_STATUS'].includes(event.data?.type))return;
  event.waitUntil((async()=>{
    if(event.data.type==='IMAGE_CACHE_CLEAR'){await clearImages();event.ports[0]?.postMessage({bytes:0,count:0});return;}
    try{const name=await authorize();const items=name?await entries(await caches.open(name)):[];event.ports[0]?.postMessage({bytes:items.reduce((n,item)=>n+item.size,0),count:items.length});}
    catch{event.ports[0]?.postMessage({bytes:0,count:0});}
  })());
});
self.addEventListener('fetch',event=>{
  const request=event.request,url=new URL(request.url);
  if(url.origin!==self.location.origin)return;
  if(url.pathname==='/api/auth/logout'){
    event.respondWith((async()=>{await clearImages();return fetch(request);})());return;
  }
  if(request.method!=='GET')return;
  if(request.mode==='navigate'&&url.pathname==='/'){event.respondWith(workspaceNavigation(event,url));return;}
  const bundle=url.pathname.match(SHELL_ASSET);
  if(bundle&&!url.search){event.respondWith(shellAsset(request,bundle[1]));return;}
  if((/^\/media\/[a-f0-9]{32}$/.test(url.pathname)||/^\/api\/jobs\/[a-f0-9]{32}\/stitch\/base$/.test(url.pathname))&&!url.searchParams.has('download')){const token=request.headers?.get('X-Studio-Frame');
    event.respondWith(token&&/^[a-z0-9-]{1,80}$/i.test(token)?viewerFrame(event,token):image(request,event));return;}
  if(request.mode==='navigate'||OFFLINE.includes(url.pathname)){
    const network=controller();event.respondWith(deadline(()=>fetch(request,network?{signal:network.signal}:undefined),45000,()=>network?.abort()).catch(async()=>await caches.match(request.mode==='navigate'?'/static/offline.html':url.pathname)||new Response('暂时无法连接，请重试',{status:503})));
  }
});
