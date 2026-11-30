/* Run with external Playwright and STUDIO_QA_PYTHON; uses only a disposable loopback database. */
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {chromium}=require('playwright');
const fs=require('node:fs/promises');
const port=Number(process.env.STUDIO_QA_PORT||19183),base='http://127.0.0.1:'+port;
const root=path.resolve(__dirname,'..');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function run(mobile){
  const server=spawn(process.env.STUDIO_QA_PYTHON||'python',['tests/tile_browser_fixture.py','--port',String(port)],{cwd:root,windowsHide:true,stdio:['ignore','inherit','inherit']});
  let browser,page;
  try{
    for(let n=0;n<120;n++){if(server.exitCode!==null)throw Error('fixture stopped');try{if((await fetch(base+'/api/health')).ok)break;}catch{}await sleep(200);}
    browser=await chromium.launch({channel:'chrome'});
    const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:900},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',reducedMotion:'reduce'});
    await context.addCookies([{name:'studio_session',value:'tile-browser-session',url:base}]);
    page=await context.newPage();const errors=[];
    page.on('pageerror',e=>{errors.push(e.message);console.error('PAGE',e.message);});
    page.setDefaultTimeout(8000);
    await page.goto(base);await page.locator('#prompt').waitFor();
    await page.click('[data-act=mode][data-v=up]');
    await page.click('#cu-change');
    await page.click('[data-pk=tab][data-v=lib]');await page.locator('[data-pk=preview]').first().click();
    await page.click('[data-act=reference-select]');
    await page.click('[data-act=cu-f][data-v="4×"]');
    const entry=page.locator('#cu-plan [data-act=tile-plan]').first();
    await entry.click();
    const editor=page.locator('.tile-editor:not([inert])'), act=k=>editor.locator('[data-tile="'+k+'"]').click();
    const canvas=editor.locator('canvas');
    async function drag(x,y,x2,y2){
      const p=await canvas.boundingBox(),k=Math.min(p.width/512,p.height/384)*.96;
      const screen=(x,y)=>({x:p.x+(p.width-512*k)/2+x*k,y:p.y+(p.height-384*k)/2+y*k});
      const a=screen(x,y),b=screen(x2,y2);
      if(mobile){
        const cdp=await context.newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[a]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[b]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await cdp.detach();
      }else{await page.mouse.move(a.x,a.y);await page.mouse.down();await page.mouse.move(b.x,b.y,{steps:6});await page.mouse.up();}
    }
    async function choose(index){await editor.locator('[data-tile=select][data-index="'+index+'"]').click();await act('fit');}
    await act('col');await drag(256,190,232,190);
    await act('undo');await act('redo');
    await act('splitY');await act('merge');
    const tiles=editor.locator('[data-tile=select]');
    const partner=await tiles.nth(1).getAttribute('data-index');await choose(+partner);await act('merge');
    assert.equal(await tiles.count(),2);
    await act('del');assert.equal(await editor.locator('[data-tile=apply]').isDisabled(),true);
    await act('fix');assert.equal(await editor.locator('[data-tile=apply]').isEnabled(),true);
    await act('reset');assert.equal(await tiles.count(),1);
    await act('splitX');await drag(256,190,230,190);
    await choose(0);await editor.locator('.te-mode').selectOption('interpolate');
    await choose(1);await editor.locator('.te-mode').selectOption('model');await editor.locator('.te-note').fill('保留纹理测试');
    await editor.locator('[data-act=scr-back]').click();
    await entry.click();await choose(1);assert.equal(await editor.locator('.te-note').inputValue(),'保留纹理测试');
    await act('plus');await act('fit');
    if(process.env.STUDIO_QA_OUTPUT){await fs.mkdir(process.env.STUDIO_QA_OUTPUT,{recursive:true});await page.screenshot({path:path.join(process.env.STUDIO_QA_OUTPUT,mobile?'mobile-layout.png':'desktop-layout.png')});}
    await act('apply');await page.waitForFunction(()=>document.querySelector('#cu-plan').textContent.includes('自定义'));
    const accepted=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/upscale'));
    await page.click('#gen');const res=await accepted,payload=res.request().postDataJSON();assert.equal(res.status(),200,await res.text());
    assert.deepEqual(payload.tile_layouts[0].tiles.map(t=>t.core),[[0,0,230,384],[230,0,512,384]]);
    const jid=(await res.json()).ids[0],job=async()=>await (await context.request.get(base+'/api/upscale/jobs/'+jid)).json();
    async function until(state){let j;for(let n=0;n<160;n++){j=await job();if(j.status===state)return j;await sleep(250);}throw Error('expected '+state+' got '+JSON.stringify({status:j.status,error:j.error}));}
    const failed=await until('failed');assert.deepEqual(failed.upscale_plan.calls,{images:1,reviews:1});
    await page.click('[data-act=tab][data-tab=queue]');
    await page.click('[data-act=qf][data-f=failed]');
    await page.locator('[data-act=bt]').first().click();
    if(mobile)await page.locator('#batches .batch.open [data-act=task-info]').first().click();
    await page.locator('.task-details-workspace [data-act=failure-job]').click();
    await page.locator('.fail-screen [data-act=tile-repair]').first().click();
    await editor.locator('[data-tool=patch]').click();await drag(180,100,300,225);
    const patch=await tiles.last().getAttribute('data-index');await choose(+patch);
    await editor.locator('.te-mode').selectOption('model');
    for(const name of ['本级输入','原始作品','模型输出拼图','仿射诊断','融合结果'])await editor.locator('.te-layer').selectOption({label:name});
    await act('plus');await act('fit');
    if(process.env.STUDIO_QA_OUTPUT)await page.screenshot({path:path.join(process.env.STUDIO_QA_OUTPUT,mobile?'mobile-repair.png':'desktop-repair.png')});
    const repaired=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/redraw'));
    await act('apply');const reply=await repaired;assert.equal(reply.status(),200,await reply.text());
    const receipt=await reply.json();assert.deepEqual(receipt.retained_tiles.sort((a,b)=>a-b),[0,1]);
    const finished=await until('succeeded');assert.deepEqual(finished.upscale_plan.calls,{images:2,reviews:2});
    assert.deepEqual(finished.upscale_plan.actual_size,[1024,768]);assert.deepEqual(errors,[]);
    const costs=[];
    for(const operation of ['overlap','split','merge']){
      await page.reload();await page.locator('#prompt,[data-act=tab][data-tab=queue]').first().waitFor();
      await page.click('[data-act=tab][data-tab=queue]');await page.click('[data-act=qf][data-f=done]');
      await page.locator('[data-act=bt]').first().click();
      if(mobile)await page.locator('#batches .batch.open [data-act=task-info]').first().click();
      await page.locator('.task-details-workspace [data-act=tile-repair]').first().click();
      await choose(1);
      if(operation==='overlap'){
        await editor.locator('[data-tool=context]').click();
        await drag(222,192,208,192);
      }else if(operation==='split'){await act('splitY');}
      else{await act('merge');await choose(3);await act('merge');}
      const submitted=page.waitForResponse(r=>r.url().endsWith('/redraw')&&r.request().method()==='POST');
      await act('apply');
      const response=await submitted;assert.equal(response.status(),200,await response.text());
      const data=await response.json();costs.push(data.expected_images);
      assert.ok(data.retained_tiles.includes(0)&&data.retained_tiles.includes(2));
      await until('succeeded');
    }
    assert.deepEqual(costs,[1,2,1]);assert.deepEqual(errors,[]);
    console.log(JSON.stringify({viewport:mobile?'390x844':'1440x900',input:[512,384],output:finished.upscale_plan.actual_size,firstPass:failed.upscale_plan.calls,repairRetained:receipt.retained_tiles,overlapSplitMerge:costs,totalCalls:(await job()).upscale_plan.calls,errors}));
  }catch(error){
    if(page){console.error('visible text:',(await page.locator('body').innerText()).slice(-2500));if(process.env.STUDIO_QA_OUTPUT){await fs.mkdir(process.env.STUDIO_QA_OUTPUT,{recursive:true});await page.screenshot({path:path.join(process.env.STUDIO_QA_OUTPUT,'last-error.png')});}}
    throw error;
  }finally{
    await browser?.close();
    if(server.exitCode===null){
      const closed=new Promise(resolve=>server.once('exit',resolve));
      try{await fetch(base+'/__tile_fixture_stop');}catch{}
      const timer=setTimeout(()=>server.kill(),4000);await closed;clearTimeout(timer);
    }
  }
}
(async()=>{for(const mobile of (process.argv.includes('--mobile')?[true]:process.argv.includes('--desktop')?[false]:[false,true]))await run(mobile);})().catch(e=>{console.error(e);process.exitCode=1;});
