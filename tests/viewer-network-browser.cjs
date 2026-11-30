/* Run with Playwright on NODE_PATH and STUDIO_QA_PYTHON pointing at the project venv.
   Optional STUDIO_QA_APP_ROOT points at a pristine checkout for a baseline run. */
const assert = require('node:assert/strict');
const http = require('node:http');
const {spawn,execFile} = require('node:child_process');
const runFile=require('node:util').promisify(execFile);
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {chromium} = require('playwright');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const id = index => index.toString(16).padStart(32, '0');

async function rendererPrivateBytes(browserCDP){
  if(process.platform!=='win32')return null;
  const {processInfo}=await browserCDP.send('SystemInfo.getProcessInfo');
  const pids=processInfo.filter(item=>item.type.toLowerCase()==='renderer').map(item=>item.id);
  if(!pids.length||pids.some(pid=>!Number.isSafeInteger(pid)||pid<1))return null;
  const query='(Get-Process -Id '+pids.join(',')+' -ErrorAction SilentlyContinue | Measure-Object -Property PrivateMemorySize64 -Sum).Sum';
  const {stdout}=await runFile('powershell.exe',['-NoProfile','-Command',query],{windowsHide:true});
  return Number(stdout.trim())||null;
}

async function main() {
  const root = path.join(__dirname, '..');
  const reservation=http.createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=Number(process.env.STUDIO_QA_PORT||reservation.address().port),fixtureId=randomUUID();
  await new Promise(resolve=>reservation.close(resolve));
  const backend = spawn(process.env.STUDIO_QA_PYTHON || 'python', ['tests/library_browser_fixture.py', '--port', String(port), '--viewer'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    env:{...process.env,STUDIO_QA_FIXTURE_ID:fixtureId}
  });
  const active = new Set(), requests = [];
  let browser, chrome, profile, proxy, failPreview = '', current = '';
  try {
    let ready = false;
    for(let i=0;i<900;i++){
      if(backend.exitCode !== null)throw Error('Fixture exited '+backend.exitCode);
      try{const response=await fetch('http://127.0.0.1:'+port+'/__viewer_fixture');if(response.ok&&(await response.json()).id===fixtureId){ready=true;break;}}catch{}
      await pause(100);
    }
    assert.ok(ready,'fixture did not start');
    proxy=http.createServer((req,res)=>{
      const url=new URL(req.url,'http://localhost');
      const asset=url.pathname.match(/\/(?:media|api\/assets)\/([a-f0-9]{32})(\/tiles\/.*)?$/);
      const slow=asset&&!url.searchParams.has('thumbnail');
      const kind=asset?.[2]?'tile':url.searchParams.has('preview')?'preview':'original';
      const record=slow?{asset:asset[1],kind,start:Date.now(),bytes:0}:null;
      if(record){active.add(record);requests.push(record);}
      if(kind==='preview'&&asset?.[1]===failPreview){
        failPreview='';active.delete(record);record.failed=true;record.end=Date.now();res.writeHead(503);res.end();return;
      }
      const upstream=http.request({hostname:'127.0.0.1',port,path:req.url,method:req.method,
        headers:{...req.headers,host:'127.0.0.1:'+port, 'accept-encoding':'identity'}},async incoming=>{
        if(!slow){res.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(res);return;}
        try{
          await pause(145);
          if(res.destroyed)return;
          res.writeHead(incoming.statusCode,incoming.headers);
          for await(const chunk of incoming){
            for(let i=0;i<chunk.length;i+=7168){
              if(res.destroyed)return;
              const slice=chunk.subarray(i,i+7168);res.write(slice);record.bytes+=slice.length;
              await pause(24);
            }
          }
          res.end();
        }catch{res.destroy();}
      });
      upstream.on('error',()=>res.destroy());
      res.on('close',()=>{
        upstream.destroy();
        if(record){record.end=Date.now();record.aborted=!res.writableFinished;active.delete(record);}
      });
      req.pipe(upstream);
    });
    await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+proxy.address().port;
    // Playwright's normal launch forces every tab visible. Attach to a fresh
    // Chrome profile without emulation defaults so tab switching exercises the OS lifecycle.
    profile=await fs.mkdtemp(path.join(os.tmpdir(),'studio-viewer-chrome-'));
    const downloadDir=path.join(profile,'downloads');await fs.mkdir(downloadDir);
    const executable=process.env.STUDIO_QA_CHROME||(process.platform==='win32'
      ?path.join(process.env.PROGRAMFILES,'Google','Chrome','Application','chrome.exe'):chromium.executablePath());
    chrome=spawn(executable,['--headless=new','--no-first-run','--disable-default-apps','--no-default-browser-check',
      '--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'about:blank'],
      {windowsHide:true,stdio:'ignore'});
    let debugPort;
    for(let i=0;i<180&&!debugPort;i++){
      if(chrome.exitCode!==null)throw Error('Chrome exited '+chrome.exitCode);
      try{debugPort=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]);}catch{}
      if(!debugPort)await pause(50);
    }
    assert.ok(debugPort);browser=await chromium.connectOverCDP('http://127.0.0.1:'+debugPort,{noDefaults:true});
    const browserCDP=await browser.newBrowserCDPSession();
    await browserCDP.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloadDir});
    const mobile=process.argv.includes('--mobile'),baseline=process.argv.includes('--baseline'),context=browser.contexts()[0];
    await context.addCookies([{name:'studio_session',value:'fixture-local-session',url:base}]);
    const otherTab=context.pages()[0]||await context.newPage();
    const page=await context.newPage(),errors=[];
    await page.bringToFront();const cdp=await context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:mobile?390:1300,height:mobile?844:840,deviceScaleFactor:1,mobile});
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:mobile,maxTouchPoints:mobile?5:1});
    await page.emulateMedia({reducedMotion:'reduce'});
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(18000);
    await page.goto(base);
    await page.locator('#prompt').waitFor();
    await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
    await page.locator('[data-act=tab][data-tab=works]').click();
    await page.locator('[data-dir=open][data-id=gallery]').first().click();
    const first=page.locator('#grid .tile[data-id="'+id(1)+'"]');
    await page.locator('#grid .tile[data-id="'+id(30)+'"]').scrollIntoViewIfNeeded();
    await page.locator('#grid .tile[data-id="'+id(36)+'"]').waitFor({state:'attached'});
    await first.click();await page.waitForFunction(()=>V.open&&V.list.length>=36);
    await cdp.send('HeapProfiler.enable');
    const peaks={active:0,stale:0,staleOver100ms:0};
    let wrongFrames=0,pixelSamples=0,blankSamples=0,zoomObserved=false,index=1;
    const sample=()=>{
      peaks.active=Math.max(peaks.active,active.size);
      const stale=[...active].filter(item=>item.asset!==current);
      for(const item of active){
        if(item.asset===current)delete item.staleSince;
        else item.staleSince??=Date.now();
      }
      peaks.stale=Math.max(peaks.stale,stale.length);
      peaks.staleOver100ms=Math.max(peaks.staleOver100ms,stale.filter(item=>Date.now()-item.staleSince>100).length);
    };
    const interval=setInterval(sample,12);interval.unref();
    const move=async direction=>{
      // The baseline has no keyboard control. Invoke the same slide action used by its swipe handler.
      if(baseline)await page.evaluate(d=>{finishSlide?.();slideTo(d);finishSlide?.();},direction);
      else await page.keyboard.press(direction>0?'ArrowRight':'ArrowLeft');
      index+=direction;current=id(index);
    };
    const gesture=async(points,type)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map(([x,y,id])=>({x,y,id}))});
    const zoom=async()=>{
      if(mobile){
        await gesture([[165,230,1],[225,230,2]],'touchStart');
        await gesture([[92,230,1],[300,230,2]],'touchMove');
        await gesture([],'touchEnd');
      }else{await page.mouse.move(400,260);await page.mouse.wheel(0,-400);}
    };
    const began=Date.now();current=id(1);
    for(const direction of [...Array(29).fill(1),...Array(9).fill(-1),...Array(7).fill(1)]){
      await move(direction);
      if(index%5===0){await zoom();await pause(32);zoomObserved||=await page.evaluate(()=>StudioZoom.isZoomed());}
      await pause(45);
      const observed=await page.evaluate(()=>{
        const slide=document.querySelector('.slide[data-o="0"]'),image=curImg();
        const frame={id:V.list[V.i],slide:slide.dataset.id};
        if(image.complete&&image.naturalWidth){
          const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
          const ctx=canvas.getContext('2d');ctx.drawImage(image,10,10,1,1,0,0,1,1);
          frame.pixel=Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3);
        }
        return frame;
      });
      const expectedColor=[index*5,210-index*4,32+index*4];
      if(observed.id!==current||observed.slide!==current||observed.pixel?.some((value,i)=>Math.abs(value-expectedColor[i])>=8))wrongFrames++;
      if(observed.pixel)pixelSamples++;else blankSamples++;
    }
    const burstMs=Date.now()-began,settling=Date.now();
    await page.waitForFunction(expected=>{
      const slide=document.querySelector('.slide[data-o="0"]'),image=slide?.querySelector('img');
      return slide?.dataset.id===expected&&slide.dataset.loading==='0'&&image.complete&&image.naturalWidth>=1000;
    },current);
    const settleMs=Date.now()-settling;
    // Inspect the displayed pixel, independently of the asset/state labels.
    const pixel=await page.evaluate(()=>{
      const img=curImg(),canvas=document.createElement('canvas');canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d');ctx.drawImage(img,10,10,1,1,0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3);
    });
    assert.ok(pixel.every((value,i)=>Math.abs(value-[index*5,210-index*4,32+index*4][i])<8),JSON.stringify(pixel));
    const burstRequests=requests.slice(),endStale=[...active].filter(x=>x.asset!==current).length;
    clearInterval(interval);
    const heaps=[],rendererBytes=[];
    for(let round=0;round<24;round++){
      await zoom();await pause(30);
      await page.evaluate(()=>back());await page.waitForFunction(()=>!V.open);
      if(round%6===5){
        await cdp.send('HeapProfiler.collectGarbage');
        heaps.push((await cdp.send('Runtime.getHeapUsage')).usedSize);
        rendererBytes.push(await rendererPrivateBytes(browserCDP));
      }
      await first.click();await page.waitForFunction(()=>V.open);
    }
    const interactions={zoomObserved};
    if(!baseline){
      index=1;current=id(1);
      // A cold asset outside the rapid-switch range fails exactly once.
      await page.evaluate(()=>{for(let i=0;i<33;i++)slideTo(1);});
      index=34;current=id(index);
      failPreview=id(35);await move(1);
      const retry=page.locator('.slide[data-o="0"] .preview-loading');
      await page.waitForFunction(()=>document.querySelector('.slide[data-o="0"]').dataset.loading==='error');
      await retry.click();await page.waitForFunction(()=>document.querySelector('.slide[data-o="0"]').dataset.loading==='0');
      assert.ok(requests.filter(r=>r.asset===id(35)&&r.kind==='preview').length>=2);
      if(mobile){
        await gesture([[290,270,1]],'touchStart');await gesture([[110,271,1]],'touchMove');await gesture([],'touchEnd');
        await page.waitForFunction(()=>V.list[V.i].endsWith('24'));
        index=36;current=id(36);interactions.touchSwipe=true;
      }
      await page.locator('[data-act=v-redraw]').click();
      const bounds=await page.evaluate(()=>{
        const r=curImg().getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};
      });
      const a=[bounds.x+bounds.w*.28,bounds.y+bounds.h*.25,1],b=[bounds.x+bounds.w*.56,bounds.y+bounds.h*.53,1];
      if(mobile){
        await gesture([a],'touchStart');await gesture([b],'touchMove');await gesture([],'touchEnd');
      }else{
        await page.mouse.move(a[0],a[1]);await page.mouse.down();await page.mouse.move(b[0],b[1],{steps:3});await page.mouse.up();
      }
      await page.waitForFunction(()=>V.regions.length===1);
      await page.locator('[data-act=rd-cancel]').click();interactions.redrawRegion=true;
      await page.locator('[data-act=v-dl]').click();
      const link=page.locator('.download-actions a[download],.sheet-layer a[download]').last();
      await link.waitFor();const name=await link.getAttribute('download');
      assert.equal(name,path.basename(name));
      const getDownload=()=>fs.readFile(path.join(downloadDir,name)).catch(()=>null);
      await pause(200);if(!await getDownload())await link.click();
      let bytes;for(let i=0;i<100&&!bytes;i++){bytes=await getDownload();if(!bytes)await pause(50);}
      assert.ok(bytes,'Chrome saved the original');
      const expected=await context.request.get(base+'/media/'+current+'?download=1');
      assert.deepEqual(bytes,await expected.body());
      interactions.originalDownload=true;await page.evaluate(()=>back());
      // Move onto a cold preview and freeze while bytes are in flight.
      await page.evaluate(()=>{while(V.i>31)slideTo(-1);});current=id(32);
      for(let i=0;i<50&&![...active].some(item=>item.asset===current);i++)await pause(10);
      assert.ok([...active].some(item=>item.asset===current));
      await page.evaluate(()=>{
        window.viewerVisibility=[];
        document.addEventListener('visibilitychange',()=>window.viewerVisibility.push([document.hidden,curImg()?.dataset.loading]));
      });
      await otherTab.bringToFront();
      await pause(250);
      const visibility=await page.evaluate(()=>({hidden:document.hidden,status:curImg()?.dataset.loading,events:window.viewerVisibility}));
      assert.ok(visibility.hidden&&visibility.status==='paused',JSON.stringify(visibility));
      await pause(200);assert.equal([...active].filter(item=>item.asset===current).length,0);
      await page.bringToFront();
      await page.waitForFunction(()=>V.open&&V.i===31&&curImg().complete&&curImg().naturalWidth>=1000&&curImg().dataset.loading==='0');
      interactions.resume=true;
    }
    await page.evaluate(()=>back());await page.waitForFunction(()=>!V.open);
    await pause(400);
    const usage=await page.evaluate(()=>StudioZoom.cacheUsage());
    const results={mode:baseline?'baseline':'candidate',viewport:mobile?'portrait':'desktop',gallery:36,upscaled:12,
      switches:45,burstMs,settleMs,peakRequests:peaks.active,peakStale:peaks.stale,
      completed:burstRequests.filter(r=>r.end&&!r.aborted&&!r.failed).length,
      aborted:burstRequests.filter(r=>r.aborted).length,networkBytes:burstRequests.reduce((n,r)=>n+r.bytes,0),
      staleAtFinalFrame:endStale,peakStaleOver100ms:peaks.staleOver100ms,interactions,wrongFrames,pixelSamples,blankSamples,finalPixel:pixel,closeReopenCycles:24,heapAfterGc:heaps,rendererPrivateBytes:rendererBytes,
      tileRequests:burstRequests.filter(r=>r.kind==='tile').length,
      activeAfterClose:active.size,tilesAfterClose:usage,errors};
    console.log(JSON.stringify(results));
    if(!baseline){
      assert.equal(wrongFrames,0);assert.ok(zoomObserved);assert.equal(active.size,0);assert.equal(usage.bytes,0);assert.equal(usage.active,0);
      assert.ok(heaps.at(-1)-heaps[0]<4*1024*1024);assert.deepEqual(errors,[]);
    }
  }finally{
    if(browser){
      const control=await browser.newBrowserCDPSession().catch(()=>null);
      await control?.send('Browser.close').catch(()=>{});await browser.close().catch(()=>{});
    }
    if(chrome&&chrome.exitCode===null){
      for(let i=0;i<50&&chrome.exitCode===null;i++)await pause(50);
      if(chrome.exitCode===null)chrome.kill();
    }
    proxy?.closeAllConnections();proxy?.close();
    await fetch('http://127.0.0.1:'+port+'/__viewer_fixture_stop/'+fixtureId,{method:'POST'}).catch(()=>backend.kill());
    if(profile&&path.dirname(profile)===path.resolve(os.tmpdir())&&path.basename(profile).startsWith('studio-viewer-chrome-'))
      await fs.rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});

  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
