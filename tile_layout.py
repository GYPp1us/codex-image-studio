"""Editable stage layouts, expressed in integer pixels of the stage input."""
from __future__ import annotations

import hashlib
import json


def editable_tile(tile):
    return {key: tile.get(key, default) for key, default in (
        ('index', None), ('core', None), ('box', None), ('mode', 'auto'), ('note', ''), ('patch', False))}


def layout_revision(tiles):
    # Base tiles have stable identities; the order of overlaid patches is significant.
    payload = json.dumps([editable_tile(tile) for tile in tiles], sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(payload.encode()).hexdigest()


def covered_base_indices(tiles):
    """Find base cores fully owned by the union of patch cores (not their context boxes)."""
    patches=[t['core'] for t in tiles if t.get('patch')]
    covered=set()
    if not patches:return covered
    for tile in tiles:
        if tile.get('patch'):continue
        l,t,r,b=tile['core']
        cuts=[(max(l,x),max(t,y),min(r,u),min(b,v)) for x,y,u,v in patches
              if x<r and u>l and y<b and v>t]
        if not cuts:continue
        # Every vertical strip must have a continuous union from top to bottom.
        xs=sorted({l,r,*[x for box in cuts for x in (box[0],box[2])]})
        for x,next_x in zip(xs,xs[1:]):
            edge=t
            for y,v in sorted((y,v) for x0,y,x1,v in cuts if x0<=x and x1>=next_x):
                if y>edge:break
                edge=max(edge,v)
            if edge<b:break
        else:covered.add(tile['index'])
    return covered


def declared_tiles(plan):
    """Restore the editable geometry including cores superseded by patches."""
    return [*plan['tiles'],*plan.get('covered_tiles',())]


def entirely_local(layouts, factor):
    """Whether the submitted geometry declares a local-only execution for every stage."""
    if not layouts or factor not in (4,16,64):return False
    expected=set(range(1,{4:1,16:2,64:3}[factor]+1))
    levels=set()
    try:
        for stage in layouts:
            tiles=stage['tiles']
            if not isinstance(tiles,list) or not tiles:return False
            covered=covered_base_indices(tiles)
            if any(t.get('mode')!='interpolate' and t['index'] not in covered for t in tiles):return False
            levels.add(stage['level'])
    except (KeyError,ValueError,TypeError,AttributeError):
        # Actual schema and geometry errors are reported at submission validation.
        return False
    return levels==expected

def validate_partition(rectangles, width, height):
    """Prove exact coverage without allocating memory proportional to the image."""
    events, edges = [], set()
    area = 0
    for x0, y0, x1, y1 in rectangles:
        area += (x1 - x0) * (y1 - y0)
        events.extend(((x0, 1, y0, y1), (x1, -1, y0, y1)))
        edges.update((y0, y1))
    if area != width * height:
        raise ValueError('基础图块的核心未完整铺满画布或彼此重叠')
    edges = sorted(edges)
    positions = {y: i for i, y in enumerate(edges)}
    n = len(edges) - 1
    maximum = [0] * (4 * n + 4)
    lazy = maximum.copy()

    def add(node, left, right, lo, hi, delta):
        if lo <= left and right <= hi:
            maximum[node] += delta
            lazy[node] += delta
            return
        mid = (left + right) // 2
        if lo <= mid:
            add(node * 2, left, mid, lo, hi, delta)
        if hi > mid:
            add(node * 2 + 1, mid + 1, right, lo, hi, delta)
        maximum[node] = lazy[node] + max(maximum[node * 2], maximum[node * 2 + 1])

    events.sort()
    for i, (x, delta, y0, y1) in enumerate(events):
        add(1, 0, n - 1, positions[y0], positions[y1] - 1, delta)
        if (i + 1 == len(events) or events[i + 1][0] != x) and maximum[1] > 1:
            raise ValueError('基础图块的核心相互重叠，跨缝重绘请使用补丁块')


def compile_tiles(stage, requested, previous):
    """Validate public input. Derive output geometry and keep legacy identities intact."""
    width, height = stage['input_size']
    existing = {t['index']: t for t in previous}
    if not isinstance(requested, list) or not 1 <= len(requested) <= 100_000:
        raise ValueError('每级必须包含 1 至 100000 个图块')
    seen, compiled, cores = set(), [], []
    for position, item in enumerate(requested):
        if not isinstance(item, dict):
            raise ValueError('图块格式无效')
        tile = editable_tile(item)
        index, core, box = tile['index'], tile['core'], tile['box']
        if type(index) is not int or not 0 <= index <= 2147483647 or index in seen:
            raise ValueError('图块编号无效或重复')
        seen.add(index)
        if any(not isinstance(v, list) or len(v) != 4 or any(type(x) is not int for x in v) for v in (core, box)):
            raise ValueError(f'第 {index + 1} 块坐标必须是四个整数像素')
        x, y, r, b = core
        l, t, u, v = box
        if not (0 <= l <= x < r <= u <= width and 0 <= t <= y < b <= v <= height):
            raise ValueError(f'第 {index + 1} 块超出画布或核心超出裁切范围')
        if tile['mode'] not in ('auto', 'model', 'interpolate') or type(tile['patch']) is not bool:
            raise ValueError('图块处理方式无效')
        if not isinstance(tile['note'], str) or len(tile['note']) > 4000:
            raise ValueError('每块的补充说明最多为 4000 字')
        original = existing.get(index)
        unchanged = original is not None and editable_tile(original) == tile
        if not unchanged:
            if (u-l)*(v-t)*4 > stage['tile_output_limit']:
                raise ValueError(f'第 {index + 1} 块超过单块安全像素预算，请缩小或拆分')
            if (x > 0 and l == x or r < width and r == u or y > 0 and t == y or b < height and b == v):
                raise ValueError(f'第 {index + 1} 块在内部边界缺少重叠上下文')
        if not tile['patch']:
            cores.append(core)
        compiled.append(original if unchanged else {
            **tile, 'row': original.get('row', 0) if original else 0,
            'column': original.get('column', position) if original else position,
            'corner': [2*l, 2*t], 'size': [2*(u-l), 2*(v-t)]})
    validate_partition(cores, width, height)
    return compiled


def apply_layouts(manifest, layouts):
    """Overlay explicit stage choices on the same default used by the executor."""
    from stitch_planner import iter_tiles

    by_level = {s['index']: s for s in manifest['stages']}
    levels = set()
    for layout in layouts or ():
        level = layout.get('level')
        if type(level) is not int or level not in by_level or level in levels:
            raise ValueError('切图方案包含重复或不存在的级别')
        levels.add(level)
        stage = by_level[level]
        tiles = compile_tiles(stage, layout.get('tiles'), iter_tiles(stage))
        stage['tiles'] = tiles
        stage['tile_count'] = len(tiles)
        stage['custom_layout'] = True
        covered=covered_base_indices(tiles)
        images = sum(tile.get('mode') != 'interpolate' and tile['index'] not in covered for tile in tiles)
        reviews = int(images > 0)
        stage['budget'] = dict(images=images, reviews=reviews, calls=images+reviews,
                               max_calls=images*manifest['policy']['max_attempts']+reviews)
    if levels:
        manifest['budget'] = {k: sum(s['budget'][k] for s in by_level.values()) for k in manifest['budget']}
    return manifest
