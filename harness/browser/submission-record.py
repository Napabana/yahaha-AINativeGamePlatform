"""Record current Home, Play and selected operational evidence inside the review VM."""
import html
import json
import runpy
import subprocess
import time
from pathlib import Path

helpers = runpy.run_path(str(Path(__file__).with_name("lighthouse-journey.py")))
out = helpers["OUT"]
container = "yahaha-v2-review-app-1"
def docker(*args):
    return subprocess.check_output(["doas", "docker", *args], text=True, stderr=subprocess.STDOUT)
def evidence_page(browser, heading, entries):
    page = out / "evidence.html"
    page.write_text("<meta charset=utf-8><style>body{background:#101322;color:#eee;font:24px system-ui;margin:60px}h1{color:#e5afff}pre{white-space:pre-wrap;line-height:1.7;font:19px monospace}</style><h1>"+html.escape(heading)+"</h1><pre>"+html.escape(entries)+"</pre>")
    browser.req("POST","/url",{"url":page.resolve().as_uri()})
    time.sleep(5)

with helpers["browser"]() as b:
    b.go("/")
    games=b.fetch("/api/v1/games")["items"]
    game=next(g for g in games if g["title"]=="海边邮局：小狗送信")
    time.sleep(4)
    b.go(game["playUrl"])
    helpers["wait"](lambda:b.visible("#load-game") or b.visible("#play-screen iframe"),"Game detail unavailable")
    if b.visible("#load-game"):
        b.click("#load-game")
    helpers["wait"](lambda:b.visible("#play-screen iframe"),"Player did not load")
    time.sleep(3)
    el=b.req("POST","/element",{"using":"css selector","value":"#play-screen iframe"})
    b.req("POST","/frame",{"id":el})
    helpers["wait"](lambda:b.visible("#play"),"Player start unavailable")
    b.click("#play")
    time.sleep(2)
    b.req("POST","/actions",{"actions":[{"type":"key","id":"keyboard","actions":[{"type":"keyDown","value":"\ue014"},{"type":"pause","duration":1800},{"type":"keyUp","value":"\ue014"}]}]})
    time.sleep(3)
    b.req("POST","/frame",{"id":None})
    resources=b.js("return performance.getEntriesByType('resource').filter(e=>e.name.includes('/bundle/')).map(e=>({path:new URL(e.name).pathname.split('/bundle/')[1],status:e.responseStatus}))")
    assert resources, "Missing bundle traffic"
    network="\n".join(str(x["status"])+"   "+x["path"] for x in resources[:10])
    evidence_page(b,"Play · 浏览器资源请求",network)
    query="const d=new(require('node:sqlite').DatabaseSync)(process.env.SQLITE_PATH,{readOnly:true}); console.log(JSON.stringify(d.prepare('SELECT title,status FROM games WHERE published_at IS NOT NULL ORDER BY title LIMIT 20').all()))"
    rows=json.loads(docker("exec",container,"node","--disable-warning=ExperimentalWarning","-e",query))
    data="\n".join(r["status"]+"   "+r["title"] for r in rows)
    evidence_page(b,"SQLite · 游戏状态",data)
    logs=[]
    for line in docker("logs","--tail","500",container).splitlines():
        try: item=json.loads(line)
        except ValueError: continue
        status=(item.get("res") or {}).get("statusCode")
        if type(status) is int: logs.append(f'{item.get("time","")}   HTTP {status}')
        elif item.get("event")=="bundle_read" and item.get("path") in {r["path"] for r in resources}:
            logs.append("bundle_read   "+item["path"])
        elif item.get("event") in ["listening","ready","started"]: logs.append(str(item["event"]))
    if not logs:
        logs=["Docker healthcheck   "+docker("inspect","--format","{{range .State.Health.Log}}{{.End}}  exit={{.ExitCode}}{{println}}{{end}}",container).strip()]
    evidence_page(b,"应用容器 · 运行日志", "\n".join(logs[-7:]))
    (out/"verification.json").write_text(json.dumps({"resources":resources,"games":rows,"serviceLog":logs[-7:]},ensure_ascii=False,indent=2))

