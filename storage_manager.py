"""Workspace accounting and bounded file operations; no database or UI imports."""
from __future__ import annotations

import contextlib
import os
import shutil
import threading
import time
from pathlib import Path
from stat import S_ISREG,S_ISLNK


class StorageFull(RuntimeError):
    pass


def linked(path):
    return path.is_symlink() or getattr(path,'is_junction',lambda:False)()


def tree_bytes(path,seen=None,on_file=None):
    seen=seen if seen is not None else set()
    path=Path(path)
    try:metadata=path.lstat()
    except OSError:return 0
    if S_ISLNK(metadata.st_mode) or linked(path):return 0
    if S_ISREG(metadata.st_mode):
        identity=(metadata.st_dev,metadata.st_ino)
        if identity in seen:return 0
        seen.add(identity)
        if on_file:on_file(path,metadata.st_size)
        return metadata.st_size
    total=0
    for root,dirs,files in os.walk(path,followlinks=False):
        dirs[:]=[d for d in dirs if not linked(Path(root)/d)]
        if on_file:
            dirs.sort()
            files.sort()
        for name in files:
            if name.startswith('_link_probe_'):
                continue
            item=Path(root)/name
            with contextlib.suppress(FileNotFoundError,PermissionError):
                if not linked(item):
                    stat=item.stat();identity=(stat.st_dev,stat.st_ino)
                    if S_ISREG(stat.st_mode) and identity not in seen:
                        total+=stat.st_size;seen.add(identity)
                        if on_file:on_file(item,stat.st_size)
    return total


class Storage:
    def __init__(self,root,get_limit):
        self.root=Path(root).resolve();self.get_limit=get_limit
        self.lock=threading.RLock();self._cached=None;self._time=0

    def invalidate(self):self._cached=None

    def usage(self,fresh=False,on_file=None):
        with self.lock:
            if not fresh and not on_file and self._cached and time.monotonic()-self._time<5:
                limit=self.get_limit();cached=self._cached
                return {**cached,'limit_bytes':limit,'available_bytes':min(cached['free_bytes'],max(0,limit-cached['bytes'])) if limit else cached['free_bytes']}
            seen=set()
            groups={name:tree_bytes(self.root/name,seen,on_file) for name in ('assets','thumbs','previews','jobs','tmp')}
            groups['database']=sum(tree_bytes(self.root/name,seen,on_file) for name in ('studio.sqlite3','studio.sqlite3-wal','studio.sqlite3-shm'))
            runtime_bytes=tree_bytes(self.root/'codex'/'generated_images',seen,on_file)
            accounts_root=self.root/'codex-accounts'
            if accounts_root.is_dir() and not linked(accounts_root):
                for entry in accounts_root.iterdir():
                    if entry.is_dir() and not linked(entry):
                        runtime_bytes+=tree_bytes(entry/'generated_images',seen,on_file)
            groups['runtime_images']=runtime_bytes
            total=sum(groups.values());disk=shutil.disk_usage(self.root);limit=self.get_limit()
            value={'bytes':total,'limit_bytes':limit,'free_bytes':disk.free,'disk_total_bytes':disk.total,'disk_used_bytes':disk.used,
                   'available_bytes':min(disk.free,max(0,limit-total)) if limit else disk.free,'groups':groups}
            self._cached=value;self._time=time.monotonic()
            return value

    def require(self,additional=0,reason='保存图片'):
        with self.lock:
            value=self.usage(True);limit=value['limit_bytes']
            if limit and value['bytes']+additional>limit:
                raise StorageFull(f'存储限额不足，无法{reason}。请清空回收站、清理任务缓存或调整存储上限。')
            if additional>value['free_bytes']:
                raise StorageFull(f'磁盘可用空间不足，无法{reason}')

    def inside(self,path):
        resolved=Path(path).resolve()
        if resolved==self.root or not resolved.is_relative_to(self.root):
            raise ValueError('拒绝操作存储目录之外的路径')
        return resolved

    def remove(self,path):
        path=Path(path)
        if linked(path):
            # Never follow directory symlinks during recursive cleanup.
            parent=path.parent.resolve()
            if parent!=self.root and not parent.is_relative_to(self.root):raise ValueError('拒绝操作存储目录之外的路径')
            if getattr(path,'is_junction',lambda:False)():path.rmdir()
            else:path.unlink()
            self.invalidate();return 0
        resolved=self.inside(path);size=tree_bytes(resolved)
        if resolved.is_dir():shutil.rmtree(resolved)
        elif resolved.exists():resolved.unlink()
        self.invalidate();return size
