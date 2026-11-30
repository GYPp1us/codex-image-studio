"""Deterministic, bounded-memory stitching. No optical flow or synthetic AI fallback."""
from __future__ import annotations

import argparse
import json
import math
import mmap
import os
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw
import image_runtime as imaging
from image_registration import frame_alignment
import smooth_background

MAX_PIXELS = 0
BLOCK = 1536
HALO = 256
BANDS = 7
REGISTRATION_VERSION = 5
OUTER_BORDER = 12  # Original-image pixels; convert to output coordinates with the grid.
PHASES = ("base", "cutting", "redraw", "registration", "color", "seams", "blend", "inspection", "receiving")
LABELS = ("准备原图", "带重叠切图", "逐块 AI 补绘", "图块几何校验与配准", "匹配大范围色调", "Graph Cut 寻找接缝", "7 层拉普拉斯融合", "局部质量检查", "回传超分结果")
Image.MAX_IMAGE_PIXELS = None
cv2.setNumThreads(1)
cv2.ocl.setUseOpenCL(False)


class StitchError(RuntimeError):
    pass


def save_json(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    # On Windows a concurrent reader can briefly hold the destination open.
    # Keep replacement atomic and surface persistent permission failures.
    for attempt in range(5):
        try:
            os.replace(temporary, path)
            break
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.025)


def report(folder, phase, done=0, total=1, **extra):
    index = PHASES.index(phase)
    value = {"stage": phase, "label": LABELS[index], "done": done, "units": total,
             "step": index+1, "total": len(PHASES), "fraction": (index+min(1,done/max(1,total)))/len(PHASES)}
    value.update(extra)
    save_json(Path(folder)/"engine-progress.json", value)
    return value


def layout(width, height, factor):
    if factor not in (4,9,16):
        raise StitchError("拼接倍率只支持 4×、9×、16×")
    grid = math.isqrt(factor)
    if min(width,height) < grid*48:
        raise StitchError("原图过小，无法保留指定重叠和稳定特征")
    tiles=[]
    for row in range(grid):
        for col in range(grid):
            core=[round(col*width/grid),round(row*height/grid),round((col+1)*width/grid),round((row+1)*height/grid)]
            box=[max(0,core[0]-32),max(0,core[1]-18),min(width,core[2]+32),min(height,core[3]+18)]
            tiles.append({"index":len(tiles),"row":row,"column":col,"box":box,"core":core,
                          "corner":[box[0]*grid,box[1]*grid],"size":[(box[2]-box[0])*grid,(box[3]-box[1])*grid]})
    return {"width":width,"height":height,"factor":factor,"grid":grid,"output_size":[width*grid,height*grid],
            "overlap":[64,36],"bands":BANDS,"tiles":tiles}


def prepare(folder, factor):
    folder=Path(folder)
    image=imaging.open_image(folder/'base.png')
    if (folder/'plan.json').is_file():plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'))
    else:plan=layout(image.width,image.height,factor)
    if [image.width,image.height]!=[plan['width'],plan['height']]:raise StitchError('本级原图尺寸与计划不一致')
    for name in ("crops","redraw","registered","corrected","masks","diagnostics","calls"):
        (folder/name).mkdir(exist_ok=True)
    report(folder,"cutting",0,len(plan['tiles']))
    backgrounds={}
    for tile in plan["tiles"]:
        box=tile['box'];crop=imaging.to_pil(image.crop(box[0],box[1],box[2]-box[0],box[3]-box[1]))
        crop.save(folder/"crops"/f'{tile["index"]}.png')
        index=tile['index'];source=folder/'crops'/f'{index}.png';cache=folder/'diagnostics'/f'background-{index}.json'
        mode=tile.get('mode','auto')
        if mode=='interpolate':
            backgrounds[str(index)]={'eligible':True,'manual':True,'source_sha256':imaging.file_sha(source),
                                     'version':smooth_background.VERSION}
        elif mode!='model' and (not (folder/'redraw'/f'{index}.png').exists() or (folder/'diagnostics'/f'local-{index}.json').exists()):
            digest=imaging.file_sha(source)
            try:background=json.loads(cache.read_text(encoding='utf-8'))
            except (OSError,ValueError):background={}
            if background.get('version')!=smooth_background.VERSION or background.get('source_sha256')!=digest:
                background=smooth_background.classify(cv2.cvtColor(np.array(crop.convert('RGB')),cv2.COLOR_RGB2BGR))
                background['source_sha256']=digest;save_json(cache,background)
            if background.get('eligible'):backgrounds[str(index)]=background
        report(folder,"cutting",tile["index"]+1,len(plan['tiles']))
    imaging.thumbnail(folder/'base.png',folder/'preview.png',1400)
    imaging.thumbnail(folder/'base.png',folder/'reference-full.png',1600)
    with Image.open(folder/'preview.png') as preview:
        draw=ImageDraw.Draw(preview);sx,sy=preview.width/plan['width'],preview.height/plan['height']
        for tile in plan['tiles']:
            x0,y0,x1,y1=tile['core'];draw.rectangle((x0*sx,y0*sy,x1*sx-1,y1*sy-1),outline='#45ad7e',width=2)
        preview.save(folder/'layout.png')
    plan['smooth_backgrounds']=backgrounds
    save_json(folder/"plan.json",plan)
    return plan


def interpolate_tile(folder,index):
    folder=Path(folder);plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'))
    tile=next(tile for tile in plan['tiles'] if tile['index']==index)
    source=folder/'crops'/f'{index}.png';image=read_bgr(source)
    metrics=plan.get('smooth_backgrounds',{}).get(str(index),{}).copy()
    if metrics.get('version')!=smooth_background.VERSION or metrics.get('source_sha256')!=imaging.file_sha(source):
        metrics=smooth_background.classify(image)
    if not metrics['eligible']:raise StitchError('该块包含可见结构，不能作为平滑背景插值')
    result=cv2.resize(image,tuple(tile['size']),interpolation=cv2.INTER_LINEAR_EXACT)
    output=folder/'redraw'/f'{index}.png';temporary=output.with_suffix('.tmp.png')
    write_png(temporary,result);temporary.replace(output)
    metrics.update(source_sha256=imaging.file_sha(source),output_sha256=imaging.file_sha(output),processing='local_interpolation')
    save_json(folder/'diagnostics'/f'local-{index}.json',metrics)
    return metrics


def read_bgr(path):
    image=cv2.imdecode(np.fromfile(str(path),dtype=np.uint8),cv2.IMREAD_COLOR)
    if image is None: raise StitchError(f"无法读取工作图像：{Path(path).name}")
    return image


def write_png(path, image):
    ok, data=cv2.imencode(".png",image)
    if not ok: raise StitchError("无法编码拼接工作文件")
    data.tofile(str(path))


def estimate_affine(original, redraw):
    """One global affine per tile, estimated only from SIFT correspondences."""
    h,w=original.shape[:2]
    reduced=cv2.resize(redraw,(w,h),interpolation=cv2.INTER_AREA)
    sift=cv2.SIFT_create(nfeatures=6000,contrastThreshold=.018)
    target_points,target_desc=sift.detectAndCompute(cv2.cvtColor(original,cv2.COLOR_BGR2GRAY),None)
    source_points,source_desc=sift.detectAndCompute(cv2.cvtColor(reduced,cv2.COLOR_BGR2GRAY),None)
    if source_desc is None or target_desc is None or len(target_desc)<2:
        raise StitchError("SIFT 特征不足，补绘块无法可靠配准；请重试该块")
    matches=cv2.BFMatcher(cv2.NORM_L2).knnMatch(source_desc,target_desc,k=2)
    good=[pair[0] for pair in matches if len(pair)==2 and pair[0].distance < .72*pair[1].distance]
    if len(good)<10: raise StitchError(f"SIFT 可靠匹配不足（{len(good)}），拒绝强行拼接")
    source=np.float32([source_points[m.queryIdx].pt for m in good])
    target=np.float32([target_points[m.trainIdx].pt for m in good])
    affine,inliers=cv2.estimateAffine2D(source,target,method=cv2.RANSAC,ransacReprojThreshold=2.5,maxIters=5000,confidence=.995,refineIters=25)
    if affine is None or inliers is None: raise StitchError("RANSAC 未找到稳定的全局仿射变换")
    if not np.isfinite(affine).all():raise StitchError("RANSAC 返回了无效的仿射变换")
    keep=inliers.ravel().astype(bool);count=int(keep.sum());ratio=count/len(good)
    errors=np.linalg.norm(source[keep]@affine[:,:2].T+affine[:,2]-target[keep],axis=1)
    rms=float(np.sqrt(np.mean(errors**2)))
    scales=np.linalg.svd(affine[:,:2],compute_uv=False)
    spread=cv2.contourArea(cv2.convexHull(source[keep]))/(w*h) if count>=3 else 0
    accepted=not (count<8 or ratio<.25 or rms>2.5 or min(scales)<.75 or max(scales)>1.25 or np.linalg.det(affine[:,:2])<=0 or spread<.035)
    return affine,{"method":"SIFT+RANSAC/global_affine","matches":len(good),"inliers":count,"inlier_ratio":ratio,"rms_original_pixels":rms,"feature_spread":spread,"matrix":affine.tolist(),"accepted":accepted}


def affine_register(original, redraw):
    try:
        affine,metrics=estimate_affine(original,redraw)
        if metrics['accepted']:
            return affine,metrics
        reason='特征匹配未通过全局仿射验证'
    except (StitchError,cv2.error) as error:
        reason=str(error)
    affine,metrics=frame_alignment(original,redraw)
    metrics['feature_registration_reason']=reason
    if not metrics['accepted']:
        raise StitchError("特征配准缺少可靠证据，原画幅落位后的局部颜色或结构也不一致；请检查或重绘该块")
    return affine,metrics


def registration_mask(valid,tile,plan):
    border=cv2.dilate(valid,np.ones((5,5),np.uint8))
    scale=max(plan['output_size'][0]/plan['width'],plan['output_size'][1]/plan['height']) if 'width' in plan else plan['grid']
    limit=math.ceil(OUTER_BORDER*scale)
    extended=cv2.dilate(valid,np.ones((limit*2+1,limit*2+1),np.uint8))
    outer=np.zeros_like(valid);x,y=tile['corner'];tw,th=tile['size'];ow,oh=plan['output_size']
    if x==0:outer[:,:limit]=255
    if y==0:outer[:limit,:]=255
    if x+tw==ow:outer[:,-limit:]=255
    if y+th==oh:outer[-limit:,:]=255
    expanded=cv2.bitwise_or(border,cv2.bitwise_and(extended,outer))
    added=(expanded>0)&(border==0);rows,columns=np.nonzero(added)
    metrics={'outer_border_added_pixels':int(added.sum()),'outer_border_max_pixels':limit,
             'outer_border_original_pixels':OUTER_BORDER,'resampling_border_pixels':2}
    if len(rows):metrics['outer_border_center']=[int(np.median(columns))+x,int(np.median(rows))+y]
    return expanded,metrics


def register_tile(folder,index):
    folder=Path(folder);plan=json.loads((folder/"plan.json").read_text(encoding='utf-8'));tile=next(t for t in plan['tiles'] if t['index']==index)
    original=read_bgr(folder/"crops"/f"{index}.png");redraw=read_bgr(folder/"redraw"/f"{index}.png")
    native_ratio=min(redraw.shape[1]/tile['size'][0],redraw.shape[0]/tile['size'][1])
    minimum=plan.get('min_native_ratio',.75)
    if native_ratio<minimum:raise StitchError(f"第 {index+1} 块原生尺寸不足目标的 {minimum:.0%}，需要细分或重新生成")
    if tile.get('mode')=='interpolate' and (folder/'diagnostics'/f'local-{index}.json').is_file():
        # Local interpolation was produced directly from this exact crop in source coordinates.
        affine=np.eye(2,3);metrics={'method':'manual_interpolation','accepted':True,'matrix':affine.tolist()}
    else:
        affine,metrics=affine_register(original,redraw)
    metrics.update(generated_dimensions=[redraw.shape[1],redraw.shape[0]],target_dimensions=tile['size'],native_resolution_ratio=native_ratio)
    h,w=original.shape[:2];rh,rw=redraw.shape[:2]
    scales=np.array([plan['output_size'][0]/plan['width'],plan['output_size'][1]/plan['height']])
    transform=affine.copy();transform[:,:2]=np.diag(scales)@affine[:,:2]@np.diag([w/rw,h/rh]);transform[:,2]*=scales
    size=tuple(tile["size"])
    registered=cv2.warpAffine(redraw,transform,size,flags=cv2.INTER_LANCZOS4,borderMode=cv2.BORDER_REFLECT_101)
    valid=cv2.warpAffine(np.full((rh,rw),255,np.uint8),transform,size,flags=cv2.INTER_NEAREST,borderMode=cv2.BORDER_CONSTANT,borderValue=0)
    # Reflected AI pixels are allowed only in a bounded outer-canvas strip.
    # Interior gaps keep their original mask and must never be filled by this allowance.
    border,border_metrics=registration_mask(valid,tile,plan);metrics.update(border_metrics)
    x,y=tile['corner'];cx0,cy0,cx1,cy1=[round(v*scales[n%2]) for n,v in enumerate(tile['core'])]
    missing_mask=border[cy0-y:cy1-y,cx0-x:cx1-x]==0
    missing=int(np.count_nonzero(missing_mask))
    uncovered=missing_mask.copy()
    if missing:
        # Planned overlap is a reason to defer judgement, not proof of coverage.
        # compose() must still verify the union of actual masks after GraphCut.
        for neighbour in plan['tiles']:
            if neighbour['index']==index:continue
            nx,ny=neighbour['corner'];nw,nh=neighbour['size']
            if neighbour.get('patch'):
                nx,ny,nr,nb=[round(v*scales[n%2]) for n,v in enumerate(neighbour['core'])]
                nw,nh=nr-nx,nb-ny
            left,top=max(cx0,nx),max(cy0,ny)
            right,bottom=min(cx1,nx+nw),min(cy1,ny+nh)
            if right>left and bottom>top:
                uncovered[top-cy0:bottom-cy0,left-cx0:right-cx0]=False
    unresolved=int(np.count_nonzero(uncovered))
    if unresolved:
        save_json(folder/'diagnostics'/f'alignment-rejected-{index}.json',{'missing_core_pixels':missing,**metrics})
        raise StitchError(f'第 {index+1} 块配准后核心区域仍缺失 {unresolved} 像素，且无相邻块可覆盖，需重新补绘该块')
    metrics['pending_overlap_pixels']=missing
    metrics['registration_version']=REGISTRATION_VERSION
    metrics["target_matrix"]=transform.tolist()
    write_png(folder/"registered"/f"{index}.png",registered)
    write_png(folder/"masks"/f"valid-{index}.png",border)
    (folder/'corrected'/f'{index}.png').unlink(missing_ok=True)
    (folder/'diagnostics'/f'alignment-rejected-{index}.json').unlink(missing_ok=True)
    for name in ('candidate.png','inspection.png','overview.png','diagnostics/quality.json','diagnostics/visual-review.json'):
        (folder/name).unlink(missing_ok=True)
    # Commit the accepted checkpoint only after derived data has been invalidated.
    save_json(folder/"diagnostics"/f"alignment-{index}.json",metrics)
    return metrics


def alignment_current(folder,index):
    folder=Path(folder);checkpoint=folder/'diagnostics'/f'alignment-{index}.json';returned=folder/'redraw'/f'{index}.png'
    try:
        data=json.loads(checkpoint.read_text(encoding='utf-8'))
        return (data.get('registration_version') in (4,REGISTRATION_VERSION) and data.get('accepted') is True
                and checkpoint.stat().st_mtime_ns>=returned.stat().st_mtime_ns)
    except (OSError,ValueError):return False


def refresh_registered_tile(folder,index,region):
    """A bounded content edit keeps all pixels outside its ROI and the accepted affine."""
    folder=Path(folder);plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'));tile=next(t for t in plan['tiles'] if t['index']==index)
    path=folder/'diagnostics'/f'alignment-{index}.json';metrics=json.loads(path.read_text(encoding='utf-8'))
    image=read_bgr(folder/'redraw'/f'{index}.png')
    if metrics.get('registration_version') not in (4,REGISTRATION_VERSION) or metrics.get('accepted') is not True or [image.shape[1],image.shape[0]]!=metrics['generated_dimensions']:
        raise StitchError('局部编辑需要当前版本且尺寸不变的已配准补绘块')
    registered=cv2.warpAffine(image,np.array(metrics['target_matrix']),tuple(tile['size']),flags=cv2.INTER_LANCZOS4,borderMode=cv2.BORDER_REFLECT_101)
    write_png(folder/'registered'/f'{index}.png',registered)
    (folder/'corrected'/f'{index}.png').unlink(missing_ok=True)
    for name in ('candidate.png','inspection.png','overview.png','diagnostics/quality.json','diagnostics/visual-review.json'):(folder/name).unlink(missing_ok=True)
    metrics.setdefault('bounded_content_edits',[]).append(region)
    save_json(path,metrics)


def color_match(image, reference, mask):
    """Adjust only low spatial frequencies in Lab; AI supplies the high frequencies."""
    lab=cv2.cvtColor(image.astype(np.float32)/255,cv2.COLOR_BGR2LAB)
    baseline=cv2.cvtColor(reference.astype(np.float32)/255,cv2.COLOR_BGR2LAB)
    sigma=max(12,min(image.shape[:2])/18)
    weights=mask.astype(np.float32)/255
    low_weights=np.maximum(cv2.GaussianBlur(weights,(0,0),sigma),1e-4)[:,:,None]
    low_ai=cv2.GaussianBlur(lab*weights[:,:,None],(0,0),sigma)/low_weights
    low_ref=cv2.GaussianBlur(baseline*weights[:,:,None],(0,0),sigma)/low_weights
    delta=np.clip(low_ref-low_ai,np.array([-18,-14,-14],np.float32),np.array([18,14,14],np.float32))
    corrected=cv2.cvtColor(lab+delta,cv2.COLOR_LAB2BGR)
    return np.clip(corrected*255,0,255).astype(np.uint8)


def validate_actual_coverage(folder,plan):
    """Attribute holes to their owning core using actual registered masks."""
    sx,sy=plan['output_size'][0]/plan['width'],plan['output_size'][1]/plan['height']
    for owner in plan['tiles']:
        x0,y0,x1,y1=[round(v*(sx if n%2==0 else sy)) for n,v in enumerate(owner['core'])]
        covered=np.zeros((y1-y0,x1-x0),np.uint8)
        for tile in plan['tiles']:
            tx,ty=tile['corner'];tw,th=tile['size'];left,top=max(x0,tx),max(y0,ty);right,bottom=min(x1,tx+tw),min(y1,ty+th)
            if right<=left or bottom<=top:continue
            mask=read_mask(Path(folder),'valid',tile['index'])
            if mask is None:raise StitchError(f"第 {tile['index']+1} 块缺少实际覆盖掩码，需重新补绘")
            if tile.get('patch'):
                l,t,r,b=[round(v*(sx if n%2==0 else sy)) for n,v in enumerate(tile['core'])]
                left,top,right,bottom=max(left,l),max(top,t),min(right,r),min(bottom,b)
                if right<=left or bottom<=top:continue
            target=covered[top-y0:bottom-y0,left-x0:right-x0]
            cv2.bitwise_or(target,mask[top-ty:bottom-ty,left-tx:right-tx],dst=target)
        missing=int(np.count_nonzero(covered==0))
        if missing:raise StitchError(f"第 {owner['index']+1} 块实际覆盖仍缺失 {missing} 像素，需重新补绘该块")


def apply_patch_masks(folder,tiles):
    """Later patch cores own their valid pixels. Keep previous coverage under invalid pixels."""
    underlying=[t for t in tiles if not t.get('patch')]
    for patch in (tile for tile in tiles if tile.get('patch')):
        i=patch['index'];px,py=patch['corner']
        valid=read_mask(folder,'valid',i)
        left,top,right,bottom=[2*v for v in patch['core']]
        mask=np.zeros_like(valid)
        mask[top-py:bottom-py,left-px:right-px]=valid[top-py:bottom-py,left-px:right-px]
        write_png(folder/'masks'/f'seam-{i}.png',mask)
        for lower in underlying:
            j=lower['index'];x,y=lower['corner'];w,h=lower['size']
            l,t,r,b=max(x,left),max(y,top),min(x+w,right),min(y+h,bottom)
            if l>=r or t>=b:continue
            base=read_mask(folder,'seam',j)
            base[t-y:b-y,l-x:r-x][mask[t-py:b-py,l-px:r-px]!=0]=0
            write_png(folder/'masks'/f'seam-{j}.png',base)
        underlying.append(patch)


def read_mask(folder,kind,index):
    path=folder/'masks'/f'{kind}-{index}.png'
    # imdecode supports Windows workspace paths containing Unicode.
    return cv2.imdecode(np.fromfile(path,dtype=np.uint8),cv2.IMREAD_GRAYSCALE)


def compose(folder):
    folder=Path(folder);plan=json.loads((folder/"plan.json").read_text(encoding='utf-8'));count=len(plan["tiles"])
    for tile in plan["tiles"]:
        i=tile["index"]
        if not alignment_current(folder,i):
            report(folder,"registration",i,count);register_tile(folder,i)
    validate_actual_coverage(folder,plan)
    for tile in plan["tiles"]:
        i=tile["index"];report(folder,"color",i,count)
        corrected_path=folder/"corrected"/f"{i}.png"
        if not corrected_path.exists():
            image=read_bgr(folder/"registered"/f"{i}.png")
            reference=cv2.resize(read_bgr(folder/"crops"/f"{i}.png"),tuple(tile["size"]),interpolation=cv2.INTER_CUBIC)
            mask=read_mask(folder,'valid',i)
            write_png(corrected_path,color_match(image,reference,mask))
    report(folder,"color",count,count)
    width,height=plan["output_size"]
    report(folder,"seams")
    # Graph Cut uses downsampled color/gradient costs. Registration stays affine at full resolution.
    seam_scale=min(1,1600/max(width,height));images=[];masks=[];corners=[];seam_sizes=[]
    base_tiles=[tile for tile in plan['tiles'] if not tile.get('patch')]
    for tile in base_tiles:
        i=tile["index"];x,y=tile["corner"]
        corner=(round(x*seam_scale),round(y*seam_scale))
        size=(max(1,round((x+tile["size"][0])*seam_scale)-corner[0]),max(1,round((y+tile["size"][1])*seam_scale)-corner[1]))
        image=cv2.resize(read_bgr(folder/"corrected"/f"{i}.png"),size,interpolation=cv2.INTER_AREA)
        mask=read_mask(folder,'valid',i)
        images.append(cv2.UMat(image.astype(np.float32)));masks.append(cv2.UMat(cv2.resize(mask,size,interpolation=cv2.INTER_NEAREST)))
        corners.append(corner);seam_sizes.append(size)
    finder=cv2.detail_GraphCutSeamFinder("COST_COLOR_GRAD")
    found=finder.find(images,corners,masks) if images else None
    if found is not None: masks=found
    for tile,mask in zip(base_tiles,masks):
        i=tile["index"];small=mask.get() if hasattr(mask,"get") else mask
        small=cv2.dilate(small,np.ones((3,3),np.uint8))
        seam=cv2.resize(small,tuple(tile["size"]),interpolation=cv2.INTER_NEAREST)
        valid=read_mask(folder,'valid',i)
        write_png(folder/"masks"/f"seam-{i}.png",cv2.bitwise_and(seam,valid))
    del finder,found,images,masks
    apply_patch_masks(folder,plan['tiles'])
    report(folder,"seams",1,1)
    # A halo wider than 2**7 keeps seven-band block boundaries outside each saved core.
    output=np.memmap(folder/"canvas.rgb",dtype=np.uint8,mode="w+",shape=(height,width,3))
    columns=math.ceil(width/BLOCK);rows=math.ceil(height/BLOCK);total=columns*rows;completed=0
    uncovered=0;missing_owner=None
    for row in range(rows):
        for col in range(columns):
            report(folder,"blend",completed,total)
            x0=col*BLOCK;y0=row*BLOCK;x1=min(width,x0+BLOCK);y1=min(height,y0+BLOCK)
            bx0=max(0,x0-HALO);by0=max(0,y0-HALO);bx1=min(width,x1+HALO);by1=min(height,y1+HALO)
            blender=cv2.detail_MultiBandBlender(0,BANDS);blender.prepare((bx0,by0,bx1-bx0,by1-by0))
            for tile in plan["tiles"]:
                tx,ty=tile["corner"];tw,th=tile["size"];left=max(tx,bx0);top=max(ty,by0);right=min(tx+tw,bx1);bottom=min(ty+th,by1)
                if right<=left or bottom<=top: continue
                i=tile["index"];image=read_bgr(folder/"corrected"/f"{i}.png")[top-ty:bottom-ty,left-tx:right-tx]
                mask=read_mask(folder,'seam',i)[top-ty:bottom-ty,left-tx:right-tx]
                blender.feed(image.astype(np.int16),mask,(left,top))
            result,coverage=blender.blend(None,None)
            core=result[y0-by0:y1-by0,x0-bx0:x1-bx0]
            core_coverage=coverage[y0-by0:y1-by0,x0-bx0:x1-bx0]
            uncovered+=int(np.count_nonzero(core_coverage==0))
            if missing_owner is None and np.any(core_coverage==0):
                dy,dx=np.argwhere(core_coverage==0)[0];px,py=x0+int(dx),y0+int(dy)
                missing_owner=next((t['index'] for t in plan['tiles'] if t['core'][0]*width/plan['width']<=px<t['core'][2]*width/plan['width'] and t['core'][1]*height/plan['height']<=py<t['core'][3]*height/plan['height']),plan['tiles'][0]['index'])
            output[y0:y1,x0:x1]=np.clip(core[:,:,::-1],0,255).astype(np.uint8)
            completed+=1
            del blender,result,coverage,core
        output.flush()
        if hasattr(output._mmap,'madvise'):output._mmap.madvise(mmap.MADV_DONTNEED)
    output.flush();report(folder,"blend",completed,total)
    output._mmap.close();del output
    if uncovered: raise StitchError(f"第 {missing_owner+1} 块融合覆盖检查发现 {uncovered} 个空白像素，拒绝发布结果；请重试补绘")
    imaging.raw_to_png(folder/'canvas.rgb',folder/'candidate.png',width,height,folder/'base.png')
    make_inspection(folder,imaging.open_image(folder/'candidate.png'),plan)
    alignments=[json.loads((folder/'diagnostics'/f"alignment-{tile['index']}.json").read_text(encoding='utf-8')) for tile in plan['tiles']]
    save_json(folder/"diagnostics"/"quality.json",{"coverage_pixels":width*height,"uncovered_pixels":uncovered,"dimensions":[width,height],"bands":BANDS,"seam":"GraphCut/COST_COLOR_GRAD","warp":"one affine per tile","optical_flow":False,"alignments":alignments,"visual_review":"pending"})
    (folder/"canvas.rgb").unlink(missing_ok=True)
    report(folder,"inspection",0,1)


def make_inspection(folder, image, plan):
    width,height=(image.width,image.height);panel=512
    points=[("Subject",width//2,height//2),("Foreground",width//3,height*4//5),("Background",width*4//5,height//5)]
    seams=[]
    for tile in plan['tiles']:
        a,b,c,d=tile['core'];sx,sy=width/plan['width'],height/plan['height']
        if c<plan['width']:seams.append((f"Seam {tile['index']+1}R",round(c*sx),round((b+d)*sy/2)))
        if d<plan['height']:seams.append((f"Seam {tile['index']+1}B",round((a+c)*sx/2),round(d*sy)))
    if seams:
        indices=sorted(set(round(i*(len(seams)-1)/max(1,min(5,len(seams)-1))) for i in range(min(6,len(seams)))))
        points.extend(seams[i] for i in indices)
    while len(points)<6: points.append(("Edge",width-256,height-256))
    repairs=[]
    for tile in plan['tiles']:
        diagnostic=Path(folder)/'diagnostics'/f"alignment-{tile['index']}.json"
        data=json.loads(diagnostic.read_text(encoding='utf-8'))
        if data.get('outer_border_added_pixels') and data.get('outer_border_center'):
            repairs.append((data['outer_border_added_pixels'],tile['index'],data['outer_border_center']))
    for _,index,center in sorted(repairs,reverse=True)[:3]:points.append((f'Outer edge {index+1}',*center))
    sheet=Image.new("RGB",(panel*3,(panel+28)*math.ceil(len(points)/3)),"#faf9f6");draw=ImageDraw.Draw(sheet)
    for i,(title,x,y) in enumerate(points):
        left=max(0,min(width-panel,x-panel//2));top=max(0,min(height-panel,y-panel//2))
        crop=imaging.to_pil(image.crop(left,top,min(panel,width-left),min(panel,height-top))).convert('RGB')
        sheet.paste(crop,((i%3)*panel,(i//3)*(panel+28)+28));draw.text(((i%3)*panel+8,(i//3)*(panel+28)+6),title,fill="#30372b")
    sheet.save(Path(folder)/"inspection.png")
    imaging.thumbnail(Path(folder)/'candidate.png',Path(folder)/'overview.png',1400)


def main():
    parser=argparse.ArgumentParser();parser.add_argument("command",choices=("prepare","register","compose","interpolate"));parser.add_argument("folder",type=Path);parser.add_argument("--factor",type=int,default=4);parser.add_argument("--tile",type=int,default=0)
    args=parser.parse_args()
    try:
        if args.command=="prepare": prepare(args.folder,args.factor)
        elif args.command=="register": register_tile(args.folder,args.tile)
        elif args.command=="interpolate": interpolate_tile(args.folder,args.tile)
        else: compose(args.folder)
    except (StitchError,cv2.error,OSError,ValueError) as error:
        print(json.dumps({"error":str(error)},ensure_ascii=False),flush=True);raise SystemExit(1)


if __name__=="__main__": main()
