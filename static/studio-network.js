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
