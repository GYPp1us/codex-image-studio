// Install Playwright separately. Uses only an isolated, paused loopback workbench.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');
const path = require('node:path');
const {chromium} = require('playwright');

const port = Number(process.env.STUDIO_QA_PORT || 18792);
const base = `http://127.0.0.1:${port}`;

async function exercise(browser) {
  const context = await browser.newContext({viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const visible = selector => page.locator(selector).first().waitFor();
    const click = selector => page.locator(selector).first().click();
    await page.goto(base);
    await visible('#login-form');
    assert.equal(await page.locator('[data-mat-engine]').count(), 0);
    assert.equal(await page.evaluate(() => typeof globalThis.OpticalGlass?.mount), 'function');
    await context.addCookies([{name:'studio_session',value:'fixture-local-session',url:base}]);
    await page.reload();
    await visible('#prompt-card');
    await visible('#app[data-mat-engine] #prompt-card[data-surface="glass-card"]');
    assert.equal(await page.locator('#app').getAttribute('data-mode'), 'gen');
    await page.emulateMedia({reducedMotion:'reduce'});
    await visible('#app[data-mat-engine=css]');
    let submissions = 0;
    await page.route(base+'/api/jobs', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      submissions++;
      return route.fulfill({status:503, json:{detail:'测试：请求未受理'}});
    });
    await page.locator('#prompt').fill('晨光下的海岸');
    await Promise.all([
      page.waitForResponse(r => r.url() === base+'/api/jobs' && r.request().method() === 'POST'),
      page.locator('#gen').tap()
    ]);
    assert.equal(submissions, 1);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await click('[data-act=me]');
    await visible('.sheet[data-surface=glass-sheet]');
    await click('[data-act=settings]');
    const notice = await page.request.get(base + await page.locator('#material-choice a').getAttribute('href'));
    assert.equal(notice.status(), 200);
    assert.match(await notice.text(), /GPL-2\.0-only/);
    await click('#material-choice [data-choice=solid]');
    await visible('#app[data-material=solid][data-mat-engine=css]');
    assert.equal(await page.locator('[data-mat-render]').count(), 0);
    await page.reload();
    await visible('#app[data-material=solid][data-mat-engine=css]');
    assert.equal(await page.locator('#prompt').inputValue(), '晨光下的海岸');
    await page.emulateMedia({reducedMotion:'reduce'});
    await click('[data-act=me]');
    await click('[data-act=settings]');
    await click('#material-choice [data-choice=glass]');
    await visible('#material-choice [data-choice=glass][aria-pressed=true]');
    assert.equal(await page.locator('#app').getAttribute('data-mat-engine'), 'css');
    assert.equal(await page.evaluate(() => localStorage.getItem('studio-material-v1')), 'glass');
    await page.emulateMedia({reducedMotion:'no-preference'});
    await visible('#app[data-material=glass]');
    await click('.settings [data-act=scr-back]');
    await click('#mode-seg [data-v=up]');
    await visible('#cu-card[data-surface=glass-card]');
    await click('#mode-seg [data-v=gen]');
    await visible('#prompt-card[data-surface=glass-card]');
    await click('[data-tab=works]');
    await visible('#works-seg[data-glass-group]');
    await click('#works-seg [data-v=references]');
    await visible('#works-seg [data-v=references][aria-pressed=true]');
    await page.setViewportSize({width:1280,height:800});
    await visible('#tabbar[data-glass-group=vertical]');
    await page.locator('[data-tab=works]').press('ArrowDown');
    await page.keyboard.press('Enter');
    await visible('#qseg[data-glass-group]');
    await click('#qseg [data-f=done]');
    await visible('#qseg [data-f=done][aria-pressed=true]');
    assert.ok(await page.locator('[data-mat-render]').count() <= 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

async function run() {
  const server = spawn(process.env.STUDIO_QA_PYTHON || 'python',
    ['tests/library_browser_fixture.py','--port',String(port),'--mobile'],
    {cwd:path.join(__dirname,'..'), windowsHide:true, stdio:['ignore','ignore','inherit']});
  let browser;
  try {
    for (let i=0; i<120; i++) {
      if (server.exitCode !== null) throw Error('fixture exited');
      if (await fetch(base+'/api/health').then(r => r.ok, () => false)) break;
      await pause(100);
    }
    browser = await chromium.launch();
    await exercise(browser);
    console.log('Optical Glass: authenticated workflow OK');
  } finally { await browser?.close(); server.kill(); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
