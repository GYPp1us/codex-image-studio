"use strict";
/**
 * Analytic Axia interface lens. The surfaces have a transparent background; DOM
 * text stays on the front plane. No snapshots of a user's workspace are taken.
 * Extracted from Glass Motion's glass.frag (1488855da2405be84a6c1e168c8a7b655aa7dd97cd085a72fa0ab3f7a6067443).
 */
(function expose(root,define) {
  const api=define();
  if(typeof module==="object" && module.exports)module.exports=api;
  else root.AxiaLens=api;
})(globalThis,()=>{
  const VERTEX=`#version 300 es
void main() {
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(p*2.-1.,0.,1.);
}`;
  const FRAGMENT=`#version 300 es
precision highp float;
precision highp int;
uniform vec4 raster;   // physical pixel size, inverse scale per axis
uniform vec4 a,b,c;    // xy centre, zw half extents, in CSS pixels
uniform vec4 shape;    // radius, left join, right join, split
uniform vec4 spot;     // pointer, flash, edge shift
uniform vec4 tint;
uniform float night;
out vec4 Frag;
float s(float x){return clamp(x,0.,1.);}
float sq(float x){return x*x;}
float fall(vec2 v){return exp(-dot(v,v));}
float unionSoft(float x,float y,float width) {
  float k=max(width,.001);
  float m=max(0.,k-abs(x-y));
  return min(x,y)-m*m*.25/k;
}
float boxD(vec2 p,vec4 rect,float r) {
  vec2 d=abs(p-rect.xy)-rect.zw+r;
  return length(max(d,0.))+min(max(d.x,d.y),0.)-r;
}
float disk(vec2 p,vec4 rect) {return length(p-rect.xy)-rect.z;}
float distanceToLens(vec2 p) {
  float front=boxD(p,c,shape.x);
  if(shape.w<.5)return front;
  float ab=unionSoft(disk(p,a),disk(p,b),shape.y);
  return unionSoft(ab,front,shape.z);
}
void main(){
  vec2 p=vec2(gl_FragCoord.x,raster.y-gl_FragCoord.y)*raster.zw;
  float d=distanceToLens(p);
  vec2 gradient=vec2(dFdx(d),-dFdy(d))/raster.zw;
  vec2 normal=gradient*inversesqrt(max(1.e-6,dot(gradient,gradient)));
  float aa=.67*max(raster.z,raster.w);
  float depth=max(-d,0.);
  float radius=max(1.,shape.x);
  float z=s(depth/radius);
  vec2 ray=p-normal*(.33*radius*pow(1.-z,3.5));
  vec2 w=clamp((ray-c.xy)/c.zw,vec2(-1.),vec2(1.));
  float drag=spot.w*.33;
  vec2 light=normalize(vec2(-.68-drag,-.8+drag));
  float phase=dot(normal,light);
  float hi=.02+.99*pow(max(phase,0.),1.53);
  float caustic=.10+.85*pow(max(-phase,0.),3.);
  float edge=exp(-depth/1.24);
  float peak=exp(-sq((depth-.8)/.73));
  float lip=exp(-sq((depth-1.92)/1.14));
  float lower=fall((w-vec2(-.19,.95))/vec2(.92,.45));
  float pool=fall((ray-spot.xy)/max(vec2(5.),c.zw*.89));
  vec3 color=mix(tint.rgb,vec3(.98,.99,1.),(.072+.052*sq(w.y))*(1.-.68*night));
  color+=.062*lower+.045*max(-w.y,.0);
  color-=lip*(.033+.038*night)*(.6+max(0.,-phase));
  color+=spot.z*(.033+.19*pool);
  color=mix(color,vec3(1.),s((.41*edge+.47*peak)*hi)*(1.-.39*night));
  color=mix(color,vec3(1.,.976,.91),s((.32*edge+.40*peak)*caustic)*(1.-.48*night));
  float coverage=1.-smoothstep(-aa,aa,d);
  float shadow=exp(-sq(max(.0,d-normal.y*1.6)/3.15))*(.086+.128*night);
  float widthTerm=.024+.21*pow(1.-z,4.);
  float alpha=coverage*s(tint.a+widthTerm);
  vec3 rgb=clamp(color,0.,1.)*alpha;
  // Premultiplied output is required for composition with the actual app.
  Frag=vec4(rgb,alpha+shadow*(1.-coverage));
}`;

  function resolution(width,height,dpr=1,budget=256000) {
    const w=Math.max(1,width),h=Math.max(1,height);
    const scale=Math.min(2.25,Math.max(1,dpr),Math.sqrt(budget/(w*h)),4096/Math.max(w,h));
    const x=Math.max(1,Math.floor(w*scale)),y=Math.max(1,Math.floor(h*scale));
    return {width:x,height:y,unitX:w/x,unitY:h/y};
  }
  function compile(gl,type,source) {
    const shader=gl.createShader(type);
    if(!shader)throw new Error("No shader available");
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS)){
      const message=gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(message||"Shader compilation failed");
    }
    return shader;
  }
  function programOf(gl) {
    const program=gl.createProgram();
    if(!program)throw new Error("No program available");
    let vs,fs;
    try{
      vs=compile(gl,gl.VERTEX_SHADER,VERTEX);
      fs=compile(gl,gl.FRAGMENT_SHADER,FRAGMENT);
      gl.attachShader(program,vs);gl.attachShader(program,fs);
      gl.linkProgram(program);
      if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(program));
      return program;
    }catch(error){
      gl.deleteProgram(program);throw error;
    }finally{
      if(vs)gl.deleteShader(vs);if(fs)gl.deleteShader(fs);
    }
  }
  function gpu(gl) {
    const program=programOf(gl);
    const loc=key=>gl.getUniformLocation(program,key);
    const u={a:loc('a'),b:loc('b'),c:loc('c'),shape:loc('shape'),tint:loc('tint'),
      raster:loc('raster'),spot:loc('spot'),night:loc('night')};
    const box=(location,b)=>gl.uniform4f(location,b[0],b[1],b[2],b[3]);
    return {
      paint(size,pose,material) {
        const {width,height,unitX,unitY}=size;
        const {main,boxes,joins,glow=0,warp=0}=pose;
        const [x,y]=pose.focus||main;
        gl.viewport(0,0,width,height);
        gl.useProgram(program);
        gl.uniform4f(u.raster,width,height,unitX,unitY);
        box(u.a,boxes[0]);box(u.b,boxes[1]||main);box(u.c,main);
        gl.uniform4f(u.shape,Math.min(main[2],main[3],main[4]),joins[0],joins[1],boxes.length===3?1:0);
        gl.uniform4f(u.spot,x,y,glow,warp);
        gl.uniform4f(u.tint,...material.tint);
        gl.uniform1f(u.night,material.dark?1:0);
        gl.drawArrays(gl.TRIANGLES,0,3);
      },
      dispose(){gl.deleteProgram(program);}
    };
  }
  function rounded(ctx,[x,y,w,h,r]) {
    const k=Math.min(r,w,h);
    ctx.moveTo(x-w+k,y-h);
    ctx.arcTo(x+w,y-h,x+w,y+h,k);
    ctx.arcTo(x+w,y+h,x-w,y+h,k);
    ctx.arcTo(x-w,y+h,x-w,y-h,k);
    ctx.arcTo(x-w,y-h,x+w,y-h,k);ctx.closePath();
  }
  // The low-power renderer uses the same zero-distance contour as the GLSL
  // shader, not three separately drawn pills. March only the small moving
  // lens bounds, never the framebuffer, with a fixed ceiling on sample work.
  function lensDistance(pose) {
    const [a,b]=pose.boxes,c=pose.main,r=Math.min(c[2],c[3],c[4]);
    const split=pose.boxes.length===3;
    const soft=(x,y,w)=>{
      const k=Math.max(.001,w),m=Math.max(0,k-Math.abs(x-y));return Math.min(x,y)-m*m*.25/k;
    };
    const d=(x,y)=>{
      const dx=Math.abs(x-c[0])-c[2]+r,dy=Math.abs(y-c[1])-c[3]+r;
      const front=Math.sqrt(Math.max(0,dx)**2+Math.max(0,dy)**2)+Math.min(Math.max(dx,dy),0)-r;
      if(!split)return front;
      const ad=Math.sqrt((x-a[0])**2+(y-a[1])**2)-a[2],bd=Math.sqrt((x-b[0])**2+(y-b[1])**2)-b[2];
      return soft(soft(ad,bd,pose.joins[0]),front,pose.joins[1]);
    };
    return d;
  }
  function contour(pose,{spacing=1.6,maxSamples=2560}={}){
    if(!pose?.boxes?.length||!pose.main)return [];
    const pad=2+(pose.joins||[0,0]).reduce((a,b)=>a+Math.max(0,b)*.25,0);
    const left=Math.min(...pose.boxes.map(v=>v[0]-v[2]))-pad,top=Math.min(...pose.boxes.map(v=>v[1]-v[3]))-pad;
    const w=Math.max(...pose.boxes.map(v=>v[0]+v[2]))+pad-left,h=Math.max(...pose.boxes.map(v=>v[1]+v[3]))+pad-top;
    if(![w,h,left,top,spacing,maxSamples].every(Number.isFinite)||w<=0||h<=0||spacing<=0)return [];
    maxSamples=Math.max(32,Math.min(16384,maxSamples));
    const step=Math.max(spacing,Math.sqrt(w*h/maxSamples),w/(maxSamples/4),h/(maxSamples/4));
    let nx=Math.max(2,Math.ceil(w/step)),ny=Math.max(2,Math.ceil(h/step));
    while((nx+1)*(ny+1)>maxSamples){if(nx>=ny&&nx>2)nx--;else if(ny>2)ny--;else break;}
    const sx=w/nx,sy=h/ny,stride=nx+1,vals=new Float32Array(stride*(ny+1)),distance=lensDistance(pose);
    for(let y=0,i=0;y<=ny;y++)for(let x=0;x<=nx;x++,i++)vals[i]=distance(left+x*sx,top+y*sy);
    const nodes=new Map();
    // IDs identify horizontal/vertical *edges*, so adjacent cells share the
    // very same intersection without rounding points or guessing nearest ends.
    function point(id){
      let node=nodes.get(id);if(node)return node;
      const i=id>>1,down=id&1,ia=i+(down?stride:1),t=vals[i]/(vals[i]-vals[ia]);
      node={x:left+((i%stride)+(down?0:t))*sx,y:top+(Math.floor(i/stride)+(down?t:0))*sy,links:[]};
      nodes.set(id,node);return node;
    }
    const connect=(a,b)=>{point(a).links.push(b);point(b).links.push(a)};
    for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
      const i=y*stride+x,a=vals[i]<0,b=vals[i+1]<0,c=vals[i+stride+1]<0,d=vals[i+stride]<0;
      if(a===b&&a===c&&a===d)continue;
      const n=2*i,e=2*(i+1)+1,s=2*(i+stride),ww=2*i+1;
      if(a!==b&&b!==c&&c!==d&&d!==a){
        const inside=distance(left+(x+.5)*sx,top+(y+.5)*sy)<0;
        if(inside===a){connect(n,e);connect(s,ww)}else{connect(n,ww);connect(e,s)}
      }else{
        let first=-1;
        for(const id of [a!==b?n:-1,b!==c?e:-1,c!==d?s:-1,d!==a?ww:-1]){
          if(id<0)continue;if(first<0)first=id;else{connect(first,id);break}
        }
      }
    }
    const visited=new Set(),paths=[];
    for(const [start] of nodes){
      if(visited.has(start))continue;
      let id=start,prev=-1;const path=[];
      while(!visited.has(id)){
        const node=nodes.get(id);if(!node||node.links.length!==2)break;
        visited.add(id);path.push([node.x,node.y]);
        const next=node.links[0]===prev?node.links[1]:node.links[0];prev=id;id=next;
      }
      if(id===start&&path.length>=3)paths.push(path);
    }
    return paths;
  }
  function flat(ctx) {
    let previous=null,paths=null;
    return {
      paint(size,pose,material) {
        const {width,height,unitX,unitY}=size;
        const [x,y,w,h]=pose.main;
        const [r,g,b,a]=material.tint;
        const rgb=[r,g,b].map(v=>Math.round(v*255)).join(',');
        ctx.setTransform(1,0,0,1,0,0);
        ctx.clearRect(0,0,width,height);
        ctx.setTransform(1/unitX,0,0,1/unitY,0,0);
        ctx.save();
        ctx.beginPath();
        if(pose.boxes.length===3){
          if(pose!==previous){paths=contour(pose);previous=pose;}
          if(paths.length)for(const path of paths){
            ctx.moveTo(...path[0]);for(let i=1;i<path.length;i++)ctx.lineTo(...path[i]);ctx.closePath();
          }
          else for(const box of pose.boxes)rounded(ctx,box);
        }else rounded(ctx,pose.main);
        ctx.fillStyle=`rgba(${rgb},${a})`;
        ctx.shadowColor='rgba(0,0,0,.16)';ctx.shadowOffsetY=1;ctx.shadowBlur=3;
        ctx.fill();ctx.shadowColor='transparent';
        ctx.clip();
        const gloss=ctx.createLinearGradient(x-w*.42,y-h,x+w*.42,y+h);
        gloss.addColorStop(0,material.dark?'rgba(255,255,255,.16)':'rgba(255,255,255,.58)');
        gloss.addColorStop(.44,'rgba(255,255,255,.04)');
        gloss.addColorStop(.75,'rgba(13,25,32,.037)');
        gloss.addColorStop(1,material.dark?'rgba(255,251,242,.12)':'rgba(255,251,242,.55)');
        ctx.fillStyle=gloss;ctx.fillRect(0,0,width*unitX,height*unitY);
        if(pose.glow>0){
          const [fx,fy]=pose.focus||pose.main;
          const pool=ctx.createRadialGradient(fx,fy,0,fx,fy,Math.max(w,h)*1.42);
          pool.addColorStop(0,`rgba(255,255,255,${.20*pose.glow})`);
          pool.addColorStop(1,'rgba(255,255,255,0)');
          ctx.fillStyle=pool;ctx.fillRect(0,0,width*unitX,height*unitY);
        }
        {
          ctx.strokeStyle=material.dark?'rgba(255,255,255,.24)':'rgba(255,255,255,.77)';
          ctx.lineWidth=1.6;ctx.stroke();
        }
        ctx.restore();
      },
      dispose(){}
    };
  }

  /** One canvas per mounted rail, no RAF loop or document-level event handlers.
   * On permanent failure callers keep the native CSS indicator underneath. */
  function create(canvas,{mode='auto',onState=()=>{},budget=256000}={}) {
    let renderer=null,gl=null,alive=true,size=null,kind='css';
    if(mode!=='2d'){
      try {
        gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,depth:false,stencil:false,
          antialias:false,powerPreference:'low-power',failIfMajorPerformanceCaveat:true});
        if(gl){renderer=gpu(gl);kind='webgl2';}
      }catch(e){onState('error',e);}
    }
    if(!renderer&&!gl){
      try{
        const ctx=canvas.getContext('2d',{alpha:true});
        if(ctx&&typeof ctx.createLinearGradient==='function'){renderer=flat(ctx);kind='2d';}
      }catch(e){onState('error',e);}
    }
    const lost=e=>{
      if(!alive)return;
      e.preventDefault();renderer=null;kind='css';onState('lost');
    };
    const restored=()=>{
      if(!alive)return;
      try{renderer=gpu(gl);kind='webgl2';onState('restored');}
      catch(e){onState('error',e);}
    };
    if(gl){
      canvas.addEventListener('webglcontextlost',lost);
      canvas.addEventListener('webglcontextrestored',restored);
    }
    return {
      get mode(){return kind;},
      resize(width,height,dpr=1){
        size=resolution(width,height,dpr,budget);
        if(canvas.width!==size.width)canvas.width=size.width;
        if(canvas.height!==size.height)canvas.height=size.height;
      },
      paint(pose,material){
        if(!renderer||!size||!alive)return false;
        renderer.paint(size,pose,material);return true;
      },
      dispose(){
        if(!alive)return;
        alive=false;renderer?.dispose();renderer=null;kind='css';
        if(gl){
          canvas.removeEventListener('webglcontextlost',lost);
          canvas.removeEventListener('webglcontextrestored',restored);
        }
      }
    };
  }

  /** R/G encode each component of the same inward lens ray used in the
   * fragment shader. The browser's backdrop-filter samples actual rear pixels.
   * Front-plane labels and hit regions are not part of the displacement map. */
  function displacement(width,height,radius) {
    const r=Math.max(1,Math.min(width/2,height/2,radius));
    const output=new Uint8ClampedArray(width*height*4);
    const extent=.33*r;
    for(let y=0,i=0;y<height;y++)for(let x=0;x<width;x++,i+=4){
      const px=x+.5-width/2,py=y+.5-height/2;
      const dx=Math.abs(px)-width/2+r,dy=Math.abs(py)-height/2+r;
      const x1=Math.max(0,dx),y1=Math.max(0,dy);
      const n=Math.hypot(x1,y1);
      const d=n+Math.min(Math.max(dx,dy),0)-r;
      const z=Math.min(1,Math.max(0,-d/r));
      const offset=d>1||!n?0:Math.pow(1-z,3.5)/n;
      output[i]=127.5*(1-offset*x1*Math.sign(px));
      output[i+1]=127.5*(1-offset*y1*Math.sign(py));
      output[i+2]=128;
      output[i+3]=255;
    }
    return {width,height,pixels:output,scale:2*extent};
  }
  return Object.freeze({create,displacement,resolution,contour});
});
