"""Isolated browser fixture. Real scheduler, image files, diagnostics and blends; deterministic model boundary."""
import argparse
import hashlib
import os
import sys
import tempfile
from pathlib import Path

import cv2
from PIL import Image
import uvicorn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    with tempfile.TemporaryDirectory(prefix='tile-browser-') as directory:
        os.environ['STUDIO_DATA'] = directory
        os.environ['CODEX_BIN'] = 'local-fixture'
        import app as studio
        import upscale_workflow
        from test_stitch_engine import texture

        async def command(*args, **kwargs):
            return (0, 'fixture session') if 'debug' not in args else (1, '')

        rejected = set()
        async def model(studio, jid, folder, name, instruction, references, model, effort,
                        phase, done, units, image=True, on_progress=None, expected_size=None, prompt_metadata=None):
            studio.record_cli_call(image)
            if not image:
                if jid not in rejected:
                    rejected.add(jid)
                    return '{"pass":false,"issues":["验收样例 · 中心接缝需要检查"]}'
                return '{"pass":true,"issues":[]}'
            destination = Path(folder) / 'calls' / name / 'output.png'
            destination.parent.mkdir(parents=True, exist_ok=True)
            with Image.open(references[0]) as source:
                source.resize(tuple(expected_size), Image.Resampling.BICUBIC).save(destination)
            return destination

        studio.command = command
        upscale_workflow.cli_call = model
        studio.initialize()
        source = Path(directory) / 'fixture.png'
        Image.fromarray(cv2.cvtColor(texture(512,384), cv2.COLOR_BGR2RGB)).save(source)
        asset, _ = studio.store_image_path(source, '纹理与接缝.png')
        with studio.db() as db:
            db.execute("INSERT INTO users VALUES(1,'qa','unused',0)")
            db.execute("INSERT INTO sessions VALUES(?,?,0,?)",
                       (hashlib.sha256(b'tile-browser-session').hexdigest(), 'tile-browser-csrf', studio.now()+86400))
        print('asset', asset['id'], flush=True)
        server = uvicorn.Server(uvicorn.Config(studio.app,host='127.0.0.1',port=args.port,log_level='warning'))
        @studio.app.get('/__tile_fixture_stop')
        def stop():
            server.should_exit = True
            return {}
        server.run()

if __name__=='__main__':
    main()
