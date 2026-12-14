/* Optical Glass 1.0 · Declarative optical backing. All text, icons and actions belong to the host. */
(function () {
  'use strict';
  const instances = new WeakMap();
  const groupSelector = '[data-glass-group],[data-surface="glass-lens"]';
  const cardSelector = '[data-surface="glass-card"]';
  const sheetSelector = '[data-surface="glass-sheet"]';
  const surfaceSelector = [cardSelector, groupSelector, sheetSelector].join(',');
  const itemSelector = '[data-glass-item],button,a[href],[role="button"],[role="tab"],[role="radio"],[role="option"]';
  const selected = '[aria-selected="true"],[aria-pressed="true"],[aria-checked="true"],[aria-current]:not([aria-current="false"]),[data-selected]:not([data-selected="false"])';
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const mix = (a, b, t) => a.map((v, i) => Math.round(v * (1 - t) + b[i] * t));
  const ink = [0, 0, 0], paper = [255, 255, 255];
  const css = rgb => 'rgb(' + rgb.join(',') + ')';
  const luminance = rgb => rgb.reduce((total, c, i) => {
    const v = c / 255;
    const linear = v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    return total + linear * [.2126, .7152, .0722][i];
  }, 0);

  // Adjust the user's color along its line to black/white, never substitute a brand hue.
  function colors(accent, dark) {
    const tone = dark ? paper : ink;
    const mono = v => [v, v, v];
    const neutral = (v, amount = .025) => mix(mono(v), accent, amount);
    let active = mix(accent, tone, dark ? .34 : .10);
    for (let i = 0; i < 28 && (dark ? luminance(active) < .57 : luminance(active) > .108); i++) {
      active = mix(active, tone, .075);
    }
    const base = dark ? [24,25,27] : [243,244,245];
    const face = dark ? neutral(35) : neutral(255,.01);
    const wash = mix(face, active, dark ? .115 : .107);
    return {base, face, active, wash, accent, on: dark ? mono(18) : paper,
      focus: mix(active, tone, .09), ink: neutral(dark ? 244 : 30), muted: neutral(dark ? 193 : 84,.05),
      rail: neutral(dark ? 43 : 240,.035), line: neutral(dark ? 70 : 220,.045)};
  }

  const vertex = `
    attribute vec2 xy;
    uniform vec4 box, view;
    varying vec2 world;
    void main() {
      world = box.xy + xy * box.zw;
      vec2 ndc = (world - view.xy) / view.zw * 2.0 - 1.0;
      gl_Position = vec4(ndc.x, -ndc.y, 0., 1.);
    }
  `;
  const fragment = `
    precision highp float;
    varying vec2 world;
    uniform vec4 box, optic, light, axis;
    uniform vec2 screen, guide, touch;
    uniform vec3 base, accent, wash;
    uniform float dark, pixel;
    // optic = kind, radius, hover, pressure; kinds: 0 field, 1 card, 2 rail, 3 lens, 4 sheet.
    // light = direction.xy, strength, transverse radius. axis = origin.xy, observer tilt.xy.
    
    float peak(float x) { return exp(-.5*x*x); }
    float density(vec2 p) {
      vec2 q = p / screen - axis.xy;
      float beam = dot(q, vec2(light.y,-light.x)) / light.w;
      float depth = dot(q, light.xy);
      float mainBeam = exp(-1.85*beam*beam - 1.12*depth*depth);
      vec2 air = q*vec2(.84,.76);
      return (0.865*mainBeam + 0.135*exp(-dot(air,air))) * light.z;
    }
    vec3 field(vec2 p) {
      vec3 radiance = mix(vec3(1.), accent, .045);
      float power = mix(.0295,.035,dark);
      return base + power * radiance * density(p);
    }
    vec3 normalAt(vec2 outward, float u, float compression) {
      float slope = 2.15 * pow(max(0., 1.-clamp(u,0.,1.)),1.4);
      return normalize(vec3(outward * slope * (1.0-.17*compression), 1.));
    }
    vec2 ray(vec3 v, vec3 n) {
      vec3 t = refract(v, n, 1./1.47);
      return t.xy / max(.25,-t.z);
    }
    void main() {
      float kind=optic.x;
      if (kind < .5) {
        gl_FragColor = vec4(field(world),1.);
        return;
      }
      vec2 halfSize=box.zw*.5;
      vec2 local=world-box.xy-halfSize;
      float r=min(optic.y,min(halfSize.x,halfSize.y));
      vec2 d=abs(local)-halfSize+r;
      vec2 corner=max(d,vec2(0.));
      float len=length(corner);
      float depth=r-len-min(max(d.x,d.y),0.);
      float cover=smoothstep(-.55*pixel,.55*pixel,depth);
      if(cover <= .001) discard;
      bool rail=kind>1.5 && kind<2.5;
      bool lens=kind>2.5 && kind<3.5;
      bool sheet=kind>3.5;
      float bevel=min(min(halfSize.x,halfSize.y)*.55, sheet ? 15. : lens ? 7.5 : rail ? 5. : 8.);
      float u=clamp(depth/bevel,0.,1.);
      float edge=1.-smoothstep(.52,1.,u);
      vec3 surface=field(world);
      vec3 body=mix(mix(surface,vec3(1.),.47),surface+vec3(.041,.041,.046),dark);
      if(rail) body=mix(surface,base-mix(.026,-.052,dark),.73);
      if(lens) body=mix(wash,surface,.09);
      // Only a change of coverage can change alpha. Refraction has no opacity control.
      float alpha=cover*(sheet ? edge : 1.);
      if(edge<=.0001) {
        gl_FragColor=vec4(body*alpha,alpha);
        return;
      }
      vec2 n=sign(local)*(len>.0001 ? corner/len : (d.x>d.y ? vec2(1.,0.) : vec2(0.,1.)));
      vec2 delta=(touch.xy-world)/max(vec2(74.),halfSize);
      float contact=exp(-1.8*dot(delta,delta));
      float press=optic.w*(.26+.74*contact);
      vec3 V=normalize(vec3(axis.zw + .048*optic.z*delta, -1.));
      vec3 N=normalAt(n,u,press);
      vec2 T=ray(V,N);
      float thickness=bevel*(1.60-.21*press);
      vec2 q=world+T*thickness;
      // Per-channel offsets measured in CSS px. Total R-to-B span never exceeds 1.16.
      vec2 spread=.58*n*edge*clamp(length(T)*2.,0.,1.);
      vec3 refracted=vec3(field(q+spread).r,field(q).g,field(q-spread).b);
      float cosI=clamp(dot(-V,N),0.,1.);
      float F=.0362+.9638*pow(1.-cosI,5.);
      float incidence=dot(n,-light.xy);
      float brightness=clamp(.21+.79*incidence+.12*optic.z*contact,0.,1.);
      // First derivative of the refracted ray footprint along the curved profile.
      // One-sided sample of the local optical Jacobian; cap singularities to a soft caustic.
      vec2 T2=ray(V,normalAt(n,u+.034,press));
      float J=abs(1.-dot(T2-T,n)*(thickness/bevel)/.034);
      float focus=1./(1.+940.*J*J);
      float arrive=density(q);
      float gather=(.34*light.z+.66*arrive)*brightness*(1.+.60*press);
      float whiteLine=peak((depth-1.0)/max(.42,.43*pixel));
      float returnLine=peak((depth-2.25)/1.22);
      float shine=(whiteLine*(.047+.21*F)+.053*focus+.001*edge)*gather;
      float back=(1.-brightness)*(.013+.075*returnLine+.011*edge);
      vec3 tint=mix(vec3(1.),accent,.045);
      vec3 col=body+(refracted-surface)*.91;
      if(dark>.5) {
        col+=tint*((.095+.53*F)*whiteLine*(.58+gather)+focus*gather*.087+.022*arrive)-back*.44;
      } else {
        col+=tint*shine-back+F*.019-.019*brightness*returnLine;
      }
      if(rail || lens) {
        bool vertical=box.z>box.w ? false : true;
        float across=vertical ? world.y-guide.y : world.x-guide.x;
        float side=vertical ? n.x : n.y;
        float sigma=clamp(max(box.z,box.w)*.107,15.,52.);
        // Upper and returning arcs share the same projected coordinate, including the end caps.
        float guideLight=peak(across/sigma)*(.42-.27*side)*whiteLine;
        vec3 glow=mix(accent,vec3(1.),dark>.5 ? .31 : .66);
        col+=guideLight*light.z*(dark>.5 ? glow*.27 : (glow-.74)*.43);
      }
      gl_FragColor=vec4(clamp(mix(body,col,edge),0.,1.)*alpha,alpha);
    }
  `;

  function makePipeline(gl, modern) {
    function compile(type, source) {
      const shader = gl.createShader(type);
      if (modern) {
        source = '#version 300 es\n' + (type === gl.VERTEX_SHADER
          ? source.replace('attribute ', 'in ').replace('varying ', 'out ')
          : source.replace('varying ', 'in ').replace('precision highp float;', 'precision highp float; out vec4 result;')
              .replace(/gl_FragColor/g, 'result'));
      }
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const reason = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw Error(reason || 'compile');
      }
      return shader;
    }
    const program = gl.createProgram();
    const shaders = [compile(gl.VERTEX_SHADER, vertex), compile(gl.FRAGMENT_SHADER, fragment)];
    for (const shader of shaders) { gl.attachShader(program, shader); gl.deleteShader(shader); }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) || 'link');
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0, 1,0, 0,1, 1,1]), gl.STATIC_DRAW);
    const xy = gl.getAttribLocation(program, 'xy');
    gl.enableVertexAttribArray(xy);
    gl.vertexAttribPointer(xy, 2, gl.FLOAT, false, 0, 0);
    const uniform = {};
    for (const key of 'box view optic light touch axis screen guide base accent wash dark pixel'.split(' ')) {
      uniform[key] = gl.getUniformLocation(program, key);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DITHER);
    return {uniform, dispose() { gl.deleteBuffer(buffer); gl.deleteProgram(program); }};
  }

  const poseFields = ['x','y','w','h','lift'];
  function spring(pose) {
    return {value: {...pose}, speed: {x:0, y:0, w:0, h:0, lift:0}};
  }
  function advance(model, target, seconds) {
    // Preserve IS's bounded spring integrator, including a continuous velocity on retarget.
    const rate = 21, damping = 1.74 * rate;
    const steps = Math.max(1, Math.ceil(seconds / .0075)), dt = seconds / steps;
    const {value, speed} = model;
    for (let i = 0; i < steps; i++) for (const key of poseFields) {
      speed[key] += (rate*rate*(target[key]-value[key]) - damping*speed[key]) * dt;
      value[key] += speed[key] * dt;
    }
    const atRest = poseFields.every(key => Math.abs(target[key]-value[key]) < (key === 'lift' ? .004 : .12)
      && Math.abs(speed[key]) < (key === 'lift' ? .028 : .8));
    if (atRest) {
      Object.assign(value, target);
      for (const key of poseFields) speed[key] = 0;
    }
    return !atRest;
  }

  function items(group) {
    return Array.from(group.querySelectorAll(itemSelector)).filter(el =>
      el.closest(groupSelector) === group && !el.parentElement.closest('[data-glass-item]') &&
      el.getClientRects().length && !el.closest('[hidden],[inert]'));
  }
  function usable(el) { return el && !el.matches(':disabled,[aria-disabled="true"]'); }
  function nearest(group, x, y) {
    let best = null, distance = Infinity;
    for (const el of items(group)) {
      if (!usable(el)) continue;
      const box = el.getBoundingClientRect();
      const d = Math.hypot(x - box.left - box.width/2, y - box.top - box.height/2);
      if (d < distance) { best = el; distance = d; }
    }
    return best;
  }
  function radiusOf(el, box) {
    const raw = getComputedStyle(el).borderTopLeftRadius;
    const half = Math.min(box.width, box.height)/2;
    return clamp(raw.endsWith('%') ? parseFloat(raw)*half/50 : parseFloat(raw)||0, 0, half);
  }
  function clippedBox(el, root, viewport, cache) {
    let left=viewport.x, top=viewport.y, right=left+viewport.width, bottom=top+viewport.height;
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
      if (!cache.has(p)) {
        const style=getComputedStyle(p), clipX=style.overflowX!=='visible', clipY=style.overflowY!=='visible';
        cache.set(p, clipX || clipY ? {x:clipX, y:clipY, box:p.getBoundingClientRect()} : null);
      }
      const clip=cache.get(p);
      if (!clip) continue;
      if (clip.x) { left=Math.max(left,clip.box.left); right=Math.min(right,clip.box.right); }
      if (clip.y) { top=Math.max(top,clip.box.top); bottom=Math.min(bottom,clip.box.bottom); }
    }
    return {left,top,right,bottom};
  }

  function mount(root, options = {}) {
    if (!root || root.nodeType !== 1) throw TypeError('mount expects an Element');
    if (instances.has(root)) return instances.get(root);
    const doc=root.ownerDocument, win=doc.defaultView;
    const canvas=doc.createElement('canvas');
    canvas.width=canvas.height=1;
    canvas.setAttribute('aria-hidden','true');
    canvas.setAttribute('data-mat-render','');
    const preferences = ['prefers-reduced-motion: reduce','prefers-reduced-transparency: reduce',
      'prefers-contrast: more','forced-colors: active'].map(q=>win.matchMedia('('+q+')'));
    const mobile = win.matchMedia('(pointer: coarse)').matches || /Android|iPad|iPhone|Mobile/.test(win.navigator.userAgent);
    const pixelBudget = Math.floor(clamp(Number(options.maxPixels)||Infinity, 1, mobile ? 1600000 : 3200000));
    const visibleLimit = Math.floor(clamp(Number(options.maxVisible)||16,1,24));
    const listeners=[], layers=[], surfaced=new Set(), visible=new Set(), painted=new Set();
    const models=new WeakMap(), appearance=new Map(), previousTone=root.getAttribute('data-mat-tone');
    const light={angle: 27, intensity: 1, radius: .43, parallax: .028};
    const pointer={x:0, y:0, u:0, v:0};
    let gl, pipeline, version, dark, palette, themeKey='', engine='', failure='', reason='';
    let frame=0, previous=0, queuedAt=0, lastDraw=0, inMotion=false, quality=0, overload=0, scroll=0, generation=0;
    let dead=false, hovered=null, pressed=null, gesture=null, blocked=null, layer=null, lost=false;
    let ready=false, needsScan=true, needsConfig=true, lossCount=0, lastLoss=-Infinity, limit=4096;
    let fence=null, skips=0, fenceTime=0;
    let scale=1, view, prefer='glass', layerDirty=true;
    const scales=[1,.58,.34], caps=[visibleLimit,Math.min(10,visibleLimit),Math.min(6,visibleLimit)];
    function listen(target, name, fn, options) {
      target.addEventListener(name,fn,options);
      listeners.push(()=>target.removeEventListener(name,fn,options));
    }
    function notify(type, data) {
      if (typeof options[type] === 'function') {
        try { options[type](data); } catch (error) { win.console.error('Optical Glass callback', error); }
      }
    }
    function setLight(values={}) {
      for (const [key, lo, hi] of [['angle',-180,180],['intensity',0,1.35],['radius',.14,.95],['parallax',0,.055]]) {
        if (values && Number.isFinite(values[key])) light[key]=clamp(values[key],lo,hi);
      }
      invalidate();
    }
    function syncPalette() {
      const style=win.getComputedStyle(root);
      const mode=style.getPropertyValue('--mat-mode').trim();
      const requested=root.getAttribute('data-material') || style.getPropertyValue('--mat-material').trim();
      prefer=requested==='solid' ? 'solid' : 'glass';
      const raw=style.getPropertyValue('--mat-accent').trim();
      const key=mode+'/'+raw;
      if (themeKey===key) return;
      themeKey=key; dark=mode==='dark';
      const short=/^#[0-9a-f]{3}$/i.test(raw);
      const full=short ? raw.slice(1).split('').map(v=>v+v).join('') : raw.slice(1);
      let rgb;
      if (/^#[0-9a-f]{6}$/i.test(raw) || short) rgb=full.match(/../g).map(v=>parseInt(v,16));
      else {
        const sample=doc.createElement('span');
        sample.hidden=true;
        sample.setAttribute('data-mat-sample','');
        sample.style.color='var(--mat-accent)';
        root.append(sample);
        const parsed=win.getComputedStyle(sample).color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        sample.remove();
        rgb=parsed ? parsed.slice(1).map(Number) : [104,107,114];
      }
      palette=colors(rgb,dark);
      root.dataset.matTone=dark?'dark':'light';
      for (const [key,value] of Object.entries(palette)) {
        if (key==='accent') continue;
        const token='--mat-'+key;
        if (!appearance.has(token)) appearance.set(token,[root.style.getPropertyValue(token),root.style.getPropertyPriority(token)]);
        root.style.setProperty(token,css(value));
      }
    }
    function open(el) {
      return root.contains(el) && !el.matches('[hidden],[inert],dialog:not([open]),[aria-hidden="true"]') &&
        el.getClientRects().length && win.getComputedStyle(el).visibility!=='hidden';
    }
    function syncLayer() {
      layerDirty=false;
      const all=Array.from(root.querySelectorAll(sheetSelector)).filter(open);
      for(let i=layers.length-1;i>=0;i--) if(!all.includes(layers[i])) layers.splice(i,1);
      for(const el of all) if(!layers.includes(el)) layers.push(el);
      const top=layers[layers.length-1]||null;
      if (layer===top) return;
      endGesture(true);
      pressed=hovered=null;
      layer=top;
      needsScan=true;
      for (const el of painted) delete el.dataset.matPainted;
      painted.clear();
      if (engine) (layer || root).append(canvas);
    }
    function setEngine(next, cause) {
      if (engine===next && cause===reason && ready) return;
      ready=true;
      engine=next;
      reason=cause;
      root.dataset.matEngine=engine || 'css';
      if (!engine) {
        if(frame) win.cancelAnimationFrame(frame);
        frame=previous=0;inMotion=false;
        canvas.remove();
        if(fence && !lost) { gl.deleteSync(fence); fence=null; }
        if (!lost && (canvas.width>1 || canvas.height>1)) canvas.width=canvas.height=1;
        for(const el of painted) delete el.dataset.matPainted;
        painted.clear();
        pressed=hovered=null;
        if (gesture) endGesture(true);
      } else {
        (layer || root).append(canvas);
        needsScan=true;
      }
      notify('onStatus',{engine:engine||'css',reason,quality,preference:prefer,lossCount});
    }
    function configure() {
      if(dead) return;
      needsConfig=false;
      syncPalette();
      const mq=preferences.find(q=>q.matches);
      const stop=prefer==='solid'?'solid':mq?mq.media:lost?'context-lost':failure;
      if (stop) { setEngine('',stop); return; }
      try {
        if (!gl) {
          const settings={alpha:true, antialias:false, depth:false, stencil:false,
            premultipliedAlpha:true, preserveDrawingBuffer:false, powerPreference:'low-power'};
          gl=canvas.getContext('webgl2',settings);
          version=gl?'webgl2':'webgl';
          if(!gl) gl=canvas.getContext('webgl',settings);
          if(!gl) { failure='unavailable'; setEngine('',failure); return; }
          const size=gl.getParameter(gl.MAX_VIEWPORT_DIMS);
          limit=Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),size[0],size[1],4096);
        }
        if(!pipeline) pipeline=makePipeline(gl,version==='webgl2');
        setEngine(version==='webgl2'?'webgl2':'webgl1','');
      } catch(error) {
        failure='initialization';
        notify('onError',String(error.message));
        setEngine('',failure);
      }
      invalidate();
    }
    function setMaterial(value) {
      if (dead) return;
      if (value!=='glass' && value!=='solid') throw TypeError('Material must be glass or solid');
      const wasSolid=prefer==='solid';
      root.dataset.material=value;
      if(wasSolid && value==='glass' && failure==='sustained-load') {
        quality=1; overload=0; failure='';
      }
      configure();
    }
    function invalidate() {
      if (dead || frame || doc.hidden || !engine) return;
      queuedAt=win.performance.now();
      frame=win.requestAnimationFrame(paint);
    }
    function refresh() {
      if(dead) return;
      layerDirty=needsScan=true;
      syncLayer();
      configure();
    }
    const io=win.IntersectionObserver && new win.IntersectionObserver(entries=>{
      let changed=false;
      for(const entry of entries) if(surfaced.has(entry.target)) {
        if(entry.isIntersecting===visible.has(entry.target)) continue;
        changed=true;
        if(entry.isIntersecting) visible.add(entry.target); else visible.delete(entry.target);
      }
      if(changed) invalidate();
    });
    const ro=win.ResizeObserver && new win.ResizeObserver(()=>{invalidate();});
    function discover() {
      const context=layer||root;
      const all=Array.from(context.querySelectorAll(surfaceSelector)).filter(el=>el.closest(sheetSelector)===layer);
      if(layer) all.unshift(layer);
      const next=new Set(all);
      for(const el of surfaced) if(!next.has(el)) {
        surfaced.delete(el);visible.delete(el);
        io?.unobserve(el); ro?.unobserve(el);
      }
      for(const el of all) if(!surfaced.has(el)) {
        surfaced.add(el);
        if(!io || el===layer || el.matches(groupSelector)) visible.add(el);
        io?.observe(el); ro?.observe(el);
      }
      needsScan=false;
    }
    function resize() {
      const box=layer?.getBoundingClientRect();
      view=box ? {x:box.left,y:box.top,width:box.width,height:box.height}
        : {x:0,y:0,width:win.innerWidth,height:win.innerHeight};
      const {width:w,height:h}=view;
      if(!w || !h) return false;
      scale=Math.min(win.devicePixelRatio||1,2,Math.sqrt(pixelBudget/(w*h)),limit/w,limit/h)*scales[quality];
      const width=Math.max(1,Math.floor(w*scale)),height=Math.max(1,Math.floor(h*scale));
      if(canvas.width!==width || canvas.height!==height) {
        // Shrink an axis first to avoid a transient landscape×portrait allocation.
        if(width<canvas.width) canvas.width=width;
        if(canvas.height!==height) canvas.height=height;
        if(canvas.width!==width) canvas.width=width;
      }
      const cw=w+'px',ch=h+'px';
      if(canvas.style.width!==cw) canvas.style.width=cw;
      if(canvas.style.height!==ch) canvas.style.height=ch;
      gl.viewport(0,0,width,height);
      return true;
    }
    function preparePass() {
      const U=pipeline.uniform, rad=light.angle*Math.PI/180;
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform4f(U.view,view.x,view.y,view.width,view.height);
      gl.uniform2f(U.screen,win.innerWidth,win.innerHeight);
      gl.uniform4f(U.light,Math.sin(rad),Math.cos(rad),light.intensity,light.radius);
      const sx=pointer.u*light.parallax, sy=pointer.v*light.parallax;
      gl.uniform4f(U.axis,.25+sx,.045+sy+.018*Math.sin(scroll/440),sx*1.6,sy*1.6);
      gl.uniform2f(U.touch,pointer.x,pointer.y);
      gl.uniform1f(U.pixel,1/scale); gl.uniform1f(U.dark,dark?1:0);
      for (const name of ['base','accent','wash']) gl.uniform3f(U[name],...palette[name].map(v=>v/255));
      if (!layer) {
        gl.uniform4f(U.box,view.x,view.y,view.width,view.height);
        gl.uniform4f(U.optic,0,0,0,0);
        gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
      }
      gl.enable(gl.SCISSOR_TEST);
    }
    function draw(box,kind,radius,over,down,guide) {
      const U=pipeline.uniform;
      gl.uniform4f(U.box,box.x,box.y,box.width,box.height);
      gl.uniform4f(U.optic,kind,radius,over?1:0,down?1:0);
      gl.uniform2f(U.guide,guide?.x||0,guide?.y||0);
      gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    }
    function setClip(clip) {
      const sx=canvas.width/view.width,sy=canvas.height/view.height;
      const x=Math.floor((clip.left-view.x)*sx), y=Math.floor((clip.top-view.y)*sy);
      const r=Math.ceil((clip.right-view.x)*sx), b=Math.ceil((clip.bottom-view.y)*sy);
      gl.scissor(x,canvas.height-b,Math.max(0,r-x),Math.max(0,b-y));
    }
    function lens(group,box,dt) {
      const current=Array.from(group.querySelectorAll(selected)).find(el=>el.matches(itemSelector) && el.closest(groupSelector)===group);
      if(!current || !current.getClientRects().length) return null;
      const target=gesture?.group===group ? gesture : null;
      const el=target?.drag ? nearest(group,target.x,target.y)||current : current;
      const hit=el.getBoundingClientRect();
      if(!hit.width || !hit.height) return null;
      const pose={x:hit.left-box.left+hit.width/2,y:hit.top-box.top+hit.height/2,w:hit.width,h:hit.height,lift:0};
      const vertical=group.dataset.glassGroup==='vertical' || (group.dataset.glassGroup!=='horizontal' && box.width<box.height);
      let model=models.get(group);
      if(!model) { model=spring(pose); models.set(group,model); }
      if(target) {
        pose.lift=1;
        const dx=vertical ? target.y-box.top : target.x-box.left;
        const extent=vertical?box.height:box.width;
        const axis=vertical?'y':'x', main=vertical?'h':'w', cross=vertical?'w':'h';
        const cap={firm:.015,soft:.05,fluid:.20}[group.dataset.elastic]||.05;
        const stretch=clamp(Math.abs(dx-model.value[axis])/65,0,1)*cap;
        pose[main]*=target.drag ? 1.045+stretch : .965;
        pose[cross]*=target.drag ? 1.04-stretch*.22 : .965;
        if(target.drag) pose[axis]=clamp(dx,pose[main]/2+1,extent-pose[main]/2-1);
      }
      const moving=advance(model,pose,dt);
      const v=model.value, cx=box.x+v.x,cy=box.y+v.y;
      const travel=Math.min(.09,Math.hypot(model.speed.x,model.speed.y)*.00007);
      const width=v.w*(1+(vertical?-.32:1)*travel);
      const height=v.h*(1+(vertical?1:-.32)*travel);
      const radius=radiusOf(el,hit)*Math.min(width/hit.width,height/hit.height);
      return {box:{x:cx-width/2,y:cy-height/2,width,height},center:{x:cx,y:cy},radius,moving};
    }
    function paint(time) {
      frame=0;
      if(!engine || dead || doc.hidden) return;
      const start=win.performance.now();
      // One in-flight GPU submission. Never wait synchronously for queued frames or a resize.
      if(fence) {
        const status=gl.clientWaitSync(fence,0,0);
        if(status===gl.TIMEOUT_EXPIRED) {
          skips++;
          // Debt begins at the first observed stall. Time spent idle since the last submission is free.
          if(!fenceTime) fenceTime=start;
          if(start-fenceTime<1500) {
            if((start-fenceTime>225 || (start-fenceTime>95 && overload>=3)) && quality<2) {
              quality=2;
              notify('onStatus',{engine,quality,reason:'load',preference:prefer,lossCount});
            }
            if(start-fenceTime>95 && painted.size) {
              canvas.hidden=true;
              for(const el of painted) delete el.dataset.matPainted;
              painted.clear();
            }
            invalidate(); return;
          }
          failure='stalled';
          setEngine('',failure);
          return;
        }
        gl.deleteSync(fence); fence=null;
      }
      if(canvas.hidden) canvas.hidden=false;
      const interval=previous?time-previous:0;
      const dt=inMotion && interval ? clamp(interval*.001,.002,.55) : 1/60;
      previous=time;
      if(layerDirty) syncLayer();
      if(needsScan) discover();
      if(!resize()) return;
      preparePass();
      const clips=new Map(), next=new Set(), cards=[], tracks=[];
      let moving=false, groups=0;
      // The visible cap includes the work of measuring elements, not just draw calls.
      const candidates=Array.from(visible);
      candidates.sort((a,b)=>priority(b)-priority(a));
      function priority(el) { return el===layer ? 3 : el.matches(groupSelector)? 2 : el===pressed||el===hovered?1:0; }
      const max=caps[quality];
      let measured=0;
      for(const el of candidates) {
        if(measured>=max+4 || cards.length+tracks.length>=max) break;
        if(!el.isConnected || el.closest(sheetSelector)!==layer) continue;
        measured++;
        const box=el.getBoundingClientRect();
        if(!box.width || !box.height || getComputedStyle(el).visibility==='hidden') continue;
        const clip=clippedBox(el, layer||root,view,clips);
        if(box.right<=clip.left || box.bottom<=clip.top || box.left>=clip.right || box.top>=clip.bottom) continue;
        const info={el,box,clip,radius:radiusOf(el,box)};
        if(el.matches(groupSelector)) tracks.push(info); else cards.push(info);
      }
      // Reserve the navigation even when a long list fills the viewport, but paint it last.
      for (const {el,box,clip,radius} of [...cards,...tracks]) {
        const over=el===hovered,down=el===pressed;
        setClip(clip);
        if(el.matches(groupSelector)) {
          const value=lens(el,box,dt);
          if(!value) continue;
          groups++;
          moving=moving||value.moving;
          draw(box,2,radius,over,down,value.center);
          draw(value.box,3,value.radius,over,down,value.center);
        } else draw(box,el===layer?4:1,radius,over,down);
        next.add(el);
      }
      gl.disable(gl.SCISSOR_TEST);
      for(const el of painted) if(!next.has(el)) { delete el.dataset.matPainted; painted.delete(el); }
      for(const el of next) if(!painted.has(el)) { el.dataset.matPainted=''; painted.add(el); }
      if(version==='webgl2') {
        fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
        fenceTime=0;
        gl.flush();
      }
      const cost=win.performance.now()-start;
      if (options.onFrame) notify('onFrame',{index:++generation,ms:cost,interval,quality,measured,skips,
        visible:visible.size,painted:next.size,groups,layer:Boolean(layer),moving,
        width:canvas.width,height:canvas.height,scale,engine});
      // Track queue pressure across intermittent frame drops, not idle gaps between user actions.
      const elapsed=start-lastDraw;
      const continuing=inMotion || (queuedAt-lastDraw < 65 && elapsed<900);
      const lag=continuing ? elapsed : start-queuedAt;
      lastDraw=start; inMotion=moving;
      if(!continuing && elapsed>900) overload=0;
      const slow=cost>10 || lag>46;
      overload=slow ? overload+(lag>95 ? 2 : 1) : Math.max(0,overload-.55);
      if (overload>= [8,12,24][quality]) {
        overload=0;
        if(quality<2) {
          quality++; moving=true;
          notify('onStatus',{engine,quality,reason:'load',preference:prefer,lossCount});
        } else {
          failure='sustained-load';
          setEngine('',failure);
          return;
        }
      }
      if (moving) invalidate();

    }

    function endGesture(block=false) {
      if(!gesture) return;
      const {id,button,group}=gesture;
      gesture=null;
      if(block) blocked={id,group,until:win.performance.now()+650};
      try { if(button.hasPointerCapture(id)) button.releasePointerCapture(id); } catch {}
      pressed=null;
      invalidate();
    }
    function cancel() { endGesture(true); pressed=null; invalidate(); }
    function updatePointer(e) {
      pointer.x=e.clientX; pointer.y=e.clientY;
      pointer.u=clamp(2*pointer.x/win.innerWidth-1,-1,1);
      pointer.v=clamp(2*pointer.y/win.innerHeight-1,-1,1);
      const hit=e.target?.closest?.(surfaceSelector);
      hovered=hit && root.contains(hit) && hit.closest(sheetSelector)===layer ? hit : null;
    }
    function pointerDown(e) {
      if(!e.isPrimary) { cancel(); return; }
      if(e.button!==0 || !root.contains(e.target)) return;
      blocked=null;
      updatePointer(e);
      pressed=hovered;
      invalidate();
      const group=e.target.closest(groupSelector),button=e.target.closest('[data-glass-item]')||e.target.closest(itemSelector);
      if(!group || !usable(button) || !group.contains(button) || group.closest(sheetSelector)!==layer) return;
      const box=group.getBoundingClientRect();
      gesture={button,group,box,id:e.pointerId,x:e.clientX,y:e.clientY,
        startX:e.clientX,startY:e.clientY,vertical:group.dataset.glassGroup==='vertical' || (group.dataset.glassGroup!=='horizontal' && box.height>box.width),drag:false};
    }
    function pointerMove(e) {
      if(!e.isPrimary || (!gesture && !engine)) return;
      if(!gesture && layer && !layer.contains(e.target)) return;
      updatePointer(e);
      const g=gesture;
      if(g && e.pointerId===g.id) {
        const dx=Math.abs(e.clientX-g.startX),dy=Math.abs(e.clientY-g.startY);
        const along=g.vertical?dy:dx,across=g.vertical?dx:dy;
        if(!g.drag && across>8 && across>along*1.1) { cancel(); return; }
        if(!g.drag && along>7 && along>across*1.12) {
          g.drag=true;
          try { g.button.setPointerCapture(g.id); } catch {}
        }
        g.x=e.clientX; g.y=e.clientY;
      }
      invalidate();
    }
    function release(e) {
      if(!e.isPrimary) return;
      pressed=null;
      if (e.pointerType!=='mouse') hovered=null;
      invalidate();
      const g=gesture;
      if(!g || e.pointerId!==g.id) return;
      if(layerDirty) syncLayer();
      if(!gesture || !g.group.isConnected || g.group.closest(sheetSelector)!==layer) { cancel(); return; }
      const r=g.group.getBoundingClientRect();
      const hit=e.clientX>=r.left-10 && e.clientY>=r.top-12 && e.clientX<=r.right+10 && e.clientY<=r.bottom+12;
      const valid=hit && Math.abs(r.width-g.box.width)<.5 && Math.abs(r.height-g.box.height)<.5 &&
        !g.group.closest('[inert],[hidden]');
      // Release coordinates, not the last display frame, determine the single commit.
      const choice=valid && g.drag ? nearest(g.group,e.clientX,e.clientY) : null;
      endGesture(!valid || g.drag);
      if (usable(choice) && !choice.matches(selected)) {
        choice.focus({preventScroll:true});
        choice.click();
      }
    }
    function clickGuard(e) {
      if(!blocked || !e.isTrusted || !e.detail || !blocked.group.contains(e.target)) return;
      if(win.performance.now()<blocked.until) { e.preventDefault(); e.stopImmediatePropagation(); }
      blocked=null;
    }
    function key(e) {
      if(e.defaultPrevented)return;
      if(e.key==='Escape' && gesture) { e.preventDefault(); cancel(); return; }
      if(e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
      const group=e.target.closest?.(groupSelector);
      if(!group || !e.target.matches(itemSelector) || !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key)) return;
      const buttons=items(group).filter(usable);
      if(!buttons.length) return;
      const i=buttons.indexOf(e.target);
      if(i<0) return;
      const rtl=win.getComputedStyle(group).direction==='rtl';
      const delta={ArrowLeft:rtl?1:-1,ArrowRight:rtl?-1:1,ArrowUp:-1,ArrowDown:1}[e.key];
      const next=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+delta+buttons.length)%buttons.length;
      e.preventDefault();
      buttons[next].focus({preventScroll:true});
    }
    function scrolled(e) {
      if(layer && e.target!==layer && !layer.contains(e.target)) return;
      if(gesture && (e.target===doc || e.target.contains?.(gesture.group))) cancel();
      if(!engine) return;
      scroll=e.target===doc ? win.scrollY : e.target.scrollTop||0;
      hovered=pressed=null;
      invalidate();
    }
    function lostContext(e) {
      e.preventDefault();
      if(dead) return;
      lost=true;pipeline=null;fence=null;
      const now=win.performance.now();
      lossCount=now-lastLoss<30000 ? lossCount+1 : 1;
      lastLoss=now;
      if(lossCount>=2) failure='repeated-loss';
      setEngine('',failure || 'context-lost');
    }
    function restored() {
      if(dead) return;
      lost=false;
      if(!failure) quality=Math.max(quality,1);
      refresh();
    }
    function destroy() {
      if(dead) return;
      dead=true;
      endGesture();
      for (const off of listeners) off();
      mutations.disconnect();io?.disconnect();ro?.disconnect();
      if(frame) win.cancelAnimationFrame(frame);
      if(!lost) { if(fence) gl.deleteSync(fence); pipeline?.dispose(); gl?.getExtension('WEBGL_lose_context')?.loseContext(); }
      canvas.remove();
      for(const el of painted) delete el.dataset.matPainted;
      for(const [key,[value,priority]] of appearance) {
        if(!value) root.style.removeProperty(key); else root.style.setProperty(key,value,priority);
      }
      if(previousTone===null) delete root.dataset.matTone; else root.dataset.matTone=previousTone;
      delete root.dataset.matEngine;
      instances.delete(root);
    }

    const mutations=new win.MutationObserver(changes=>{
      let changed=false;
      for(const m of changes) {
        if(m.target===canvas) continue;
        if(m.type==='childList') {
          const nodes=[...m.addedNodes,...m.removedNodes];
          if(nodes.every(el=>el===canvas || el.nodeType===3 || el.hasAttribute?.('data-mat-sample'))) continue;
          if(nodes.some(el=>el.nodeType===1 && (el.matches(surfaceSelector)||el.querySelector(surfaceSelector)))) {
            needsScan=true;layerDirty=true;
          }
        } else if(m.target===root) {
          needsConfig=true;
        } else if(['open','hidden','aria-hidden','inert','data-surface','data-glass-group'].includes(m.attributeName)) {
          layerDirty=true;
          needsScan=true;
        }
        if(!layer || layer.contains(m.target) || layerDirty || needsConfig) changed=true;
      }
      if(layerDirty) syncLayer();
      if(needsConfig) configure();
      if(changed) invalidate();
    });
    mutations.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['class','hidden','inert','open','aria-hidden',
      'aria-current','aria-pressed','aria-checked','aria-selected','data-selected','data-glass-group',
      'data-surface','data-material','data-mode','data-elastic','style','disabled']});
    for(const mq of preferences) {
      if(mq.addEventListener) listen(mq,'change',configure);
      else { mq.addListener(configure); listeners.push(()=>mq.removeListener(configure)); }
    }
    const passive={capture:true,passive:true};
    listen(canvas,'webglcontextlost',lostContext);
    listen(canvas,'webglcontextrestored',restored);
    listen(root,'pointerdown',pointerDown,passive);
    listen(win,'pointermove',pointerMove,passive);
    listen(win,'pointerup',release,passive);
    listen(win,'pointercancel',cancel,passive);
    listen(root,'lostpointercapture',e=>{
      // A touch that began on an SVG child implicitly captured that child. Moving ownership
      // to its button emits a bubbling loss on the old child; that is not gesture cancellation.
      if(gesture?.id===e.pointerId && !gesture.button.hasPointerCapture(e.pointerId)) cancel();
    },passive);
    listen(root,'click',clickGuard,true);
    listen(root,'keydown',key);
    listen(root,'toggle',()=>{layerDirty=true;syncLayer();invalidate();},true);
    listen(win,'scroll',scrolled,passive);
    listen(win,'blur',()=>{hovered=null;cancel();});
    listen(win,'resize',()=>{cancel();refresh();},{passive:true});
    if(win.visualViewport) listen(win.visualViewport,'resize',refresh,{passive:true});
    listen(doc,'visibilitychange',()=>{
      if(doc.hidden) { cancel(); if(frame) win.cancelAnimationFrame(frame); frame=previous=0; }
      else refresh();
    });
    listen(win,'pageshow',refresh);
    const api=Object.freeze({setMaterial,setLight,refresh,destroy});
    instances.set(root,api);
    if(options.material==='solid'||options.material==='glass') root.dataset.material=options.material;
    setLight(options.light);
    refresh();
    return api;
  }
  globalThis.OpticalGlass=Object.freeze({mount});
})();
