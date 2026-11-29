const {test}=require('node:test');
const assert=require('node:assert/strict');
const G=require('../static/tile-geometry.js');

test('one-click repair fills uncovered pixels and removes double ownership while preserving patch precedence',()=>{
  const size=[120,100],limit=5000;
  const input=[G.make(4,[0,0,90,80],size,20),G.make(9,[60,20,120,100],size,15),G.make(17,[44,34,57,48],size,4,true)];
  const before=G.inspect(input,size,limit);
  assert.ok(before.gaps.length && before.overlaps.length && before.unsafe.length);
  const fixed=G.fix(input,size,limit);
  assert.equal(G.inspect(fixed,size,limit).ok,true);
  assert.equal(new Set(fixed.map(t=>t.index)).size,fixed.length);
  assert.equal(fixed.at(-1).index,17);
  for(let x=0;x<size[0];x++)for(let y=0;y<size[1];y++)
    assert.equal(fixed.filter(t=>!t.patch && G.inside(t.core,x,y)).length,1);
});

test('dragging a seam clamps both owners, preserves context, and leaves independent patches fixed',()=>{
  const size=[100,84],tile=G.make(1,[0,0,100,84],size);
  const pair=G.split(tile,0,45,8,size);
  const patch=G.make(9,[40,18,62,37],size,4,true);
  const moved=G.moveLine([...pair,patch],0,45,110,size);
  assert.equal(moved[0].core[2],99);
  assert.equal(moved[1].core[0],99);
  assert.equal(moved[2],patch);
  assert.equal(G.inspect(moved,size,1000000).ok,true);
  assert.deepEqual(G.merge(moved[0],moved[1],size).core,tile.core);
  assert.equal(G.merge(moved[0],patch,size),null);
});

test('an empty layout is repairable and an interior tile with no context is rejected',()=>{
  const size=[64,48];
  assert.equal(G.inspect([],size,10000).ok,false);
  assert.equal(G.inspect(G.fix([],size,10000),size,10000).ok,true);
  const pair=G.split(G.make(0,[0,0,64,48],size),0,34,3,size);
  pair[0].box[2]=pair[0].core[2];
  assert.deepEqual(G.inspect(pair,size,20000).short,[0]);
  const repaired=G.fix(pair,size,20000);
  assert.ok(repaired[0].box[2]>repaired[0].core[2]);
  assert.equal(G.inspect(repaired,size,20000).ok,true);
});
