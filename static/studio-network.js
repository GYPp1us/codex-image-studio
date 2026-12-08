"use strict";
function createConnection({probe,resync,paint,now=()=>performance.now(),setTimer=setTimeout,clearTimer=clearTimeout}){
  const NORMAL_INTERVAL=15000,PROBE_TIMEOUT=7000,OFFLINE_THRESHOLD=2,BACKOFF=[2000,3000,5000,8000];
  let active=false,timer,flight,recovery,controller,generation=0,failures=0,lastGood=0,nextCheck=NORMAL_INTERVAL;
  let phase='online',pageSlow=false;
  const notify=()=>paint({phase,pageSlow});
  function later(delay){
    clearTimer(timer);
    if(active)timer=setTimer(()=>check(false),Math.max(0,delay));
  }
  function good(){
    if(!active)return;
    lastGood=now();
    if(!flight&&!failures)later(NORMAL_INTERVAL);
  }
  function visibleData(ok){
    pageSlow=!ok;
    notify();
    if(!ok&&active&&!flight&&!failures)check(false);
  }
  function check(force,{silent=false}={}){
    if(!active||flight)return flight;
    if(force&&recovery)return recovery;
    clearTimer(timer);
    const token=generation,started=now(),ctl=new AbortController();
    controller=ctl;
    let deadline;
    const stalled=new Promise((_,reject)=>{deadline=setTimer(()=>{reject(new Error('probe deadline'));ctl.abort();},PROBE_TIMEOUT);});
    if(force&&!silent){phase='checking';notify();}
    const task=Promise.race([Promise.resolve().then(()=>probe(ctl.signal)),stalled]).then(value=>{
      if(token!==generation)return;
      if(value?.ok!==true||value.app!=='Image Studio')throw new Error('unexpected health response');
      const reconnect=force||failures>=OFFLINE_THRESHOLD;
      failures=0;phase='online';nextCheck=NORMAL_INTERVAL;notify();
      if(reconnect&&!recovery){
        if(!silent){phase='syncing';notify();}
        const work=Promise.resolve().then(()=>resync()).then(()=>{
          if(token===generation){phase='online';notify();}
        },()=>{if(token===generation){phase='online';pageSlow=true;notify();}});
        recovery=work;
        work.finally(()=>{if(recovery===work)recovery=null;});
      }
    }).catch(()=>{
      if(token!==generation)return;
      if(lastGood>started){failures=0;phase='online';nextCheck=Math.max(0,NORMAL_INTERVAL-(now()-lastGood));notify();return;}
      failures++;
      if(failures>=OFFLINE_THRESHOLD){
        phase='retrying';
        nextCheck=BACKOFF[Math.min(failures-OFFLINE_THRESHOLD,BACKOFF.length-1)];
      }else{
        nextCheck=BACKOFF[0];
      }
      notify();
    }).finally(()=>{
      clearTimer(deadline);
      if(flight!==task)return;
      flight=null;controller=null;later(nextCheck);
    });
    flight=task;
    return task;
  }
  function stop(){
    active=false;generation++;clearTimer(timer);controller?.abort();controller=null;flight=null;recovery=null;
  }
  function start(immediate=false,opts={}){
    if(!active){active=true;lastGood=now();later(NORMAL_INTERVAL);}
    if(immediate)return check(true,opts);
  }
  return {start,stop,good,check,visibleData,get status(){return {phase,pageSlow,lastGood};}};
}

const StudioLinkTest=(()=>{
  let current=null;
  const fmtSpeed=bps=>{
    if(!Number.isFinite(bps)||bps<=0)return '--';
    const kb=bps/1024;
    return kb>=1024?(kb/1024).toFixed(2)+' MB/s':Math.round(kb)+' KB/s';
  };
  const fmtMs=ms=>Number.isFinite(ms)?Math.round(ms)+' ms':'--';
  const fmtSize=n=>n>=1048576?(n/1048576).toFixed(2)+' MB':Math.round(n/1024)+' KB';

  async function measurePing(signal,count=3){
    const samples=[];
    let accel=false;
    for(let i=0;i<count;i++){
      if(signal?.aborted)throw new DOMException('已取消','AbortError');
      const t0=performance.now();
      const res=await fetch('/api/network/ping?t='+Date.now()+'-'+i,{credentials:'same-origin',cache:'no-store',priority:'high',signal});
      if(!res.ok)throw new Error(res.status===401?'登录已失效，请重新登录':`控制面探测失败（${res.status}）`);
      const data=await res.json().catch(()=>({}));
      if(data?.accel)accel=true;
      samples.push(Math.max(1,performance.now()-t0));
    }
    const avg=samples.reduce((a,b)=>a+b,0)/samples.length;
    const min=Math.min(...samples),max=Math.max(...samples);
    return {samples,avgMs:avg,minMs:min,maxMs:max,jitterMs:max-min,accel};
  }

  async function measureStream(profile,{signal,onProgress=()=>{}}={}){
    const nonce=Date.now()+'-'+Math.random().toString(36).slice(2,8);
    const url=`/media/link-probe?profile=${encodeURIComponent(profile)}&t=${nonce}`;
    const t0=performance.now();
    const res=await fetch(url,{credentials:'same-origin',cache:'no-store',priority:'low',signal});
    if(!res.ok)throw new Error(res.status===401?'登录已失效，请重新登录':`链路测速请求失败（${res.status}）`);
    const tHeaders=performance.now();
    const total=Number(res.headers.get('content-length')||res.headers.get('x-studio-probe-bytes')||0);
    const dataPlane=res.headers.get('x-studio-data-plane')||'direct';
    const burstMark=200*1024;
    let loaded=0,tFirst=null,lastTick=tHeaders,maxGapMs=0,steadyStartBytes=null,steadyStartTime=null,lastEmit=0;

    if(!res.body?.getReader){
      const buf=await res.arrayBuffer();
      const tEnd=performance.now();
      loaded=buf.byteLength;
      const elapsed=Math.max(1,tEnd-t0);
      const ttfb=Math.max(1,tHeaders-t0);
      const avgBps=loaded/(elapsed/1000);
      onProgress({loaded,total:total||loaded,speedBps:avgBps});
      return {profile,bytes:loaded,ttfbMs:ttfb,totalMs:elapsed,avgBps,steadyBps:avgBps,maxGapMs:Math.max(0,tEnd-tHeaders),dataPlane};
    }

    const reader=res.body.getReader();
    try{
      while(true){
        let timer;
        const readPromise=reader.read();
        const chunk=await Promise.race([
          readPromise,
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('测速数据流长时间无响应')),20000);})
        ]).finally(()=>clearTimeout(timer));
        if(chunk.done)break;
        if(signal?.aborted)throw new DOMException('已取消','AbortError');
        const now=performance.now();
        if(tFirst===null){tFirst=now;}
        else{const gap=now-lastTick;if(gap>maxGapMs)maxGapMs=gap;}
        lastTick=now;
        loaded+=chunk.value.byteLength;
        if(steadyStartTime===null&&loaded>=burstMark){steadyStartBytes=loaded;steadyStartTime=now;}
        if(now-lastEmit>=80||(total&&loaded>=total)){
          lastEmit=now;
          const dt=Math.max(1,now-t0)/1000;
          onProgress({loaded,total:total||loaded,speedBps:loaded/dt});
        }
      }
    }catch(error){
      try{Promise.resolve(reader.cancel()).catch(()=>{});}catch{}
      throw error;
    }finally{
      try{reader.releaseLock();}catch{}
    }
    const tEnd=performance.now();
    const totalMs=Math.max(1,tEnd-t0);
    const ttfbMs=Math.max(1,(tFirst??tHeaders)-t0);
    const transferMs=Math.max(1,tEnd-(tFirst??tHeaders));
    const avgBps=loaded/(totalMs/1000);
    const steadyMs=steadyStartTime!==null?Math.max(1,tEnd-steadyStartTime):transferMs;
    const steadyBytes=steadyStartBytes!==null?Math.max(0,loaded-steadyStartBytes):loaded;
    const steadyBps=steadyBytes>65536?steadyBytes/(steadyMs/1000):avgBps;
    return {profile,bytes:loaded,ttfbMs,totalMs,avgBps,steadyBps,maxGapMs,dataPlane};
  }

  function evaluate({ping,thumb,orig}){
    const steadyKb=(orig.steadyBps||orig.avgBps)/1024;
    const ttfb=orig.ttfbMs,gap=orig.maxGapMs;
    const accel=orig.dataPlane==='x-accel'||ping.accel;
    if(steadyKb>=550&&ttfb<=500&&gap<=900){
      return {
        grade:'链路优秀',
        summary:accel&&steadyKb>=650
          ?'已接近或跑满服务端 800 KB/s 单流图片限速，当前看图与下载体验顺畅。'
          :'首包响应快且吞吐稳定，适合流畅看图与按需下载原图。',
      };
    }
    if(steadyKb>=280&&ttfb<=1000&&gap<=1800){
      return {
        grade:'链路良好',
        summary:'常规缩略图与高清原图传输稳定，浏览体验正常。',
      };
    }
    if(steadyKb>=120&&gap<=3000){
      return {
        grade:'链路一般',
        summary:'大图首次拉取会偏慢，建议优先复用已缓存图片或稍后重试。',
      };
    }
    return {
      grade:'链路较慢 / 抖动明显',
      summary:gap>3000
        ?`传输过程中出现 ${Math.round(gap)} ms 停顿，可能存在丢包重传或代理波动。`
        :'当前带宽偏低或延迟较高，建议检查本地网络或代理线路。',
    };
  }

  async function run({signal,onStage=()=>{},onProgress=()=>{}}={}){
    onStage({step:1,totalSteps:3,label:'正在探测控制面延迟（3 次）…',percent:8});
    const ping=await measurePing(signal,3);
    onStage({step:2,totalSteps:3,label:'正在测试缩略图突发通道（128 KB）…',percent:22});
    const thumb=await measureStream('thumbnail',{signal,onProgress:p=>{
      onProgress({stage:'thumbnail',percent:22+Math.round((p.loaded/Math.max(1,p.total))*16),...p});
    }});
    onStage({step:3,totalSteps:3,label:'正在测试高清原图数据面（2.0 MB）…',percent:38});
    const orig=await measureStream('original',{signal,onProgress:p=>{
      onProgress({stage:'original',percent:38+Math.round((p.loaded/Math.max(1,p.total))*60),...p});
    }});
    const verdict=evaluate({ping,thumb,orig});
    onStage({step:3,totalSteps:3,label:verdict.grade,percent:100});
    return {ping,thumb,orig,verdict};
  }

  function cancel(){current?.dispose();current=null;}

  function open(){
    if(current?.layer?.isConnected)return current.layer;
    cancel();
    let controller=null,disposed=false;
    const layer=openSheet({
      title:'链路质量测试',
      html:`<div class="download-status" role="status">
        <b class="link-test-label">准备就绪 · 与传图同规格</b>
        <progress class="download-progress link-test-progress" max="100" value="0" aria-label="链路测速进度"></progress>
        <p class="note link-test-detail">按顺序探测控制面延迟（3 次）、缩略图通道（128 KB）与高清原图数据面（2.0 MB），总流量约 2.1 MB，不命中本地缓存。</p>
      </div>
      <div class="g-card link-test-results" hidden></div>
      <p class="note link-test-verdict" hidden></p>
      <p class="note download-error link-test-error" role="alert" hidden></p>
      <div class="download-actions link-test-actions">
        <button type="button" class="primary link-test-go">开始测试</button>
      </div>`,
    });
    const revision=layer.dataset.revision;
    const valid=()=>!disposed&&layer.isConnected&&layer.dataset.revision===revision;
    const dispose=()=>{
      if(disposed)return;
      disposed=true;
      controller?.abort();
      controller=null;
      if(current?.layer===layer)current=null;
    };
    layer.cleanup=dispose;
    current={layer,dispose};

    const label=$('.link-test-label',layer);
    const bar=$('.link-test-progress',layer);
    const detail=$('.link-test-detail',layer);
    const results=$('.link-test-results',layer);
    const verdictEl=$('.link-test-verdict',layer);
    const errEl=$('.link-test-error',layer);
    const goBtn=$('.link-test-go',layer);

    const row=(k,v)=>`<div class="s-row"><span class="s-l">${esc(k)}</span><span class="s-r">${esc(v)}</span></div>`;

    const startTest=async()=>{
      if(controller){
        controller.abort();
        controller=null;
        if(!valid())return;
        goBtn.textContent='重新测试';
        goBtn.className='primary link-test-go';
        label.textContent='测试已取消';
        return;
      }
      controller=new AbortController();
      errEl.hidden=true;verdictEl.hidden=true;results.hidden=true;
      bar.value=4;
      goBtn.textContent='停止测试';
      goBtn.className='secondary link-test-go';
      try{
        const report=await run({
          signal:controller.signal,
          onStage:st=>{
            if(!valid())return;
            label.textContent=st.label;
            bar.value=st.percent;
          },
          onProgress:p=>{
            if(!valid())return;
            bar.value=Math.min(99,p.percent);
            detail.textContent=`${p.stage==='original'?'高清原图数据面':'缩略图通道'} · ${fmtSize(p.loaded)} / ${fmtSize(p.total)} · ${fmtSpeed(p.speedBps)}`;
          },
        });
        if(!valid())return;
        const {ping,thumb,orig,verdict}=report;
        const planeLabel=orig.dataPlane==='x-accel'?'Nginx 低优数据面（X-Accel）':'应用直出（Direct）';
        bar.value=100;
        label.textContent=`${verdict.grade} · 稳态 ${fmtSpeed(orig.steadyBps)}`;
        detail.textContent=`本次实测 ${fmtSize(orig.bytes+thumb.bytes)} · 总耗时 ${(orig.totalMs/1000).toFixed(2)} s · 通道：${planeLabel}`;
        results.innerHTML=
          row('控制面延迟 / 抖动',`${fmtMs(ping.avgMs)} · ±${fmtMs(ping.jitterMs)}`)+
          row('缩略图通道（128 KB）',`TTFB ${fmtMs(thumb.ttfbMs)} · ${fmtSpeed(thumb.avgBps)}`)+
          row('原图首字节（TTFB）',fmtMs(orig.ttfbMs))+
          row('原图平均 / 稳态速率',`${fmtSpeed(orig.avgBps)} / ${fmtSpeed(orig.steadyBps)}`)+
          row('最大分块停顿',fmtMs(orig.maxGapMs))+
          row('实际传输通道',planeLabel);
        results.hidden=false;
        verdictEl.textContent=verdict.summary;
        verdictEl.hidden=false;
      }catch(error){
        if(!valid()||error?.name==='AbortError')return;
        label.textContent='链路测试未完成';
        errEl.textContent=error?.message||'请检查网络连接后重试';
        errEl.hidden=false;
      }finally{
        controller=null;
        if(valid()){
          goBtn.textContent='重新测试';
          goBtn.className='primary link-test-go';
        }
      }
    };
    goBtn.onclick=startTest;
    return layer;
  }

  return {open,cancel,run,measurePing,measureStream,evaluate};
})();
