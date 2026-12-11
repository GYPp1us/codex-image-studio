const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');

function fixture(uniform=false){
  let clock=0,task=0,media={matches:false,addEventListener(){}};
  const callbacks=new Map(),timers=new Map(),listeners={},draws=[],children=[];
  const imageData=(width,height)=>({width,height,data:new Uint8ClampedArray(width*height*4)});
  const source=imageData(240,216);
  for(let y=0;y<source.height;y++)for(let x=0;x<source.width;x++){
    const i=(y*source.width+x)*4;
    source.data[i]=uniform?81:x;source.data[i+1]=uniform?103:y;source.data[i+2]=uniform?127:40;source.data[i+3]=255;
  }
  const rect=(left,top,width,height)=>({left,top,width,height,right:left+width,bottom:top+height});
  const frame=rect(0,0,240,216);
  const style={overflowX:'visible',overflowY:'visible',visibility:'visible',outlineStyle:'none',borderTopLeftRadius:'20px',borderTopRightRadius:'20px',borderBottomRightRadius:'20px',borderBottomLeftRadius:'20px',getPropertyValue:name=>name==='--card-veil'?'rgba(240,245,243,0)':'240,245,243'};
  const root={dataset:{material:'glass',materialLayer:'page',cardWall:'preset'},style};
  const canvas={width:300,height:150,dataset:{},setAttribute(){},removeAttribute(n){if(n==='data-drawn')delete this.dataset.drawn;},
    getContext(){return {createImageData:imageData,putImageData(data){draws.push({width:data.width,height:data.height,data:data.data.slice()});}};}};
  const page={style,contains(el){return children.includes(el);}};
  const scene={append(el){el.parentElement=this;}};
  const app={style,contains:el=>el===page||children.includes(el),querySelector:sel=>sel==='#page'?page:sel==='.glass-scenes'?scene:null,getBoundingClientRect:()=>frame,append(el){el.parentElement=this;}};
  const a={style,x:15,y:20,w:170,h:100,dataset:{cardPlane:'work'},isConnected:true,parentElement:page,
    matches:sel=>sel==='[data-card-plane]',getBoundingClientRect(){return rect(this.x,this.y,this.w,this.h);}};
  const b={...a,y:145,h:62,dataset:{cardPlane:'item'}};children.push(a,b);page.parentElement=app;
  const context={document:{documentElement:root,hidden:false,createElement(){return canvas;},addEventListener(name,fn){listeners[name]=fn;}},
    addEventListener(name,fn){listeners[name]=fn;},devicePixelRatio:1,getComputedStyle:el=>el.style,performance:{now:()=>clock},
    matchMedia:()=>media,MutationObserver:class{observe(){}},
    requestAnimationFrame(fn){callbacks.set(++task,fn);return task;},
    setTimeout(fn,ms){timers.set(++task,{fn,end:clock+ms});return task;},clearTimeout(id){timers.delete(id);},
    StudioCardWallpaper:{source:()=>source}};
  vm.runInNewContext(readFileSync(require.resolve('../static/studio-card-rim.js'),'utf8'),context);
  const rim=context.StudioCardRim.create(app);
  function tick(ms=16){clock+=ms;for(const [id,t] of timers)if(t.end<=clock){timers.delete(id);t.fn();}
    const work=[...callbacks.values()];callbacks.clear();for(const fn of work)fn(clock);}
  return {canvas,scene,a,b,rim,draws,media,root,tick,listeners,callbacks,api:context.StudioCardRim};
}
const pix=(snap,x,y)=>[...snap.data.slice((y*snap.width+x)*4,(y*snap.width+x)*4+4)];

test('static bevel samples shifted coordinates in both axes near a rounded corner, not the centre',()=>{
  const f=fixture();f.rim.observe(f.a);f.rim.observe(f.b);f.tick();
  assert.equal(f.canvas.dataset.drawn,'idle');
  assert.equal(f.canvas.parentElement,f.scene,'rays are behind the card, not a patch on its surface');
  assert.equal(f.canvas.dataset.rimCount,'2');
  const paint=f.draws[0];
  // Synthetic wallpaper encodes source x and y directly into two colour channels.
  const at=pix(paint,23,28),top=pix(paint,75,24),core=pix(paint,75,75),outside=pix(paint,16,21);
  assert(at[3]===255&&at[0]>23+6&&at[1]>28+6,{at,top,core,outside});
  assert(top[3]===255&&top[1]>24+7);
  assert.equal(core[3],0);assert.equal(outside[3],0);
  assert(f.draws[0].width===240&&f.draws[0].height===216);
  assert.equal(f.callbacks.size,0,'there is no idle requestAnimationFrame loop');
});

test('repeated idle invalidation does not repaint; scrolling and presses do, opt-out releases the shared frame',()=>{
  const f=fixture();f.rim.observe(f.a);f.tick();
  const first=f.draws[0];
  for(let i=0;i<12;i++){f.listeners.resize();f.tick();}
  assert.equal(f.draws.length,1);
  f.a.y+=11;f.listeners.scroll();f.tick();
  const scrolled=f.draws.at(-1);assert.notDeepEqual(scrolled.data,first.data);assert(scrolled.width<first.width);
  f.tick(161);assert.equal(f.draws.at(-1).width,first.width);
  f.rim.pose({card:f.a,type:'stretch',u:.15,v:.3});f.tick();
  assert.equal(f.canvas.dataset.drawn,'stretch');assert.notDeepEqual(f.draws.at(-1).data,scrolled.data);
  f.rim.pose(null,0);f.tick();assert.equal(f.canvas.dataset.drawn,'idle');assert.equal(f.callbacks.size,0);
  f.media.matches=true;f.listeners.resize();f.tick();
  assert.equal(f.canvas.dataset.drawn,undefined);assert.equal(f.canvas.width,1);assert.equal(f.canvas.height,1);
  f.media.matches=false;delete f.root.dataset.cardWall;f.listeners.resize();f.tick();
  assert.equal(f.canvas.dataset.drawn,undefined);
});

test('wallpaper cover and non-uniform CSS radii remain aligned',()=>{
  const f=fixture(),crop=f.api.cover(480,820,{width:1280,height:1000});
  assert.equal(crop.y,0);assert(crop.x<0);
  assert.equal(crop.inverse,1000/820);
  assert.deepEqual(Array.from(f.api.radii([0,22,22,0],80,40)),[0,20,20,0]);
});


test('an opaque uniform source keeps its RGB and coverage in every fixed-geometry optical state',()=>{
  const f=fixture(true);f.rim.observe(f.a);f.tick();
  const base=f.draws[0].data;
  let full=0,aa=0,clear=0;
  for(let offset=0;offset<base.length;offset+=4){
    const coverage=base[offset+3];
    if(!coverage){clear++;continue;}
    if(coverage===255)full++;else aa++;
    assert.deepEqual(Array.from(base.slice(offset,offset+3)),[81,103,127],'rays only change coordinates');
  }
  assert(full>600&&aa>20&&clear>1000,'only edge coverage is fractional');
  for(const type of ['hover','action','blank','stretch']){
    f.rim.pose({card:f.a,type,u:.2,v:.1});f.tick();
    assert.deepEqual(f.draws.at(-1).data,base,'appearance over each source texel conserves transmission');
  }
});
