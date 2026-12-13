/* Standalone Playwright regression; uses the real app and disposable local fixture.
   node tests/portrait-choices-browser.cjs (STUDIO_QA_PYTHON and STUDIO_QA_CHROMIUM optional). */
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.join(__dirname, '..');
const port = Number(process.env.STUDIO_QA_PORT || 18967);
const base = 'http://127.0.0.1:' + port;
const longName = 'release-series-architecture-image-2026-very-long-model-模型混合名称-2026';
const cases = {single:['high'], four:['low','medium','high','max'], subscription:['auto','low','medium','high','xhigh','max']};

async function check(browser, width, height, variant) {
  const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:width===480?3:1,isMobile:true, hasTouch:true, reducedMotion:'reduce', serviceWorkers:'block'});
  try {
    await context.addCookies([{name:'studio_session',value:'fixture-local-session',url:base}]);
    await context.route('**/*', async route => {
      const request=route.request(), url=new URL(request.url());
      if (url.origin !== base || !['GET','HEAD','OPTIONS'].includes(request.method())) return route.abort();
      if (!['/api/workspace/bootstrap','/api/settings'].includes(url.pathname)) return route.continue();
      const response=await route.fetch(), json=await response.json();
      const settings = json.settings || json;
      if (variant !== 'subscription') {
        const profile = {id:'portrait-test',kind:'image',active:true,configured:true,name:'测试图片渠道',protocol:'images',model:'A',models:['A',longName],send_quality:true,capabilities:{qualities:cases[variant],
          ratios:['auto','1:1','3:2','2:3','16:9','9:16'],sizes:['auto','1k','2k','4k'],edit:true,max_references:8}};
        settings.provider_profiles=[profile];
        settings.image_backend={...settings.image_backend,source:'api',profile_id:profile.id,api_model:profile.model};
      }
      return route.fulfill({response,json});
    });
    const page=await context.newPage(), errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.goto(base+'/');
    await page.locator('.gen-bar [data-act=params]').tap();
    const group=page.locator('.param-sheet .opts:has(>button[data-k=quality])');
    await group.waitFor({timeout:5000});
    assert.equal(await page.locator("#toast").innerText(), "");
    const widths=await group.evaluate(el=>({
      group:el.offsetWidth, viewport:innerWidth, overflow:document.documentElement.scrollWidth-innerWidth,
      options:[...el.children].filter(n=>!n.hidden).map(n=>({v:n.dataset.v,w:n.offsetWidth,h:n.offsetHeight}))
    }));
    assert.deepEqual(widths.options.map(v=>v.v),cases[variant]);
    assert.equal(widths.overflow,0);
    for(const choice of widths.options) {
      assert.ok(choice.w>=44 && choice.w<=88 && choice.h>=44,variant+' option '+JSON.stringify(choice));
    }
    assert.ok(widths.group <= widths.options.reduce((a,b)=>a+b.w+8,0)+8,'colored track must hug its controls: '+widths.group);
    const next=group.locator('button').first();
    await next.tap();
    assert.equal(await next.getAttribute('aria-pressed'),'true');
    if(variant !== 'subscription') {
      // Match the real control, not a duplicate hidden model in the desktop pane.
      const button=page.locator('.param-sheet button[data-k=api_model]').filter({hasText:longName});
      assert.equal(await button.count(),1);
      assert.equal(await button.evaluate(n=>n.scrollWidth<=n.clientWidth+1 && n.offsetWidth<=Math.min(innerWidth-30,305)),true);
      await button.focus();
      await button.press('Enter');
      assert.equal(await button.getAttribute('aria-pressed'),'true');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',width+'×'+height,variant,widths.group,widths.options.map(({w})=>w).join('/'));
    return widths;
  } finally { await context.close(); }
}

(async()=>{
  const server=spawn(process.env.STUDIO_QA_PYTHON||'python',['-B','tests/library_browser_fixture.py','--mobile','--port',String(port)],{cwd:root,stdio:['ignore','ignore','inherit']});
  let browser;
  try{
    let ready=false;
    for(let i=0;i<180;i++) {
      if(server.exitCode!==null)throw Error('fixture stopped: '+server.exitCode);
      try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}
      await new Promise(resolve=>setTimeout(resolve,125));
    }
    assert.ok(ready,'fixture ready');
    browser=await chromium.launch(process.env.STUDIO_QA_CHROMIUM ? {executablePath:process.env.STUDIO_QA_CHROMIUM,args:['--no-proxy-server']} : {channel:'chrome'});
    for(const [width,height] of [[320,700],[390,844],[480,820],[600,960],[768,1024],[850,1100],[1024,1300]]) {
      for(const variant of Object.keys(cases)) await check(browser,width,height,variant);
    }
  }finally{
    try{await browser?.close();}finally{server.kill();}
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
