// The folder endpoint returns ranked IDs; /api/collections returns full asset objects.
// Sentinel second/third URLs distinguish accidental (even visually hidden) thumbnail loads.
const assert=require('node:assert/strict');
const folders=[
  {id:'album',name:'普通目录',child_count:1,image_count:17,covers:['cover-first','cover-never-2','cover-never-3']},
  {id:'template',name:'模板目录',template_id:'preset',image_count:9,covers:['cover-broken','cover-never-4']},
  {id:'empty',name:'空模板',template_id:'empty',image_count:0,covers:[]}
];
const sub={id:'child',parent_id:'album',name:'子目录',image_count:0,covers:[]};
const asset=id=>({id,thumbnail:'/media/'+id+'?thumbnail=1'});
module.exports=async function covers(page,base){
  const requests=[];
  async function routeMedia(target){
    await target.route('**/media/cover-*',r=>{
      const url=new URL(r.request().url());requests.push(url.pathname+url.search);
      assert.equal(url.search,'?thumbnail=1');
      return url.pathname==='/media/cover-first'
        ?r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="green"/></svg>'})
        :r.fulfill({status:404,body:''});
    });
  }
  await routeMedia(page);
  await page.route('**/api/library?*',r=>{
    const q=new URL(r.request().url()).searchParams,id=q.get('folder');
    const path=id==='album'?[folders[0]]:[],items=id==='album'?[sub]:id?[]:folders;
    return r.fulfill({json:q.get('part')==='folders'?{path,folders:items,folder_total:items.length}:{path,assets:[],asset_total:0}});
  });
  async function check(target,selector,art,empty,sentinel='img'){
    const cards=target.locator(selector),first=cards.nth(0),broken=cards.nth(1);
    await first.locator(sentinel).evaluate(img=>img.decode());
    // Wait for the genuine 404 and capture handler, not a synthetic bubbling event.
    await broken.locator(sentinel).waitFor({state:'detached'});
    assert.equal(await first.locator(sentinel).count(),1);
    assert.equal(await first.locator(sentinel).getAttribute('src'),'/media/cover-first?thumbnail=1');
    assert.equal(await first.locator(sentinel).getAttribute('alt'),'');
    if(art)assert.equal(await first.locator(art).evaluate(e=>getComputedStyle(e).visibility),'hidden');
    assert.ok(await broken.locator(empty).isVisible(),'broken first thumbnail leaves a visible glyph');
    return first;
  }
  await page.locator('[data-act=tab][data-tab=works]').click();
  const dir=await check(page,'#colls .dir-card',null,'.dir-card-mark');
  assert.equal(await page.locator('#colls .dir-card').nth(2).locator('img').count(),0);
  await dir.press('Enter');await page.locator('#colls [data-id="child"]').waitFor();
  await page.locator('[data-dir="up"]').click();await page.locator('#colls [data-id="album"]').waitFor();

  await page.evaluate(()=>StudioService.pickerSheet({single:true}));
  const pick=await check(page,'#pk-folder-cards .pk-folder-card','.pk-folder-cover svg','.pk-folder-cover svg');
  assert.equal(await page.locator('#pk-folder-cards img').count(),1);
  assert.match(await pick.textContent(),/普通目录.*17 张/s);
  await pick.press('Enter');await page.locator('#pk-folder-cards [data-id="child"]').waitFor();
  await page.evaluate(()=>back());

  // The compatibility view is reachable when the folder module is absent.
  await page.route(/\/static\/studio-folder(?:s|-actions)\.js(?:\?|$)/,r=>r.fulfill({contentType:'text/javascript',body:''}));
  await page.route('**/api/collections?*',r=>r.fulfill({json:{items:folders.map(f=>({...f,covers:f.covers.map(asset)})),total:3}}));
  await page.goto(base+'/static/index.html');await page.locator('#prompt').waitFor();
  await page.locator('[data-act=tab][data-tab=works]').click();
  await check(page,'#colls .coll','.cover svg','.cover svg');
  assert.equal(await page.locator('#colls img').count(),1);

  // Retired shell kept in static/app.js; its source and CSS run in their own globals.
  const old=await page.context().newPage();const oldErrors=[];old.on('pageerror',e=>oldErrors.push(e.message));
  try{
    await routeMedia(old);
    await old.addInitScript(()=>{window.StudioWorkspace={workStatus:()=>''};window.StudioLayers={reset(){}};window.StudioImages={clear:async()=>{}};});
    await old.route('**/api/auth/state',r=>r.fulfill({json:{initialized:true,authenticated:false}}));
    await old.route('**/__cover_legacy',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><link rel="stylesheet" href="/static/compact.css"><div id="app"></div><div id="recent-gallery"></div><div id="gallery-heading"></div><dialog id="modal"></dialog><script src="/static/dom.js"></script><script src="/static/app.js"></script>'}));
    await old.goto(base+'/__cover_legacy');await old.locator('#auth-form').waitFor();
    await old.evaluate(items=>{
      S.collections=items;S.collectionTotal=items.length;renderRecent();
    },folders.map(f=>({...f,kind:f.template_id?'template':'request',covers:f.covers.map(asset)})));
    await check(old,'.collection-open','.stack-empty','.stack-empty');
    assert.equal(await old.locator('.collection-open img').count(),1);assert.deepEqual(oldErrors,[]);
  }finally{await old.close();}
  assert.ok(requests.includes('/media/cover-broken?thumbnail=1'));
  assert.ok(!requests.some(url=>url.includes('never')),requests.join(', '));
};
