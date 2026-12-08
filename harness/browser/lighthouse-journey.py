"""Two real browser profiles. Run inside the project VM with its Chromium and ChromeDriver."""
import base64
import hashlib
import json
import os
import secrets
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zlib
from contextlib import contextmanager
from pathlib import Path

ORIGIN = os.environ.get("QA_ORIGIN", "http://localhost:8080")
OUT = Path(sys.argv[1]).resolve()
OUT.mkdir(parents=True, exist_ok=True)
PROMPT = ("Aurora Post: steer the uploaded blue-and-orange postal bird across an open snowy grid "
          "to the single amber lighthouse exit. Reaching that exit wins. No enemies, collectibles, "
          "walls or countdown. Use my PNG for the moving player.")
COLORS = {"B": (19, 83, 167), "A": (255, 150, 39), "W": (246, 247, 228), "N": (31, 53, 83)}
ART = ["BBBBBBBBBBBB","BBBBBBBBBBBB","BBBBWWWWBBBB","BBBWWWWWWWBB","BBBWWWNNWWAA","BBBWWWNNWWAA",
       "BBBBWWWWAAAA","BBBBBWWWBBBB","BAAABBBBBBBB","BBAAABBBBBBB","BBBBBBBBBBBB","BBBBBBBBBBBB"]
PIX = bytes(n for row in ART for letter in row for n in COLORS[letter])
def chunk(kind, data):
    return struct.pack(">I",len(data))+kind+data+struct.pack(">I",zlib.crc32(kind+data))
def emit(**data): print(json.dumps(data,ensure_ascii=False),flush=True)
def wait(fn, message, limit=35):
    end=time.monotonic()+limit
    while time.monotonic()<end:
        value=fn()
        if value: return value
        time.sleep(.18)
    raise RuntimeError(message)

class Browser:
    def __init__(self, port): self.base=f"http://127.0.0.1:{port}"; self.sid=""
    def req(self, method, path, data=None):
        body=None if data is None else json.dumps(data).encode()
        req=urllib.request.Request(self.base+self.sid+path,body,{"Content-Type":"application/json"},method=method)
        try:
            with urllib.request.urlopen(req,timeout=60) as res: return json.load(res)["value"]
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"WebDriver {path} {json.load(exc)['value']['error']}") from None
    def js(self, script, *args): return self.req("POST","/execute/sync",dict(script=script,args=args))
    def fetch(self,path):
        result=self.req("POST","/execute/async",dict(script="const done=arguments[1];fetch(arguments[0]).then(async r=>done([r.status,await r.json()])).catch(()=>done([0,null]))",args=[path]))
        assert result[0]==200,(path,result[0])
        return result[1]
    def go(self,path): self.req("POST","/url",{"url":ORIGIN+path})
    def visible(self,s): return self.js("return !!document.querySelector(arguments[0])?.getClientRects().length",s)
    def element(self,s): return self.req("POST","/element",{"using":"css selector","value":s})
    def action(self,s,op,data): return self.req("POST","/element/"+next(iter(self.element(s).values()))+"/"+op,data)
    def click(self,s): self.action(s,"click",{})
    def fill(self,s,v): self.action(s,"value",{"text":v})
    def shot(self,name): (OUT/name).write_bytes(base64.b64decode(self.req("GET","/screenshot")))
    def account(self,name):
        self.go("/auth"); wait(lambda:self.visible("#login"),"Sign-in missing")
        self.click('[data-mode="register"]')
        for field,value in [("displayName",name),("email",secrets.token_hex(10)+"@example.test"),("password",secrets.token_urlsafe(24))]:
            self.fill(f'#register [name="{field}"]',value)
        self.click('#register [type="submit"]')
        wait(lambda:self.visible("#account"),"Registration failed")
        return self.fetch("/api/v1/auth/me")["user"]["id"]

@contextmanager
def browser():
    import socket
    with socket.socket() as sock: sock.bind(("127.0.0.1",0)); port=sock.getsockname()[1]
    with tempfile.TemporaryDirectory(dir=OUT) as profile:
        proc=subprocess.Popen(["chromedriver",f"--port={port}"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        b=Browser(port)
        try:
            def ready():
                try: return b.req("GET","/status")["ready"]
                except OSError: return False
            wait(ready,"Driver unavailable")
            args=["--disable-dev-shm-usage","--disable-background-networking","--no-first-run","--remote-debugging-pipe",
                  "--window-size=1200,800","--user-data-dir="+profile]
            if not os.environ.get("YAHAHA_RECORD_DISPLAY"): args.append("--headless")
            res=b.req("POST","/session",{"capabilities":{"alwaysMatch":{"browserName":"chrome","goog:chromeOptions":{
                "binary":"/usr/bin/chromium","args":args}}}})
            b.sid="/session/"+res["sessionId"]
            yield b
        finally:
            try:
                if b.sid: b.req("DELETE","")
            finally: proc.terminate(); proc.wait(timeout=10)

def create():
    sprite=OUT/"aurora-post-bird.png"
    sprite.write_bytes(b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",12,12,8,2,0,0,0))+
        chunk(b"IDAT",zlib.compress(b"".join(b"\0"+PIX[i:i+36] for i in range(0,len(PIX),36))))+chunk(b"IEND",b""))
    with browser() as b:
        owner=b.account("Aurora Post creator")
        b.click("#create");wait(lambda:b.visible("#prompt"),"Create form unavailable")
        b.fill("#files",str(sprite));wait(lambda:b.js("return document.querySelector('#assets li p')?.textContent")== "Uploaded","Image upload failed")
        resources="return performance.getEntriesByType('resource').map(e=>new URL(e.name).pathname)"
        artifact=next(p.split("/")[-2] for p in b.js(resources) if p.endswith("/complete"))
        b.fill("#assets input","Use the blue-and-orange postal bird as the player sprite")
        b.fill("#prompt",PROMPT); b.shot("01-brief.png"); b.click("#generate")
        wait(lambda:b.visible("#refresh"),"Create submission failed")
        task=wait(lambda:next((p.split("/")[-2] for p in b.js(resources) if p.endswith("/steps")),None),"No task ID")
        emit(stage="submitted",task=task,artifact=artifact,prompt=PROMPT)
        def terminal():
            error=b.js("return document.querySelector('#task-status[data-error]')?.textContent")
            if error:
                b.shot("02-generation-failure.png")
                emit(stage="failed",task=task,error=error,steps=b.fetch(f"/api/v1/tasks/{task}/steps"))
                raise RuntimeError("Company generation failed")
            return b.visible("#version")
        wait(terminal,"Generation did not finish",330)
        result=b.fetch(f"/api/v1/tasks/{task}")["result"]
        b.click("#preview");wait(lambda:b.js("return document.querySelector('#preview-status').textContent")=="Preview running.","Draft preview failed")
        b.shot("02-preview.png"); b.click("#exit"); b.click("#publish")
        wait(lambda:b.visible("#published-game"),"Publish failed")
        b.shot("03-published.png")
        rec=dict(owner=owner,artifact=artifact,task=task,game=result["gameId"],version=result["versionId"])
        (OUT/"published.json").write_text(json.dumps(rec))
        emit(stage="published",**rec)
        return rec

def play(rec):
    with browser() as b:
        player=b.account("Aurora Post reader")
        assert player!=rec["owner"]
        b.go("/"); selector=f'a[href="/play/{rec["game"]}"]'
        wait(lambda:b.visible(selector),"Published game absent from second account Home")
        b.shot("04-reader-home.png"); b.click(selector)
        wait(lambda:b.js("return document.querySelector('#status')?.textContent")=="Game running.","Public game failed to start")
        desc=b.fetch(f'/api/v1/games/{rec["game"]}/play')
        assert desc["versionId"]==rec["version"]
        scene=b.fetch(desc["bundleBaseUrl"]+"scene.json")
        fetches=b.js("return performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname.startsWith(arguments[0])).map(e=>({path:new URL(e.name).pathname,status:e.responseStatus,ms:Math.round(e.duration)}))",desc["bundleBaseUrl"])
        emit(stage="browser_network",resources=fetches)
        emit(stage="public_scene",rule=scene["rules"],entities=[e["type"] for e in scene["entities"]],walls=len(scene["grid"]["walls"]),playerSprite=scene["player"].get("sprite"))
        assert scene["player"].get("sprite")==f'assets/{rec["artifact"]}.png'
        assert scene["rules"]["win"]["kind"]=="reachExit" and not scene["rules"].get("timeLimitSec")
        assert [e["type"] for e in scene["entities"]]==["exit"] and not scene["grid"]["walls"]
        b.js("document.querySelector('#play-screen').scrollIntoView({block:'center'})")
        b.shot("05-reader-play.png")
        b.req("POST","/frame",{"id":b.element("#play-screen iframe")})
        def match(pos):
            rgb=b.js("const d=document.querySelector('canvas').getContext('2d').getImageData(arguments[0]*12,arguments[1]*12,12,12).data;return Array.from(d).filter((_,i)=>i%4!==3)",*pos)
            return bytes(rgb)==PIX
        at=(scene["player"]["x"],scene["player"]["y"])
        assert match(at),"The rendered player pixels differ from the uploaded image"
        target=(scene["entities"][0]["x"],scene["entities"][0]["y"])
        keys={"Right":"\ue014","Left":"\ue012","Down":"\ue015","Up":"\ue013"}
        moves=[]
        while at!=target:
            x,y=at
            direction,delta=(("Right",(1,0)) if target[0]>x else ("Left",(-1,0))) if target[0]!=x else (("Down",(0,1)) if target[1]>y else ("Up",(0,-1)))
            nxt=(x+delta[0],y+delta[1])
            for _ in range(20):
                key=keys[direction]
                b.req("POST","/actions",{"actions":[{"type":"key","id":"arrow","actions":[{"type":"keyDown","value":key},{"type":"pause","duration":75},{"type":"keyUp","value":key}]}]})
                if match(nxt): break
            else: raise RuntimeError(f"Sprite did not move to {nxt}")
            moves.append(direction);at=nxt
        b.req("POST","/frame",{"id":None})
        wait(lambda:b.js("return document.querySelector('#status').textContent")=="You won!","Exit did not win")
        b.shot("06-reader-win.png")
        emit(stage="passed",player=player,distinct_accounts=True,game=rec["game"],version=rec["version"],matched_rgb_pixels=144,pixel_sha256=hashlib.sha256(PIX).hexdigest(),moves=moves,outcome="win")

if __name__ == '__main__':
    rec=json.loads(Path(sys.argv[sys.argv.index("--resume")+1]).read_text()) if "--resume" in sys.argv else create()
    play(rec)
