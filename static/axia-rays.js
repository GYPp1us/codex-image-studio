"use strict";
/**
 * Builds two tiny, immutable ray maps. Only the service-free optical vector
 * field touches the scratch canvas; the actual image remains in the DOM.
 */
(function expose(root,define) {
  const api=define();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.AxiaRays=api;
})(globalThis,()=>{
  const svgNS="http://www.w3.org/2000/svg";
  function make(doc,name,attributes,children=[]) {
    const el=doc.createElementNS(svgNS,name);
    for(const [key,value] of Object.entries(attributes))el.setAttribute(key,String(value));
    for(const child of children)el.append(child);
    return el;
  }
  function makeFilter(doc,lens,size,scratch,ctx) {
    const n=size*2;
    const field=lens.displacement(n,n,n/2);
    scratch.width=n;scratch.height=n;
    const image=ctx.createImageData(n,n);
    image.data.set(field.pixels);
    ctx.putImageData(image,0,0);
    const url=scratch.toDataURL("image/png");
    if(!url.startsWith("data:image/png"))return null;
    return make(doc,"filter",{
      id:"axia-ray-"+size,
      x:"0%",y:"0%",width:"100%",height:"100%",
      filterUnits:"objectBoundingBox",primitiveUnits:"userSpaceOnUse",
      "color-interpolation-filters":"sRGB",
    },[
      make(doc,"feImage",{href:url,x:0,y:0,width:size,height:size,preserveAspectRatio:"none",result:"ray"}),
      make(doc,"feGaussianBlur",{in:"SourceGraphic",stdDeviation:.82,edgeMode:"duplicate",result:"soft"}),
      make(doc,"feDisplacementMap",{in:"soft",in2:"ray",xChannelSelector:"R",yChannelSelector:"G",scale:field.scale/2}),
    ]);
  }
  function install({view=globalThis,lens=view.AxiaLens}={}){
    const doc=view.document;
    if(!view.CSS?.supports?.("backdrop-filter","url(#axia-ray-38)"))return false;
    if(doc.getElementById("axia-ray-defs"))return true;
    try{
      const scratch=doc.createElement("canvas");
      const ctx=scratch.getContext("2d",{willReadFrequently:true});
      if(!ctx)return false;
      const filters=[38,46].map(size=>makeFilter(doc,lens,size,scratch,ctx));
      if(filters.some(filter=>!filter))return false;
      const svg=make(doc,"svg",{id:"axia-ray-defs",width:0,height:0,focusable:"false","aria-hidden":"true"},
        [make(doc,"defs",{},filters)]);
      doc.body.append(svg);
      return true;
    }catch{
      // Filter support and canvas readback may be deliberately blocked.
      return false;
    }
  }
  return Object.freeze({install});
});
