/* Launch the disposable fixture with Playwright installed separately. */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');
const path=require('node:path');

async function run(){
  const shotArgIdx=process.argv.indexOf('--screenshots');
  const shotDir=shotArgIdx>0?process.argv[shotArgIdx+1]:'';
  if(shotDir)fs.mkdirSync(shotDir,{recursive:true});
  const snap=async(page,name)=>{if(shotDir)await page.screenshot({path:path.join(shotDir,name+'.png')});};

  const port=Number(process.env.STUDIO_QA_PORT||18936),base='http://127.0.0.1:'+port;
  const fixture=spawn(process.env.STUDIO_QA_PYTHON||'python',['tests/library_browser_fixture.py','--port',String(port),'--channels'],{cwd:path.join(__dirname,'..'),windowsHide:true,stdio:['ignore','ignore','inherit']});
  let browser;
  try{
    for(let i=0;i<160;i++){
      if(fixture.exitCode!==null)throw new Error('Fixture stopped '+fixture.exitCode);
      try{if((await fetch(base+'/api/health')).ok)break;}catch{}
      await new Promise(resolve=>setTimeout(resolve,125));
    }
    browser=await chromium.launch({channel:'chrome'});
    for(const [width,height] of [[1360,850],[390,844]]){
      const tag=width>=600?'desktop':'mobile';
      const context=await browser.newContext({viewport:{width,height},deviceScaleFactor:1,isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
      try{
        await context.addCookies([{name:'studio_session',value:'fixture-local-session',url:base}]);
        const page=await context.newPage(),errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        page.setDefaultTimeout(12000);
        await page.goto(base);
        const openSettings=async()=>{await page.locator('#page [data-act=me]').click();await page.locator('.sheet [data-act=settings]').click();};
        await openSettings();
        // Verify cluttered settings-jumps nav and separate set-sub section are both gone
        assert.equal(await page.locator('.settings-jumps').count(),0);
        assert.equal(await page.locator('#set-sub').count(),0);
        // Create page must not show channel-card clutter on home
        await page.locator('.settings [data-act=channels-image]').click();
        const manager=page.locator('.channel-manager:visible');
        // Verify multi-account subscription creation is integrated inside the unified channel manager
        await manager.locator('[data-add="subscription"]').click();
        const subForm=page.locator('.channel-form').last();
        await subForm.locator('[name=name]').fill('备用订阅 '+width);
        await subForm.locator('[type=submit]').click();
        const connectSheet=page.locator('.sheet[aria-label="连接 ChatGPT 订阅"]');
        await connectSheet.waitFor();
        await connectSheet.locator('[data-act=sheet-close]').click();
        await connectSheet.waitFor({state:'detached'});
        await manager.getByText('备用订阅 '+width,{exact:true}).waitFor();
        const create=async(preset,name,{multiModel=false,inheritFrom=''}={})=>{
          await manager.locator(`[data-add="${preset}"]`).click();
          const form=page.locator('.channel-form').last();
          if(preset==='antigravity'){
            assert.equal(await form.locator('[name=base_url]').inputValue(),'');
            assert.equal(await form.locator('[name=model]').inputValue(),'');
          }
          await form.locator('[name=name]').fill(name);
          if(inheritFrom){
            await form.locator('[name=inherit_from]').selectOption(inheritFrom);
            await form.locator('[name=model]').fill('nano-banana-2');
          }else{
            await form.locator('[name=base_url]').fill('https://fixture.example/'+(preset==='antigravity'?'v1beta':'v1'));
            await form.locator('[name=model]').fill('test-image');
            await form.locator('[name=api_key]').fill('invalid-test-key');
            await form.locator('[data-channel-test]').first().click();
            await form.locator('[role=status][data-tone=failed]').waitFor();
            await form.locator('[name=api_key]').fill('fixture-provider-key');
            await form.locator('[data-channel-test]').first().click();
            await form.locator('[role=status][data-tone=ok]').waitFor();
            if(multiModel){
              // Select an additional model directly from the fetched catalog chips
              await form.locator('[data-catalog-toggle="saved-model"]').click();
              await snap(page,`${tag}-editor-sheet`);
            }
          }
          await form.locator('[data-channel-sample]').click();
          await form.getByText(/文本生图 128×128、带图编辑 128×128/).waitFor();
          await form.locator('[type=submit]').click();
          await manager.getByText(name,{exact:true}).waitFor();
        };
        const first='反重力 '+width,second='兼容 '+width,third='NanoBanana '+width;
        await create('antigravity',first);
        await create('compatible',second,{multiModel:true});
        const secondRow=manager.locator('.channel-item').filter({hasText:second});
        const secondId=await secondRow.locator('[data-edit]').getAttribute('data-edit');
        await create('chat_image',third,{inheritFrom:secondId});
        const row=manager.locator('.channel-item').filter({hasText:first});
        const ident=await row.locator('[data-edit]').getAttribute('data-edit');
        await row.locator('[data-default]').click();
        await row.locator('[data-default]:disabled').waitFor();
        await row.locator('[data-edit]').click();
        const form=page.locator('.channel-form').last();
        await form.locator('[name=model]').fill('saved-model');
        await form.locator('[type=submit]').click();
        await row.getByText(/saved-model/).waitFor();
        // Close manager sheet and screenshot redesigned Settings screen
        await page.locator('.sheet:visible [data-act=sheet-close]').last().click();
        await page.waitForTimeout(350);
        await snap(page,`${tag}-settings`);
        await page.reload();
        // Home page must stay clean with no #channel-slot / .channel-card clutter
        assert.equal(await page.locator('#channel-slot').count(),0);
        assert.equal(await page.locator('.channel-card').count(),0);
        // Switch default channel from Settings -> multi-model channel, verify compact summary in Params, then switch back
        await openSettings();
        await page.locator('.settings [data-channel-default="'+secondId+'"]').click();
        await page.locator('.settings [data-channel-default="'+secondId+'"]:disabled').waitFor();
        await page.locator('.settings [data-act=scr-back]').click();
        await page.waitForTimeout(300);
        if(width>=600){
          const inspector=page.locator('#landscape-parameters [data-image-params]');
          await inspector.waitFor();
          assert.equal(await inspector.locator('select').count(),0);
          assert.ok(await inspector.locator('.channel-summary-row').count()===1);
          await inspector.locator('[data-k="api_model"][data-v="saved-model"]').waitFor();
          assert.ok(await inspector.locator('[data-k="quality"]').count()>0);
          await inspector.locator('[data-k="api_model"][data-v="saved-model"]').click();
          await snap(page,`${tag}-create-multimodel`);
        }else{
          await page.locator('.gen-bar .sum').click();
          const sheet=page.locator('.sheet [data-image-params]');
          await sheet.waitFor();
          assert.ok(await sheet.locator('.channel-summary-row').count()===1);
          await sheet.locator('[data-k="api_model"][data-v="saved-model"]').click();
          await page.waitForTimeout(300);
          await snap(page,`${tag}-params-sheet`);
          await page.locator('.sheet:visible [data-act=sheet-close]').last().click();
          await page.waitForTimeout(300);
        }
        // Switch back to first channel via Settings and submit a real job
        await openSettings();
        await page.locator('.settings [data-channel-default="'+ident+'"]').click();
        await page.locator('.settings [data-channel-default="'+ident+'"]:disabled').waitFor();
        await page.locator('.settings [data-act=scr-back]').click();
        await page.waitForTimeout(300);
        await page.locator('#prompt').fill('蓝色瓷杯与柠檬');
        const response=page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/api/jobs');
        await page.locator('#gen').click();
        const submitted=await response;
        assert.equal(submitted.status(),200,await submitted.text());
        const jobId=(await submitted.json()).ids[0];
        const job=async()=>(await context.request.get(base+'/api/jobs/'+jobId)).json();
        assert.equal((await job()).options.generation.api.model,'saved-model');
        let delivered;
        for(let attempt=0;attempt<100;attempt++){
          delivered=await job();
          if(['failed','succeeded'].includes(delivered.status))break;
          await new Promise(resolve=>setTimeout(resolve,200));
        }
        assert.equal(delivered.status,'succeeded',JSON.stringify({status:delivered.status,error:delivered.error}));
        assert.equal(delivered.outputs[0].width,128);
        await openSettings();
        await page.locator('[data-act=portable-settings]').click();
        const downloaded=page.waitForEvent('download');await page.locator('[data-export]').click();
        const stream=await (await downloaded).createReadStream();const chunks=[];for await(const chunk of stream)chunks.push(chunk);
        const exported=JSON.parse(Buffer.concat(chunks));
        assert.equal(exported.format,'image-studio/preferences');
        assert.doesNotMatch(JSON.stringify(exported),/fixture-provider-key|fixture\.example/);
        exported.preferences.defaults.count=2;
        await page.locator('[data-import-file]').setInputFiles({name:'personal.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(exported))});
        await page.locator('[data-import]').click();
        await page.locator('.provider-sheet [role=status]').getByText('偏好和提示词已保存',{exact:true}).waitFor();
        await page.reload();await openSettings();
        await page.locator('.settings [data-act=channels-image]').click();
        for(const name of [first,second,third]){
          await manager.locator('.channel-item').filter({hasText:name}).locator('[data-remove]').click();
          await manager.locator('[data-confirm]').click();
          await manager.locator('.channel-item').filter({hasText:name}).waitFor({state:'detached'});
        }
        // Clean up the created secondary subscription account
        await manager.locator('.channel-item').filter({hasText:'备用订阅 '+width}).locator('[data-sub-edit]').click();
        const delSub=page.locator('.channel-form [data-sub-act="delete"]').last();
        await delSub.click();
        await delSub.click();
        await manager.locator('.channel-item').filter({hasText:'备用订阅 '+width}).waitFor({state:'detached'});
        assert.equal((await job()).options.generation.api.name,first);
        assert.deepEqual(errors,[]);
        console.log(JSON.stringify({viewport:[width,height],created:3,failedProbes:2,passedProbes:2,verifiedImages:6,job:jobId,publishedPixels:delivered.outputs[0].width,roundTripPreferences:true,frozenAfterDeletion:true,pageErrors:errors}));
      }finally{await context.close();}
    }
  }finally{
    if(browser)await browser.close();
    if(fixture.exitCode===null){const closed=once(fixture,'exit');try{await fetch(base+'/__provider_fixture_stop');}catch{}const stop=setTimeout(()=>fixture.kill(),3000);await closed;clearTimeout(stop);}
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
