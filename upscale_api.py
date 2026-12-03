"""Authenticated upscale planning, previews and explicit storage maintenance."""
from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import math
import re
import shutil
import sqlite3
import time
from collections import Counter
from pathlib import Path
from threading import Event
from typing import Literal

from fastapi import Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel,Field,StrictInt

import image_runtime as imaging
import upscale_prompts
from stitch_engine import save_json
from stitch_planner import Policy, PlanError, progressive_plan, public_plan
from storage_manager import StorageFull, tree_bytes


class ConfirmTrash(BaseModel):
    confirm: Literal['empty-trash']


class ConfirmCacheClear(BaseModel):
    confirm: Literal['clear-cache']


def storage_report(studio, task_clearable):
    asset_rows = studio.query("""WITH RECURSIVE hidden(id) AS (SELECT id FROM folders WHERE deleted=1
        UNION SELECT f.id FROM folders f JOIN hidden h ON f.parent_id=h.id)
        SELECT a.path,a.kind,a.deleted,COALESCE(f.id,j.collection_id) AS collection_id,
        COALESCE(f.name,c.name) AS name,CASE WHEN f.id IS NULL THEN c.deleted
        ELSE f.id IN (SELECT id FROM hidden) END AS collection_deleted
        FROM assets a LEFT JOIN folders f ON f.id=a.folder_id LEFT JOIN jobs j ON j.id=a.job_id
        LEFT JOIN collections c ON c.id=j.collection_id""")
    assets = {Path(row['path']): row for row in asset_rows}
    labels = {
        'references': '参考图', 'other_outputs': '其他产物', 'trash': '回收站',
        'thumbnails': '缩略图缓存', 'previews': '高清预览缓存',
        **{f'upscale_{level}': f'超分第 {level} 级缓存' for level in range(1, 4)},
        'upscale_cache': '超分共用缓存', 'runtime_cache': '模型返回缓存',
        'system': '系统本体与任务记录',
    }
    sizes, task_sizes = Counter(), Counter()

    def count_file(path, size):
        parts = path.relative_to(studio.DATA).parts
        group = parts[0]
        category = 'system'
        if group == 'assets' and (asset := assets.get(path)):
            if asset['deleted'] or asset['collection_deleted']:
                category = 'trash'
            elif asset['kind'] == 'reference':
                category = 'references'
            elif asset['name']:
                category = 'collection:' + asset['collection_id']
                labels[category] = asset['name']
            else:
                category = 'other_outputs'
        elif group == 'thumbs':
            category = 'previews' if path.name.endswith('-preview.webp') else 'thumbnails'
        elif group == 'previews':
            category = 'previews'
        elif group == 'codex':
            category = 'runtime_cache'
        elif len(parts) >= 4 and group == 'jobs' and parts[2] == 'stitch' and parts[3] != 'progressive.json':
            task_sizes[parts[1]] += size
            level = re.fullmatch(r'0([123])-[a-f0-9]{16}', parts[4]) if len(parts) >= 6 and parts[3] == 'stages' else None
            category = f'upscale_{level[1]}' if level else 'upscale_cache'
        sizes[category] += size

    value = {**studio.STORAGE.usage(on_file=count_file)}
    collections = sorted((key for key in sizes if key.startswith('collection:')), key=lambda key: (-sizes[key], key))
    for key in collections[2:]:
        sizes['other_outputs'] += sizes.pop(key)
    order = ['references', *collections[:2], *[key for key in labels if key != 'references' and not key.startswith('collection:')]]
    value['breakdown'] = [{'key': key, 'label': labels[key], 'bytes': sizes[key]} for key in order if sizes[key]]
    value['tasks'] = [
        {'id': job['id'], 'prompt': job['prompt'][:80], 'status': job['status'], 'bytes': task_sizes[job['id']], 'clearable': task_clearable(job)}
        for job in studio.query("SELECT id,prompt,status FROM jobs WHERE COALESCE(json_extract(options,'$.stitch'),0)>0 ORDER BY created DESC")
        if task_sizes[job['id']]
    ]
    value['trash'] = {key: studio.query(f'SELECT COUNT(*) AS n FROM {table} WHERE deleted=1', one=True)['n']
                      for key,table in (('assets','assets'),('collections','folders'))}
    return value


class RepairTiles(BaseModel):
    level: int = Field(ge=1,le=3)
    tiles: list[StrictInt] = Field(default_factory=list,max_length=100000)
    layout: dict | None = None
    upscale_injection: str = Field(default='',max_length=12000)
    repair_request: str | None = Field(default=None,max_length=12000)
    repair_template_source: Literal['task','current'] = 'task'
    append_system: bool = True
    use_current_prompt: bool = False


class RecoveryRequest(BaseModel):
    action: Literal['retry', 'accept_review']


class TaskInjection(BaseModel):
    upscale_injection: str = Field(max_length=12000)


class PromptPreview(BaseModel):
    tile_layouts: list[dict] | None = Field(default=None,max_length=3)
    factor: Literal[4,16,64] = 4
    level: int = Field(default=1,ge=1,le=3)
    tile: int = Field(default=0,ge=0)
    upscale_requirements: str = Field(default='',max_length=12000)
    source_description: str | None = Field(default=None,max_length=24000)
    upscale_policy: upscale_prompts.PromptPolicy | None = None


def root_for(studio,jid):
    if not re.fullmatch('[a-f0-9]{32}',jid):raise HTTPException(404,'任务不存在')
    return studio.DATA/'jobs'/jid/'stitch'


def load_manifest(studio,jid):
    root=root_for(studio,jid);path=root/'progressive.json';journal=root/'recovery-journal.json'
    with studio.STORAGE.lock:
        if journal.exists():
            try:
                intent=json.loads(journal.read_text(encoding='utf-8'))
                job=studio.query('SELECT options FROM jobs WHERE id=?',(jid,),True)
                options=json.loads(job['options']) if job else {}
                current=json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
                committed=options.get('recovery_request_id')==intent['id']
                if committed and (not current or current.get('recovery_request_id')!=intent['id']):
                    save_json(path,intent['next'])
                elif not committed and current and current.get('recovery_request_id')==intent['id']:
                    save_json(path,intent['previous'])
                journal.unlink()
            except (OSError,ValueError,TypeError,KeyError) as error:
                raise HTTPException(409,'恢复检查点对账失败，请稍后重试') from error
        if path.exists():
            with contextlib.suppress(OSError,ValueError):return json.loads(path.read_text(encoding='utf-8'))
    return None


def stage_folder(studio,jid,index):
    manifest=load_manifest(studio,jid)
    if not manifest:raise HTTPException(404,'本级尚未开始')
    stage=next((s for s in manifest['stages'] if s['index']==index),None)
    relative=stage.get('folder','') if stage else ''
    if not re.fullmatch(r'stages/\d{2}-[a-f0-9]{16}',relative):raise HTTPException(404,'本级尚未开始')
    root=root_for(studio,jid).resolve();folder=(root/relative).resolve()
    if not folder.is_relative_to(root):raise HTTPException(404)
    return folder


def plan_payload(studio,jid,job=None):
    manifest=load_manifest(studio,jid)
    if not manifest:
        job=job or studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
        options=json.loads(job['options']) if isinstance(job['options'],str) else job['options']
        source=studio.query('SELECT width,height FROM assets WHERE id=?',(options.get('source_asset_id'),),True)
        if not source:return None
        manifest=progressive_plan(source['width'],source['height'],options['stitch'],policy=Policy(max_attempts=job['max_attempts']))
        from tile_layout import apply_layouts
        apply_layouts(manifest,options.get('tile_layouts'))
    public=public_plan(manifest)
    for stage in public['stages']:
        index=stage['index'];ready=False
        with contextlib.suppress(HTTPException):ready=(stage_folder(studio,jid,index)/'preview.png').exists()
        stage['preview_url']=f'/api/upscale/jobs/{jid}/stages/{index}/preview' if ready else None
        stage['layout_url']=f'/api/upscale/jobs/{jid}/stages/{index}/layout'
        stage['result_preview']=f'/api/upscale/jobs/{jid}/stages/{index}/result' if stage.get('actual_size') else None
        stage['diagnostic_available']=ready and not manifest.get('cache_cleared',False)
    return public


def recovery_payload(studio, jid, job=None):
    job = job or studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
    if not job:
        raise HTTPException(404,'任务不存在')
    manifest = load_manifest(studio,jid)
    task = studio.JOB_TASKS.get(jid)
    stopped = job['status'] in ('failed','cancelled') and not (task and not task.done())
    cleared = bool(manifest and manifest.get('cache_cleared'))
    root = root_for(studio,jid)
    active = manifest.get('active_folder') if manifest else None
    active_plan = bool(active and re.fullmatch(r'stages/\d{2}-[a-f0-9]{16}',active) and (root/active/'plan.json').is_file())
    cached = bool(not cleared and ((root/'base.png').is_file() or active_plan))
    stage = next((item for item in manifest.get('stages',[]) if item.get('folder')==active),None) if manifest else None
    rejected = False
    accept_reason = '仅当前级视觉审核明确拒绝时可放行'
    if (stopped and job['status']=='failed' and not cleared and stage and stage.get('status')=='failed'
            and manifest.get('status')=='failed' and str(manifest.get('error','')).startswith('本级验收未通过：')):
        try:
            folder=stage_folder(studio,jid,stage['index'])
            review=json.loads((folder/'diagnostics'/'visual-review.json').read_text(encoding='utf-8'))
            rejected=(isinstance(review,dict) and review.get('pass') is False and isinstance(review.get('issues'),list)
                      and all((folder/name).is_file() for name in ('candidate.png','inspection.png','overview.png','plan.json','diagnostics/quality.json')))
            if rejected:
                from upscale_workflow import validate_review_checkpoint
                validate_review_checkpoint(folder,stage,json.loads(job['options']) if isinstance(job['options'],str) else job['options'],with_hash=False)
        except (HTTPException,OSError,ValueError,TypeError):
            rejected=False
            accept_reason='审核或尺寸、配准、覆盖检查点不完整，不能放行'
    reason = ('任务仍在运行或回收中' if job['status'] in ('queued','running','retrying') or (task and not task.done())
              else '只有失败或已取消的任务可以恢复' if job['status'] not in ('failed','cancelled')
              else '缓存已清理，请重新执行任务' if cleared else None)
    return {'can_retry':bool(stopped and not cleared), 'can_accept_review':bool(rejected),
            'level':stage['index'] if stage else None, 'cache_available':cached,
            'retry_label':'从当前检查点重试' if cached else '重新执行', 'reason':reason,
            'retry_reason':reason, 'accept_review_reason':None if rejected else (reason or accept_reason)}


def queue_layout_repair(studio,jid,job,manifest,folder,plan,body):
    """Commit a new geometry revision. The previous workspace remains readable across failures."""
    from tile_layout import compile_tiles, editable_tile, layout_revision, declared_tiles, covered_base_indices
    from upscale_workflow import refresh_totals, local_checkpoint_valid
    from task_progress import restart_detail

    stage=next(s for s in manifest['stages'] if s['index']==body.level)
    from upscale_diagnostics import fingerprint
    if body.layout.get('level')!=body.level or body.layout.get('revision')!=fingerprint(folder):
        raise HTTPException(409,'图块方案已更新，请重新打开诊断画布')
    try:
        tiles=compile_tiles(stage,body.layout.get('tiles'),declared_tiles(plan))
    except ValueError as error:
        raise HTTPException(400,str(error)) from error
    original={t['index']:t for t in declared_tiles(plan)}
    ids={tile['index'] for tile in tiles}
    forced=set(body.tiles)
    if not forced<=ids:raise HTTPException(400,'重绘范围含已移除的图块')
    for tile in tiles:
        i=tile['index']
        if tile!=original.get(i) or not (folder/f'redraw/{i}.png').is_file():forced.add(i)
    covered=covered_base_indices(tiles)
    forced.difference_update(covered)
    if not forced and layout_revision(declared_tiles(plan))==layout_revision(tiles):
        raise HTTPException(400,'尚未编辑切法或选择重绘块')
    options=json.loads(job['options'])
    # The geometry revision can be committed before writing or invalidating any tile checkpoint.
    # If the process stops between the sqlite commit and manifest replacement, load_manifest
    # replays this intent before the worker inspects the stage.
    previous=copy.deepcopy(manifest)
    repair_id=studio.uid()
    source='current' if body.use_current_prompt else body.repair_template_source
    templates=options.get('upscale_prompts',{}).get('templates',{}) if source=='task' else upscale_prompts.load_templates(studio)
    scope={'id':repair_id,'level':body.level,'tiles':sorted(forced),
           'request':(body.repair_request if body.repair_request is not None else body.upscale_injection).strip(),
           'source':source,'template':templates.get('repair',upscale_prompts.DEFAULTS['repair']),
           'append_system':body.append_system,'created':time.time(),'previous_revision':body.layout['revision'],
           'revision':layout_revision(tiles)}
    options.pop('review_approval',None)
    options.pop('repair_selection',None)
    options.setdefault('repair_scopes',[]).append(scope)
    layout={'level':body.level,'tiles':[editable_tile(t) for t in tiles]}
    options['repair_layouts']=[x for x in options.get('repair_layouts',[]) if x['level']!=body.level]+[layout]
    options['recovery_request_id']=repair_id
    active_tiles=[t for t in tiles if t['index'] not in covered]
    edit_images=sum(t['index'] in forced and t.get('mode')!='interpolate' for t in active_tiles)
    review_needed=int(any(t.get('mode')!='interpolate' and (t['index'] in forced or not local_checkpoint_valid(folder,t['index']))
                          for t in active_tiles))
    for current in manifest['stages']:
        if current['index']<body.level:continue
        if current.get('folder'):
            current['donor_folder']=current['folder']
            if current['index']>body.level:
                # Preserve the downstream geometry, including adaptive splits, when its input changes.
                path=stage_folder(studio,jid,current['index'])/'plan.json'
                if path.is_file():current['tiles']=declared_tiles(json.loads(path.read_text(encoding='utf-8')))
                current.pop('force_tiles',None)
        current['status']='pending'
        for key in ('actual_size','return_stats'):current.pop(key,None)
        if current['index']==body.level:
            current.update(tiles=tiles,custom_layout=True,tile_count=len(tiles),layout_epoch=repair_id,
                           force_tiles=sorted(forced))
            previous_images=current.get('calls',{}).get('images',0)
            current['retired_image_calls']=max(0,previous_images+edit_images-sum(t.get('mode')!='interpolate' for t in active_tiles))
            reviews=current.get('calls',{}).get('reviews',0)+review_needed
            current['budget']={'images':previous_images+edit_images,'reviews':reviews,'calls':previous_images+edit_images+reviews,
                               'max_calls':previous_images+edit_images*job['max_attempts']+reviews}
            current['review_budget']=reviews
    manifest.update(status='queued',recovery_request_id=repair_id)
    for key in ('error','actual_size'):manifest.pop(key,None)
    refresh_totals(manifest)
    root=root_for(studio,jid);journal=root/'recovery-journal.json'
    detail=restart_detail(job,{'level':body.level,'tiles':sorted(forced)})
    studio.STORAGE.require(0,'保存切图修复方案')
    save_json(journal,{'id':repair_id,'previous':previous,'next':manifest})
    try:
        with studio.db() as connection:
            changed=connection.execute("""UPDATE jobs SET status='queued',history_deleted=0,options=?,attempt=0,error='',
                started=NULL,finished=NULL,stage='',stage_source='',stage_updated=0,progress_detail=?
                WHERE id=? AND status=?""",(json.dumps(options),json.dumps(detail),jid,job['status'])).rowcount
            if changed!=1:raise HTTPException(409,'任务状态已变化，请刷新')
            save_json(root/'progressive.json',manifest)
    except BaseException:
        load_manifest(studio,jid)
        raise
    journal.unlink(missing_ok=True)
    studio.STORAGE.invalidate();studio.WAKE.set()
    return {'ok':True,'tiles':sorted(forced),'retained_tiles':sorted(ids-forced-covered),'covered_tiles':sorted(covered),'expected_images':edit_images,
            'expected_reviews':review_needed, 'revision':scope['revision']}


def register(app,studio):
    tile_slots=asyncio.Semaphore(2)
    tile_readers=Counter()
    auth=Depends(studio.require_user)

    def stopped(jid):
        job=studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
        if not job:raise HTTPException(404,'任务不存在')
        if not json.loads(job['options']).get('stitch'):raise HTTPException(400,'该任务不是超分任务')
        if job['status'] in ('queued','running','retrying'):raise HTTPException(409,'请等待任务停止后再操作')
        task=studio.JOB_TASKS.get(jid)
        if task and not task.done():raise HTTPException(409,'正在回收任务进程，请稍后重试')
        return job

    def diagnostic(jid,level,editable=False):
        from upscale_diagnostics import render
        from tile_layout import editable_tile, declared_tiles
        with studio.STORAGE.lock:
            stopped(jid);folder=stage_folder(studio,jid,level)
            if not (folder/'plan.json').is_file():raise HTTPException(409,'本级尚无切图检查点')
            studio.STORAGE.require(12*1024*1024,'渲染失败诊断图')
            result=render(folder);studio.STORAGE.invalidate()
            if not editable:return result
            plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'))
            return result|{'layout':{'level':level,'revision':result['version'],
                    'tile_output_limit':plan.get('tile_output_limit',Policy().tile_output_limit),
                    'tiles':[editable_tile(t) for t in declared_tiles(plan)]}}

    @app.get('/api/upscale/jobs/{jid}/diagnostics')
    async def failure_diagnostic(jid:str,level:int=1,session=auth):
        from stitch_workflow import ENGINE_LOCK
        async with ENGINE_LOCK:result=await asyncio.to_thread(diagnostic,jid,level,True)
        images={name:f'/api/upscale/jobs/{jid}/diagnostics/{level}/{result["version"]}/{name}' for name in ('source','raw','affine','top','center-raw','center-affine')}
        if result.get('has_result'):images['result']=f'/api/upscale/jobs/{jid}/diagnostics/{level}/{result["version"]}/result'
        return result|{'images':images}

    @app.get('/api/upscale/jobs/{jid}/diagnostics/{level}/{version}/{artifact}')
    def diagnostic_image(jid:str,level:int,version:str,artifact:str,session=auth):
        from upscale_diagnostics import ARTIFACTS
        if not re.fullmatch('[a-f0-9]{20}',version) or artifact not in ARTIFACTS:raise HTTPException(404)
        path=stage_folder(studio,jid,level)/'diagnostics'/'failure-preview'/version/(artifact+'.webp')
        if not path.is_file():raise HTTPException(404)
        return FileResponse(path,media_type='image/webp',headers={'Cache-Control':'private, no-store'})

    @app.get('/api/upscale/jobs/{jid}/comparison')
    async def compare_tile(jid:str,level:int=1,tile:int=0,session=auth):
        from upscale_diagnostics import tile_comparison
        def prepare():
            with studio.STORAGE.lock:
                stopped(jid);folder=stage_folder(studio,jid,level)
                try:
                    return tile_comparison(folder,tile,lambda:studio.STORAGE.require(3*1024*1024,'准备图块输入输出对比'))
                except (FileNotFoundError,ValueError) as error:raise HTTPException(404,str(error)) from error
                finally:studio.STORAGE.invalidate()
        result=await asyncio.to_thread(prepare)
        base=f'/api/upscale/jobs/{jid}/comparison/{level}/{tile}/{result["version"]}'
        return result|{'images':{'input':base+'/input','output':base+'/output' if result['output_size'] else None}}

    @app.get('/api/upscale/jobs/{jid}/comparison/{level}/{tile}/{version}/{artifact}')
    def compare_image(jid:str,level:int,tile:int,version:str,artifact:str,session=auth):
        if tile<0 or not re.fullmatch('[a-f0-9]{20}',version) or artifact not in ('input','output'):raise HTTPException(404)
        root=stage_folder(studio,jid,level)/'diagnostics'/'tile-comparison'/f'{tile}-{version}'
        path=root/(artifact+'.webp')
        if not (root/'report.json').is_file() or not path.is_file():raise HTTPException(404,'对比预览不存在')
        return FileResponse(path,media_type='image/webp',headers={'Cache-Control':'private, no-store'})

    @app.patch('/api/upscale/jobs/{jid}/injection')
    def update_injection(jid:str,body:TaskInjection,session=auth):
        with studio.STORAGE.lock:
            job=stopped(jid);options=json.loads(job['options'])
            if upscale_prompts.is_versioned(options):raise HTTPException(409,'任务统一要求已随任务冻结。请复制为新任务；选块修复请在失败处理中填写本次修复要求。')
            options['upscale_injection']=body.upscale_injection
            studio.write('UPDATE jobs SET options=? WHERE id=?',(json.dumps(options),jid))
        return {'ok':True}

    @app.post('/api/upscale/jobs/{jid}/recover')
    def recover(jid:str,body:RecoveryRequest,session=auth):
        from task_progress import restart_detail
        with studio.STORAGE.lock:
            job=stopped(jid)
            if job['status'] not in ('failed','cancelled'):
                raise HTTPException(409,'只有失败或已取消的任务可以恢复')
            available=recovery_payload(studio,jid,job)
            if not available['can_retry']:
                raise HTTPException(409,available['reason'] or '当前不能恢复')
            options=json.loads(job['options'])
            manifest=load_manifest(studio,jid)
            previous=copy.deepcopy(manifest)
            previous_approval=options.pop('review_approval',None)
            if previous_approval and manifest:
                for decision in manifest.get('review_decisions',[]):
                    if decision.get('id')==previous_approval.get('id') and decision.get('status')=='queued':
                        decision.update(status='superseded',finished=time.time())
            recovery_id=studio.uid()
            options['recovery_request_id']=recovery_id
            if body.action=='accept_review':
                if not available['can_accept_review']:
                    raise HTTPException(409,'当前没有可放行的视觉审核拒绝')
                level=available['level'];folder=stage_folder(studio,jid,level)
                stage=next(item for item in manifest['stages'] if item['index']==level)
                from upscale_workflow import validate_review_checkpoint
                try: hashes=validate_review_checkpoint(folder,stage,options)
                except ValueError as error:raise HTTPException(409,str(error)) from None
                approval={'id':studio.uid(),'level':level,'folder':stage['folder'],'created':time.time(),**hashes}
                options['review_approval']=approval
                manifest.setdefault('review_decisions',[]).append({**approval,'action':'accept_review','status':'queued'})
            else:
                level=available['level']
            studio.STORAGE.require(0,'恢复超分任务')
            detail=restart_detail(job)
            journal=None
            if manifest:
                manifest.update(status='queued',recovery_request_id=recovery_id);manifest.pop('error',None)
                for stage in manifest['stages']:
                    state=detail.get('level_states',{}).get(str(stage['index']))
                    if state:stage['progress']=state
                root=root_for(studio,jid);journal=root/'recovery-journal.json'
                save_json(journal,{'id':recovery_id,'previous':previous,'next':manifest})
            try:
                with studio.db() as connection:
                    changed=connection.execute("UPDATE jobs SET status='queued',history_deleted=0,options=?,attempt=0,error='',started=NULL,finished=NULL,stage='',stage_source='',stage_updated=0,progress_detail=? WHERE id=? AND status IN ('failed','cancelled')",(json.dumps(options),json.dumps(detail),jid)).rowcount
                    if not changed:raise HTTPException(409,'任务状态已变化，请刷新')
                    if manifest:save_json(root/'progressive.json',manifest)
            except BaseException:
                if journal and journal.exists():
                    with contextlib.suppress(Exception):load_manifest(studio,jid)
                raise
            if journal:
                with contextlib.suppress(OSError):journal.unlink()
            studio.STORAGE.invalidate();studio.WAKE.set()
        return {'ok':True,'action':body.action,'level':level}

    @app.post('/api/upscale/jobs/{jid}/redraw')
    def redraw_tiles(jid:str,body:RepairTiles,session=auth):
        from upscale_diagnostics import invalidate
        from upscale_workflow import sync_stage,refresh_totals
        with studio.STORAGE.lock:
            job=stopped(jid)
            if job['status'] not in ('failed','cancelled') and not (body.layout and job['status']=='succeeded'):
                raise HTTPException(409,'请先等待本任务停止后再重绘')
            folder=stage_folder(studio,jid,body.level);manifest=load_manifest(studio,jid)
            if manifest.get('cache_cleared'):raise HTTPException(409,'缓存已清理，请重新开始任务')
            plan=json.loads((folder/'plan.json').read_text(encoding='utf-8'));indices=sorted(set(body.tiles))
            if body.layout is not None:
                return queue_layout_repair(studio,jid,job,manifest,folder,plan,body)
            if not indices:raise HTTPException(400,'请选择要重绘的图块')
            if not set(indices).issubset({t['index'] for t in plan['tiles']}):raise HTTPException(400,'所选块已变化，请重新打开诊断窗口')
            studio.STORAGE.require(0,'提交选块重绘');repair_id=studio.uid();options=json.loads(job['options'])
            options['repair_selection']={'level':body.level,'tiles':indices}
            source='current' if body.use_current_prompt else body.repair_template_source
            templates=options.get('upscale_prompts',{}).get('templates',{}) if source=='task' else upscale_prompts.load_templates(studio)
            scope={'id':repair_id,'level':body.level,'tiles':indices,'request':(body.repair_request if body.repair_request is not None else body.upscale_injection).strip(),
                   'template':templates.get('repair',upscale_prompts.DEFAULTS['repair']),'source':source,'append_system':body.append_system,'created':time.time()}
            options.setdefault('repair_scopes',[]).append(scope)
            report_path=folder/'diagnostics'/'repair-feedback.json';feedback=json.loads(report_path.read_text(encoding='utf-8')) if report_path.exists() else {}
            # The failure report is computed before removing a checkpoint.
            report=diagnostic(jid,body.level)
            for tile in report['tiles']:
                if tile['index'] in indices:feedback[str(tile['index'])]=tile['reason']
            invalidate(folder,indices,repair_id);save_json(report_path,feedback)
            save_json(folder/'repairs'/repair_id/'request.json',scope)
            def repair_budget(current,current_plan,count):
                adaptive=sum(s.get('calls',1) for s in current_plan.get('adaptive_splits',[]))
                prior=current.get('calls',{})
                images=len(current_plan['tiles'])-len(current_plan.get('smooth_backgrounds',{}))
                current_plan['manual_calls']=max(current_plan.get('manual_calls',0),prior.get('images',0)-images-adaptive+count)
                current['review_budget']=prior.get('reviews',0)+1
                sync_stage(current,current_plan,job['max_attempts'])
            for stage in manifest['stages']:
                if stage['index']<body.level:continue
                if stage['index']>body.level and stage.get('folder'):
                    later=stage_folder(studio,jid,stage['index']);later_plan=json.loads((later/'plan.json').read_text(encoding='utf-8'))
                    invalidate(later,[t['index'] for t in later_plan['tiles']],repair_id)
                    repair_budget(stage,later_plan,len(later_plan['tiles'])-len(later_plan.get('smooth_backgrounds',{})));save_json(later/'plan.json',later_plan)
                stage['status']='pending'
                for key in ('actual_size','return_stats'):stage.pop(key,None)
                if stage['index']==body.level:
                    for index in indices:plan.get('smooth_backgrounds',{}).pop(str(index),None)
                    repair_budget(stage,plan,len(indices));save_json(folder/'plan.json',plan)
            manifest.update(status='queued');manifest.pop('actual_size',None);manifest.pop('error',None)
            refresh_totals(manifest);save_json(root_for(studio,jid)/'progressive.json',manifest)
            from task_progress import restart_detail
            progress_detail=restart_detail(job,{'level':body.level,'tiles':indices})
            for stage in manifest['stages']:
                state=progress_detail.get('level_states',{}).get(str(stage['index']))
                if state:stage['progress']=state
            save_json(root_for(studio,jid)/'progressive.json',manifest)
            studio.write("UPDATE jobs SET status='queued',history_deleted=0,options=?,attempt=0,error='',finished=NULL,started=NULL,stage='',progress_detail=? WHERE id=?",(json.dumps(options),json.dumps(progress_detail),jid))
            studio.STORAGE.invalidate();studio.WAKE.set()
        return {'ok':True,'tiles':indices,'expected_images':len(indices),'expected_reviews':1}

    @app.post('/api/assets/{aid}/upscale-prompt-preview')
    def preview_prompt(aid:str,body:PromptPreview,session=auth):
        source=studio.query('SELECT * FROM assets WHERE id=? AND deleted=0',(aid,),True)
        if not source:raise HTTPException(404,'原图不存在')
        plan=progressive_plan(source['width'],source['height'],body.factor,policy=Policy(max_attempts=studio.setting('max_attempts',3)))
        from tile_layout import apply_layouts
        try:apply_layouts(plan,body.tile_layouts)
        except ValueError as error:raise HTTPException(400,str(error)) from error
        stage=next((s for s in plan['stages'] if s['index']==body.level),None)
        if not stage:raise HTTPException(400,'所选倍率不包含本级')
        from stitch_planner import execution_plan
        current=execution_plan(stage)
        tile=next((t for t in current['tiles'] if t['index']==body.tile),None)
        if tile is None:raise HTTPException(400,'图块不存在')
        origin=studio.query('SELECT prompt,polished_prompt FROM jobs WHERE id=?',(source.get('job_id'),),True) if source.get('job_id') else None
        context=body.source_description if body.source_description is not None else ((origin.get('polished_prompt') or origin['prompt']) if origin else '')
        options={'upscale_prompts':upscale_prompts.snapshot(studio,body.upscale_policy),'upscale_requirements':body.upscale_requirements,
                 'stitch':body.factor,'source_description':context,'model':studio.setting('model',studio.MODEL),'effort':studio.setting('effort',studio.EFFORT)}
        return upscale_prompts.compile_image(options,current,tile,context,body.level)|{'review':upscale_prompts.compile_review(options,current,context,body.level)}

    def upscale_job(jid):
        job=studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
        if not job:raise HTTPException(404,'任务不存在')
        options=json.loads(job['options'])
        if not options.get('stitch'):raise HTTPException(400,'该任务不是超分任务')
        return job,options

    def call_records(jid):
        # Only generated call request records, never arbitrary paths from the client.
        root=root_for(studio,jid)
        paths=list((root/'calls').glob('*/request.json'))
        paths.extend(root.glob('stages/*/calls/*/request.json'))
        records=[]
        for path in paths:
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):continue
            with contextlib.suppress(OSError,ValueError):
                value=json.loads(path.read_text(encoding='utf-8'))
                if not isinstance(value,dict) or not isinstance(value.get('worker_instruction'),str):continue
                relative=path.relative_to(root).as_posix();identifier=upscale_prompts.digest(relative)[:24]
                records.append((identifier,path,value))
        return sorted(records,key=lambda r:(r[2].get('created',0),r[0]),reverse=True)

    @app.get('/api/upscale/jobs/{jid}/prompt-snapshot')
    def prompt_snapshot(jid:str,session=auth):
        job,options=upscale_job(jid)
        return {'available':upscale_prompts.is_versioned(options),'snapshot':options.get('upscale_prompts'),
                'requirements':upscale_prompts.task_requirements(options),'source_description':options.get('source_description',''),
                'repair_scopes':options.get('repair_scopes',[]),'legacy_message':'旧任务未保存完整拼接快照，可查看留存的实际调用记录。' if not upscale_prompts.is_versioned(options) else None}

    @app.get('/api/upscale/jobs/{jid}/calls')
    def prompt_calls(jid:str,limit:int=30,offset:int=0,session=auth):
        upscale_job(jid);records=call_records(jid);start=max(0,offset)
        return {'total':len(records),'items':[{'id':identifier,'kind':value.get('kind'),'created':value.get('created'),
                'expected_size':value.get('expected_size'),'scope':(value.get('prompt_metadata') or {}).get('scope'),
                'snapshot_revision':(value.get('prompt_metadata') or {}).get('snapshot_revision')} for identifier,path,value in records[start:start+min(100,max(1,limit))]]}

    @app.get('/api/upscale/jobs/{jid}/calls/{identifier}')
    def prompt_call(jid:str,identifier:str,session=auth):
        upscale_job(jid)
        if not re.fullmatch('[a-f0-9]{24}',identifier):raise HTTPException(404,'调用记录不存在')
        record=next((value for key,path,value in call_records(jid) if key==identifier),None)
        if record is None:raise HTTPException(404,'调用记录不存在或缓存已清理')
        return {'id':identifier,**{key:record.get(key) for key in ('kind','expected_size','worker_instruction','model','effort','created','prompt_metadata')}}

    @app.exception_handler(StorageFull)
    async def storage_full(request,error):return JSONResponse({'detail':str(error)},status_code=507)

    @app.get('/api/assets/{aid}/upscale-plan')
    def estimate(aid:str,factor:int=4,editable:bool=False,session=auth):
        source=studio.query('SELECT * FROM assets WHERE id=? AND deleted=0',(aid,),True)
        if not source:raise HTTPException(404,'原图不存在')
        try:plan=progressive_plan(source['width'],source['height'],factor,policy=Policy(max_attempts=studio.setting('max_attempts',3)))
        except PlanError as error:raise HTTPException(400,str(error)) from error
        value=public_plan(plan)
        if editable:
            from stitch_planner import iter_tiles
            from tile_layout import editable_tile
            for stage,full in zip(value['stages'],plan['stages']):
                stage['tiles']=[editable_tile(t) for t in iter_tiles(full)]
        value['source']=studio.serialize_asset(source)
        for stage in value['stages']:stage['workspace_bytes_estimate']=math.prod(stage['output_size'])*7
        return value

    @app.get('/api/upscale/jobs')
    def jobs(limit:int=30,offset:int=0,session=auth):
        rows=studio.query("SELECT * FROM jobs WHERE history_deleted=0 AND COALESCE(json_extract(options,'$.stitch'),0)>0 ORDER BY created DESC LIMIT ? OFFSET ?",(min(100,max(1,limit)),max(0,offset)))
        result=[]
        for row in rows:
            value=studio.serialize_job(row);manifest=load_manifest(studio,row['id'])
            value['upscale_summary']={key:manifest.get(key) for key in ('budget','calls','actual_size','cache_cleared')} if manifest else None
            result.append(value)
        return {'items':result,'total':studio.query("SELECT COUNT(*) AS n FROM jobs WHERE history_deleted=0 AND COALESCE(json_extract(options,'$.stitch'),0)>0",one=True)['n']}

    @app.get('/api/upscale/jobs/{jid}')
    def detail(jid:str,session=auth):
        value=studio.get_job(jid,session)
        if not value['options'].get('stitch'):raise HTTPException(400,'该任务不是超分任务')
        value['upscale_plan']=plan_payload(studio,jid,value)
        value['cache_bytes']=tree_bytes(root_for(studio,jid))
        value['cache_clearable']=value['status'] not in ('queued','running','retrying')
        value['recovery']=recovery_payload(studio,jid)
        return value

    @app.get('/api/upscale/jobs/{jid}/stages/{index}/{artifact}')
    def stage_artifact(jid:str,index:int,artifact:str,session=auth):
        files={'preview':'preview.png','layout':'layout.png','result':'overview.png','inspection':'inspection.png'}
        if artifact not in files:raise HTTPException(404)
        path=stage_folder(studio,jid,index)/files[artifact]
        if not path.is_file():raise HTTPException(404,'预览尚未生成')
        return FileResponse(path,media_type='image/png',headers={'Cache-Control':'no-store'})

    def read_tile(aid,level,x,y,cancelled):
        with studio.STORAGE.lock:
            asset=studio.query('SELECT path,width,height FROM assets WHERE id=?',(aid,),True)
            if not asset:raise HTTPException(404)
            tile_readers[aid]+=1
        try:
            maximum=math.ceil(math.log2(max(asset['width'],asset['height'])))
            if not 0<=level<=maximum or min(x,y)<0:raise HTTPException(404)
            divisor=2**(maximum-level)
            if x>=math.ceil(asset['width']/divisor/512) or y>=math.ceil(asset['height']/divisor/512):
                raise HTTPException(404)
            existing=studio.DATA/'previews'/aid/'image_files'/str(level)/f'{x}_{y}.webp'
            if existing.is_file():
                return existing.read_bytes()
            return imaging.preview_tile(asset['path'],divisor,x,y,cancelled)
        finally:
            with studio.STORAGE.lock:
                tile_readers[aid]-=1
                if not tile_readers[aid]:del tile_readers[aid]

    @app.get('/api/assets/{aid}/tiles/{level}/{x}/{y}')
    async def tile(request:Request,aid:str,level:int,x:int,y:int,session=auth):
        if not re.fullmatch('[a-f0-9]{32}',aid):raise HTTPException(404)
        async with tile_slots:
            if await request.is_disconnected():
                return Response(status_code=204)
            cancelled=Event()
            work=asyncio.create_task(asyncio.to_thread(read_tile,aid,level,x,y,cancelled))
            try:
                while not work.done():
                    done,_=await asyncio.wait((work,),timeout=.1)
                    if not done and await request.is_disconnected():cancelled.set()
                data=work.result()
            except InterruptedError:
                return Response(status_code=204)
            except asyncio.CancelledError:
                cancelled.set()
                with contextlib.suppress(InterruptedError):
                    await asyncio.shield(work)
                raise
        return Response(data,media_type='image/webp',headers={'Cache-Control':'private, no-store'})

    def task_clearable(job):
        task = studio.JOB_TASKS.get(job['id'])
        return job['status'] in ('succeeded','failed','cancelled') and not (task and not task.done())

    @app.get('/api/storage')
    def storage_status(session=auth):
        return storage_report(studio, task_clearable)

    def job_threads(job):
        log = studio.DATA/'jobs'/job['id']/'events.jsonl'
        threads = [job.get('thread_id','')]
        if log.is_file() and log.resolve() == log:
            with log.open(encoding='utf-8', errors='replace') as stream:
                for line in stream:
                    with contextlib.suppress(ValueError, AttributeError):
                        event = json.loads(line)
                        if event.get('type') == 'thread.started':
                            threads.append(event.get('thread_id',''))
        return {thread for thread in threads if isinstance(thread,str) and re.fullmatch(r'[A-Za-z0-9_-]{10,100}',thread)}

    def protected_threads():
        running = studio.query("SELECT id,thread_id,status FROM jobs WHERE status IN ('queued','running','retrying')")
        tracked = set(studio.JOB_TASKS).difference(job['id'] for job in running)
        for jid in tracked:
            job = studio.query('SELECT id,thread_id,status FROM jobs WHERE id=?', (jid,), True)
            if job and not task_clearable(job):
                running.append(job)
        return set().union(*(job_threads(job) for job in running))

    def clear_cache_files(job, protected):
        if not task_clearable(job):
            raise HTTPException(409,'等待或运行中的任务不能清理缓存')
        jid = job['id']
        root = root_for(studio,jid)
        options = json.loads(job['options'])
        if not options.get('stitch'):
            raise HTTPException(400,'该任务不是超分任务')
        if root.resolve() != root:
            raise HTTPException(409,'任务缓存路径无效')
        base = root/'base.png'
        if base.is_file() and not options.get('source_asset_id'):
            if base.resolve() != base:
                raise HTTPException(409,'任务原图路径无效')
            asset,_ = studio.store_image_path(base,f'超分原图-{jid[:8]}.png','generated',jid)
            options['source_asset_id'] = asset['id']
            studio.write('UPDATE jobs SET options=? WHERE id=?',(json.dumps(options),jid))
        manifest = load_manifest(studio,jid)
        if manifest:
            manifest.update(cache_cleared=True,cache_cleared_at=time.time())
            save_json(root/'progressive.json',manifest)
        if root.exists():
            for item in root.iterdir():
                if item.name != 'progressive.json':
                    studio.STORAGE.remove(item)
        # Match only threads recorded for this task, and keep returns shared with a live job.
        homes = studio.codex_accounts.all_homes(studio) if hasattr(studio, 'codex_accounts') else [studio.CODEX_HOME]
        for thread in job_threads(job) - protected:
            for home in homes:
                studio.STORAGE.remove(home / 'generated_images' / thread)

    def clear_cache(jid):
        with studio.STORAGE.lock:
            job = studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
            if not job:
                raise HTTPException(404,'任务不存在')
            before = studio.STORAGE.usage(True)['bytes']
            clear_cache_files(job, protected_threads())
            storage = studio.STORAGE.usage(True)
            return {'ok':True,'released_bytes':max(0,before-storage['bytes']),'storage':storage}

    @app.post('/api/upscale/jobs/{jid}/clear-cache')
    async def clear_task_cache(jid:str,session=auth):
        root_for(studio,jid)
        return await asyncio.to_thread(clear_cache,jid)

    def clear_all_caches():
        with studio.STORAGE.lock:
            before = storage_report(studio, task_clearable)
            protected = protected_threads()
            cleared, skipped, failed = [], [], []
            for entry in before['tasks']:
                jid = entry['id']
                job = studio.query('SELECT * FROM jobs WHERE id=?',(jid,),True)
                if not job or not task_clearable(job):
                    skipped.append(jid)
                    continue
                try:
                    clear_cache_files(job, protected)
                except (HTTPException,StorageFull,OSError,ValueError):
                    failed.append(jid)
                else:
                    cleared.append(jid)
            storage = storage_report(studio, task_clearable)
            return {'ok':not failed,'cleared_ids':cleared,'skipped_ids':skipped,'failed_ids':failed,
                    'released_bytes':max(0,before['bytes']-storage['bytes']),'storage':storage}

    @app.post('/api/storage/clear-cache')
    async def clear_task_caches(body:ConfirmCacheClear,session=auth):
        return await asyncio.to_thread(clear_all_caches)

    def purge_trash():
        with studio.STORAGE.lock:
            active=studio.query("SELECT id,refs,options,outputs FROM jobs WHERE status IN ('queued','running','retrying')")
            protected=set(tile_readers)
            for job in active:
                protected.update(json.loads(job['refs']));protected.update(json.loads(job['outputs']))
                if source:=json.loads(job['options']).get('source_asset_id'):protected.add(source)
            deleted_groups=studio.query("""WITH RECURSIVE trashed(id) AS (SELECT id FROM folders WHERE deleted=1
                UNION SELECT f.id FROM folders f JOIN trashed t ON f.parent_id=t.id) SELECT id FROM trashed
                UNION SELECT id FROM collections WHERE deleted=1""")
            group_ids={g['id'] for g in deleted_groups}
            all_assets=studio.query('SELECT * FROM assets')
            retained_origins={a['job_id'] for a in all_assets if a['folder_id'] and a['folder_id'] not in group_ids and not a['deleted']}
            removed_jobs=[j for j in studio.query('SELECT * FROM jobs') if j['collection_id'] in group_ids
                          and j['id'] not in retained_origins and j['status'] not in ('queued','running','retrying')]
            removed_job_ids={j['id'] for j in removed_jobs}
            candidates=[a for a in all_assets if a['deleted'] or a['folder_id'] in group_ids
                        or (not a['folder_id'] and a['job_id'] in removed_job_ids)]
            assets=[a for a in candidates if a['id'] not in protected]
            removed={a['id'] for a in assets};released=0
            # Keep assets used by another live job unless they were explicitly trashed.
            for job in studio.query('SELECT id,refs,options FROM jobs'):
                if job['id'] in removed_job_ids:continue
                refs=set(json.loads(job['refs']));source=json.loads(job['options']).get('source_asset_id')
                for asset in assets:
                    if not asset['deleted'] and (asset['id'] in refs or asset['id']==source):removed.discard(asset['id'])
            assets=[a for a in assets if a['id'] in removed]
            with studio.db() as connection:
                for table in ('templates','prompts'):
                    for row in connection.execute(f'SELECT id,refs FROM {table}').fetchall():
                        refs=[aid for aid in json.loads(row['refs']) if aid not in removed]
                        connection.execute(f'UPDATE {table} SET refs=? WHERE id=?',(json.dumps(refs),row['id']))
                for row in connection.execute('SELECT id,refs,outputs FROM jobs').fetchall():
                    connection.execute('UPDATE jobs SET refs=?,outputs=? WHERE id=?',
                                       (json.dumps([a for a in json.loads(row['refs']) if a not in removed]),
                                        json.dumps([a for a in json.loads(row['outputs']) if a not in removed]),row['id']))
                for asset in assets:connection.execute('DELETE FROM assets WHERE id=?',(asset['id'],))
                for job in removed_jobs:
                    connection.execute('DELETE FROM generation_calls WHERE job_id=?',(job['id'],))
                    connection.execute('DELETE FROM attempts WHERE job_id=?',(job['id'],));connection.execute('DELETE FROM jobs WHERE id=?',(job['id'],))
                connection.execute('DELETE FROM collections WHERE deleted=1 AND NOT EXISTS(SELECT 1 FROM jobs WHERE jobs.collection_id=collections.id)')
                # Keep protected material and its ancestors in the trash until its active job ends.
                empty_groups=[r[0] for r in connection.execute("""WITH RECURSIVE keep(id) AS (
                    SELECT folder_id FROM assets WHERE folder_id IS NOT NULL
                    UNION SELECT COALESCE(json_extract(j.options,'$.folder_id'),f.id,j.collection_id,'untemplated')
                    FROM jobs j LEFT JOIN folders f ON f.template_id=j.template_id WHERE j.status IN ('queued','running','retrying')
                    UNION SELECT 'untemplated' UNION SELECT f.parent_id FROM folders f JOIN keep k ON f.id=k.id
                    WHERE f.parent_id IS NOT NULL)
                    SELECT id FROM folders WHERE id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT id FROM keep)""",
                    (json.dumps(list(group_ids)),))]
                folder_ids=(json.dumps(empty_groups),)
                connection.execute("""DELETE FROM templates WHERE id IN (SELECT template_id FROM folders
                    WHERE id IN (SELECT value FROM json_each(?)))""",folder_ids)
                connection.execute("DELETE FROM folders WHERE id IN (SELECT value FROM json_each(?))",folder_ids)
            for asset in assets:
                released+=studio.STORAGE.remove(asset['path'])
                for suffix in ('.webp','-preview.webp'):released+=studio.STORAGE.remove(studio.DATA/'thumbs'/f"{asset['id']}{suffix}")
                released+=studio.STORAGE.remove(studio.DATA/'previews'/asset['id'])
            for job in removed_jobs:released+=studio.STORAGE.remove(studio.DATA/'jobs'/job['id'])
            with contextlib.closing(sqlite3.connect(studio.DATA/'studio.sqlite3',timeout=20)) as connection:
                connection.execute('PRAGMA wal_checkpoint(TRUNCATE)');connection.execute('VACUUM')
            studio.STORAGE.invalidate()
            return {'ok':True,'assets':len(assets),'removed_ids':list(removed),'jobs':len(removed_jobs),'protected_assets':len(candidates)-len(assets),
                    'released_bytes':released,'storage':studio.STORAGE.usage(True)}

    @app.post('/api/storage/empty-trash')
    async def empty_trash(body:ConfirmTrash,session=auth):return await asyncio.to_thread(purge_trash)
