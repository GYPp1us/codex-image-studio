"""Run the real workbench on loopback with disposable gallery data for browser QA."""
import argparse
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

from PIL import Image
import uvicorn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18788)
    parser.add_argument("--rc2", action="store_true")
    parser.add_argument("--channels", action="store_true")
    parser.add_argument("--viewer", action="store_true")
    parser.add_argument("--index", action="store_true")
    parser.add_argument("--mobile", action="store_true")
    args = parser.parse_args()
    sys.path.insert(0, os.environ.get("STUDIO_QA_APP_ROOT") or str(Path(__file__).resolve().parents[1]))
    with tempfile.TemporaryDirectory(prefix="studio-library-qa-") as temp:
        os.environ["STUDIO_DATA"] = temp
        os.environ["CODEX_BIN"] = "image-studio-qa-unavailable"
        import app as studio
        if args.rc2:
            async def probe(provider):
                if provider.api_key != "fixture-provider-key":
                    return {"status": "failed", "message": "供应商拒绝访问，请检查 API 密钥或权限"}
                return {"status": "ok", "message": "连接成功，模型已在目录中找到", "elapsed_ms": 162}
            studio.image_provider.probe = probe
            async def complete(provider, instructions, prompt, references=(), test=False):
                from image_backend import PolishResult
                return PolishResult("OK", {"response_model": provider.model})
            studio.text_provider.complete = complete
        if args.channels:
            from channel_test_gateway import install
            install()
        studio.initialize()
        studio.set_setting("paused", not args.channels)
        image = Path(temp)/"assets"/"fixture.png"
        Image.new("RGB",(112,140),(66,105,121)).save(image)
        with studio.db() as c:
            c.execute("INSERT INTO users VALUES (1,'qa','unused',0)")
            c.execute("INSERT INTO sessions VALUES (?,?,0,?)",(hashlib.sha256(b'fixture-local-session').hexdigest(),'fixture-csrf',studio.now()+86400))
            for t in ("A","B"):
                c.execute("INSERT INTO templates(id,title,text,created,updated) VALUES (?,?,?,1000,1000)",(t,t,"配方 "+t))
            c.executemany("INSERT INTO folders(id,name,created) VALUES (?,?,?)",((f"g{i}",f"目录 {i}",i) for i in range(0 if args.mobile else 197)))
            if args.index:
                c.executemany("UPDATE folders SET parent_id=? WHERE id=?",
                              (("tpl-A","g196"),("g196","g195"),("g195","g194")))
                c.executemany("UPDATE folders SET parent_id='g192' WHERE id=?", ((f"g{i}",) for i in range(42)))
            c.execute("""INSERT INTO jobs(id,batch_id,status,collection_id,template_id,prompt,refs,options,created)
                VALUES ('source','batch','succeeded','tpl-A','A','月色','[]',?,0)""",(json.dumps({"stitch":0,"ratio":"1:1","template_title":"A"}),))
            for i in range(6 if args.mobile else 5000):
                folder='tpl-A' if i<150 else 'g'+str(i%197)
                c.execute("""INSERT INTO assets(id,kind,path,name,width,height,bytes,created,job_id,folder_id,origin_template_id)
                    VALUES (?,'generated',?,?,112,140,?,?,?, ?,?)""",
                    (f"{i+1:032x}",str(image),f"a{i+1}",image.stat().st_size,5000-i,'source' if i<150 else None,folder,'A' if i<150 else ''))
        if args.mobile:
            # A multi-chunk original exercises the native streaming bridge and file extension.
            mobile_image=Path(temp)/'assets'/'mobile-noise.png'
            Image.effect_noise((960,768),60).convert('RGB').save(mobile_image)
            with studio.db() as c:
                c.execute("UPDATE assets SET path=?,name=?,width=960,height=768,bytes=? WHERE id=?",
                          (str(mobile_image),'mobile-download-qa',mobile_image.stat().st_size,f'{1:032x}'))
        if args.viewer:
            from PIL import ImageDraw
            edge = 4100
            texture = Image.effect_noise((400, 400), 50).resize((1600, 1600))
            picture = Image.new("RGB", (edge, edge))
            picture.paste(texture.convert("RGB"), (1200, 1200))
            previews = {size: picture.resize((size, size)) for size in (128, 1600)}
            with studio.db() as c:
                c.execute("DELETE FROM assets")
                c.execute("DELETE FROM folders")
                c.execute("INSERT INTO folders(id,name,created) VALUES ('gallery','压力图库',1)")
                c.execute("""INSERT INTO jobs(id,batch_id,status,collection_id,prompt,refs,options,created)
                             VALUES ('up-gallery','gallery-upscales','succeeded','gallery','渐进超分','[]',?,1)""",
                          (json.dumps({"stitch": 4, "source_asset_id": f"{1:032x}"}),))
                for index in range(1, 37):
                    aid = f"{index:032x}"
                    color = (index * 5, 210 - index * 4, 32 + index * 4)
                    ImageDraw.Draw(picture).rectangle((0, 0, 800, 800), fill=color)
                    original = Path(temp) / 'assets' / (aid + '.jpg')
                    picture.save(original, quality=82)
                    for size, suffix in ((128, '.webp'), (1600, '-preview.webp')):
                        thumb = previews[size]
                        limit = round(800 * size / edge)
                        ImageDraw.Draw(thumb).rectangle((0, 0, limit, limit), fill=color)
                        thumb.save(Path(temp) / 'thumbs' / (aid + suffix), quality=84)
                    c.execute("""INSERT INTO assets(id,kind,path,name,width,height,bytes,created,folder_id,job_id)
                        VALUES (?,'generated',?,?,?,?,?,?,'gallery',?)""",
                        (aid, str(original), f'压力图 {index}', edge, edge, original.stat().st_size, 1000 - index, 'up-gallery' if index % 3 == 0 else None))
        server = uvicorn.Server(uvicorn.Config(studio.app, host="127.0.0.1", port=args.port, log_level="error"))
        if args.rc2 or args.channels:
            @studio.app.get("/__provider_fixture_stop")
            def stop_provider_fixture():
                server.should_exit = True
                return {}
        if args.viewer or args.mobile:
            fixture_id = os.environ.get("STUDIO_QA_FIXTURE_ID", "")
            @studio.app.get("/__viewer_fixture")
            def fixture_identity():
                return {"id": fixture_id}

            @studio.app.post("/__viewer_fixture_stop/{expected}")
            def stop_fixture(expected: str):
                if expected == fixture_id:
                    server.should_exit = True
                return {}
        server.run()


if __name__=="__main__":
    main()
