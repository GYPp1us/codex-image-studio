/* Use the loopback library_browser_fixture.py --mobile. The QA-only APK and its isolated
   copy of studio-native-download.js must both pin the same fixture origin. Supply a WebView
   DevTools forward and the serial of the isolated emulator. The release origin stays pinned. */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const {execFileSync} = require('node:child_process');
const base = 'http://127.0.0.1:' + (process.env.STUDIO_QA_PORT || 18790);
const aid = '1'.padStart(32,'0');
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const tile = '#grid .tile[data-id="'+aid+'"]';
const gallery = ['[data-act=tab][data-tab=works]','.dir-card[data-id=tpl-A]',tile];
const expected = async () => {
  const response=await fetch(base+'/media/'+aid,{headers:{Cookie:'studio_session=fixture-local-session'}});
  assert.equal(response.status,200);
  const bytes=Buffer.from(await response.arrayBuffer());
  assert.ok(bytes.length>300000);
  return {bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
};

async function pwa(){
  const {chromium}=require('playwright');
  const browser=await chromium.launch({channel:'chrome'});
  try {
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    await context.addCookies([{name:'studio_session',value:'fixture-local-session',url:base}]);
    const page=await context.newPage();page.setDefaultTimeout(15000);
    await page.goto(base);
    await page.locator('#prompt').waitFor();
    await page.waitForFunction(async()=>!!navigator.serviceWorker.controller && !!await (await caches.open('studio-shell-v1')).match('/'));
    const manifest=await page.evaluate(async()=>await (await fetch(document.querySelector('link[rel=manifest]').href)).json());
    assert.equal(manifest.display,'standalone');
    for(const selector of gallery)await page.locator(selector).click();
    await page.locator('#viewer [data-act=v-more]').click();
    await page.locator('[data-act=im-dl]').click();
    const ready=page.locator('.download-actions a[download]');
    await ready.waitFor();
    const [download]=await Promise.all([page.waitForEvent('download'),ready.click()]);
    const actual=await fs.readFile(await download.path()),source=await expected();
    assert.equal(actual.length,source.bytes);
    assert.equal(crypto.createHash('sha256').update(actual).digest('hex'),source.sha256);
    const keys=await page.evaluate(async()=>await caches.keys());
    await context.setOffline(true);
    const response=await page.reload({waitUntil:'domcontentloaded'});
    assert.ok(response.fromServiceWorker(),'offline page must be served by service worker');
    await page.waitForFunction(()=>!navigator.onLine&&!!document.querySelector('[data-act=boot-retry], .net-retry:not([hidden]), [href="/"]'));
    await context.setOffline(false);
    await page.reload();
    await page.locator('#prompt').waitFor();
    const connected=await page.evaluate(async()=>await (await fetch('/api/auth/state')).json());
    assert.ok(connected.authenticated);
    console.log(JSON.stringify({engine:'Chrome',version:browser.version(),download:source,filename:download.suggestedFilename(),cache:keys,offlineReload:true,reconnected:true}));
  } finally {await browser.close();}
}

async function android(){
  const port=process.env.STUDIO_QA_WEBVIEW_PORT,serial=process.env.STUDIO_QA_ANDROID_SERIAL;
  assert.match(serial,/^emulator-\d+$/);
  let target=process.env.STUDIO_QA_WEBVIEW_WS?{webSocketDebuggerUrl:process.env.STUDIO_QA_WEBVIEW_WS}:null;
  for(let n=0;n<80&&!target;n++){
    try{target=(await(await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1500)})).json()).find(t=>t.type==='page');}catch{}
    if(!target)await pause(200);
  }
  assert.ok(target,'QA WebView page missing');
  // WebView may advertise a guest address. Connect through the serial-specific host forward.
  const endpoint=new URL(target.webSocketDebuggerUrl);
  endpoint.host='127.0.0.1:'+port;
  const socket=new WebSocket(endpoint),pending=new Map();
  let next=0;
  socket.onmessage=event=>{
    const message=JSON.parse(event.data),done=pending.get(message.id);
    if(done){pending.delete(message.id);message.error?done.reject(Error(message.error.message)):done.resolve(message.result);}
  };
  socket.onclose=()=>{for(const callback of pending.values())callback.reject(Error('QA WebView closed'));pending.clear();};
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('QA WebView socket handshake timed out')),5000);
    socket.onopen=()=>{clearTimeout(timer);resolve();};
    socket.onerror=()=>{clearTimeout(timer);reject(Error('QA WebView rejected socket handshake'));};
  });
  console.log('QA WebView debug channel connected');
  function send(method,params={}){
    const id=++next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('DevTools timeout: '+method));},8000);
      pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
      socket.send(JSON.stringify({id,method,params}));
    });
  }
  async function evaluate(expression){
    const info=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(info.exceptionDetails)throw Error(info.exceptionDetails.text);
    return info.result.value;
  }
  async function waitFor(expression,timeout=12000){
    const deadline=Date.now()+timeout;
    while(Date.now()<deadline){
      const value=await evaluate(expression).catch(()=>null);
      if(value)return value;
      await pause(150);
    }
    throw Error('Timed out waiting for '+expression+'; '+await evaluate('document.body.innerText.slice(-300)').catch(()=>'(renderer unavailable)'));
  }
  async function activate(selector){
    await waitFor('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');if(!e||e.disabled)return false;e.click();return true;})()');
    console.log('Activated QA control',selector);
  }
  try {
    await send('Network.enable');
    await send('Network.setCookie',{name:'studio_session',value:'fixture-local-session',url:base});
    await send('Page.navigate',{url:base});
    await waitFor('!!document.querySelector("#prompt") && !document.querySelector("#tabbar").hidden && StudioNativeDownloads.isApp()');
    console.log('QA WebView opened the composer');
    const panelOnly=process.env.STUDIO_QA_DOWNLOAD_PANEL==='1';
    if(panelOnly){
      const asset=await evaluate('fetch("/api/assets/'+aid+'/info").then(r=>r.json()).then(r=>r.asset)');
      assert.equal(asset.id,aid);
      await evaluate('StudioDownloads.open('+JSON.stringify(asset)+'); true');
      console.log('Opened native download panel');
    }else{
      for(const selector of gallery)await activate(selector);
      await activate('#viewer [data-act=v-dl]');
    }
    await waitFor('document.querySelector(".download-label")?.textContent.includes("已保存到下载文件夹")',40000);
    const saved=await evaluate('document.querySelector(".download-detail").textContent.split(" / ").pop()');
    assert.match(saved,/^ImageStudio-[a-f0-9]{8}-mobile-download-qa\.png$/);
    const deviceHash=execFileSync(process.env.STUDIO_QA_ADB,['-s',serial,'shell','sha256sum',"'"+'/sdcard/Download/ImageStudio/'+saved+"'"],{encoding:'utf8',windowsHide:true}).split(/\s/)[0];
    const source=await expected();
    assert.equal(deviceHash,source.sha256);
    console.log(JSON.stringify({engine:'Android WebView',entry:panelOnly?'download panel':'gallery',userAgent:await evaluate('navigator.userAgent'),download:source,filename:saved,deviceHash}));
  } finally {socket.close();}
}
const timeout=setTimeout(()=>{console.error('Mobile cache regression timed out');process.exit(1);},120000);
(process.env.STUDIO_QA_WEBVIEW_PORT?android():pwa()).then(()=>clearTimeout(timeout),err=>{clearTimeout(timeout);console.error(err);process.exitCode=1;});
