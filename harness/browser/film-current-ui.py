"""Film the current platform in an isolated installation, using two disposable browser profiles."""
import html, json, os, runpy, secrets, signal, subprocess, time
from pathlib import Path

h=runpy.run_path(str(Path(__file__).with_name("lighthouse-journey.py")))
out=h["OUT"].resolve()
assert h["ORIGIN"]=="http://localhost:18951"
wait=h["wait"]
segments=[]
capture=None
def stop():
    global capture
    if capture:
        capture.send_signal(signal.SIGINT)
        capture.wait(timeout=30)
        capture=None
def scene(label):
    global capture
    stop()
    path=out/("scene-%02d.mkv"%len(segments))
    capture=subprocess.Popen(["ffmpeg","-nostdin","-loglevel","error","-f","x11grab","-framerate","10","-video_size","1200x800","-i",os.environ["DISPLAY"],"-c:v","libx264","-threads","1","-preset","ultrafast","-crf","21","-pix_fmt","yuv420p","-y",str(path)])
    segments.append([path.name,label])
    (out/"segments.json").write_text(json.dumps(segments,ensure_ascii=False))
    print(label,flush=True)
def dwell(s=4):time.sleep(s)
def show(b,s):
    wait(lambda:b.visible(s),s)
    b.js("document.querySelector(arguments[0]).scrollIntoView({block:'center'})",s)
    dwell(1.5)
def click(b,s):
    show(b,s);b.click(s);dwell(2.5)
def home(b):
    b.go("/")
    b.js("localStorage.setItem('yahaha-language','zh-CN');localStorage.setItem('yahaha-theme','dark')")
    b.go("/")
    wait(lambda:b.visible(".platform-rail"),"modern rail")
def login(b,role,password):
    click(b,'.platform-rail a[href="/auth"]')
    b.fill("#login [name=email]",role+"@example.test");dwell(3)
    b.fill("#login [name=password]",password);click(b,"#login [type=submit]")
    wait(lambda:b.visible("#logout") or b.js("return location.pathname !== '/auth' && !document.querySelector('#login')"),"signed in")
    assert b.fetch("/api/v1/auth/me")["user"]["email"]==role+"@example.test"
def enter(b,selector):
    show(b,selector)
    b.req("POST","/frame",{"id":b.element(selector)})
    wait(lambda:b.visible("#play"),"start game",40)
    click(b,"#play");dwell(3)
    b.req("POST","/actions",{"actions":[{"type":"key","id":"keyboard","actions":[{"type":"keyDown","value":"\ue014"},{"type":"pause","duration":1800},{"type":"keyUp","value":"\ue014"}]}]})
    dwell(5)
    b.req("POST","/frame",{"id":None})
def card(b,title,body):
    p=out/"facts.html"
    p.write_text('<meta charset=utf-8><style>body{background:#101322;color:#eee;font:21px sans-serif;margin:30px}h1{color:#deafff}pre{font:16px monospace;line-height:1.65;white-space:pre-wrap}</style><h1>'+html.escape(title)+'</h1><pre>'+html.escape(body)+'</pre>')
    b.req("POST","/url",{"url":p.as_uri()});dwell(11)
try:
    with h["browser"]() as b:
        home(b);wait(lambda:b.js("return document.querySelectorAll('.game-card').length === 3"),"three games");scene("游戏大厅 · 三款已发布的 V2 作品");dwell(4)
        b.js("document.querySelector('a[href^=\"/games/\"]').scrollIntoView({block:'center'})");dwell(7)
        b.js("window.scrollTo(0,0)");dwell(2)
        scene("创作者 · 使用评审账号登录")
        login(b,"creator","Creator-Local-2026!")
        scene("Create · 输入玩法并上传主角图")
        b.go("/create");show(b,"#prompt");dwell(4)
        b.fill("#prompt","海风送信：做一个横版小狗送信游戏。用上传的小狗图作为主角。向右走到红白灯塔送信获胜，向左走到断桥尽头落水失败。支持左右键和屏幕按钮。画出木栈桥、海浪和灯塔。")
        dwell(6); b.fill("#files",str((out.parent/"dog.png").resolve()))
        wait(lambda:b.visible("#assets input"),"upload")
        b.fill("#assets input","小狗送信员，保留玫红项圈。");dwell(5)
        click(b,"#generate")
        wait(lambda:b.visible("#refresh"),"task accepted");dwell(6)
        stop()
        retries=[]
        def ready():
            if b.visible("#preview"):return True
            if b.visible("#task-status button") and b.js("return document.querySelector('#task-status button').innerText.includes('重试')"):
                if len(retries)>=2:raise RuntimeError("Retry limit reached")
                scene("生成进度 · 从失败步骤重试")
                retries.append(True);dwell(4);click(b,"#task-status button");dwell(5);stop()
            time.sleep(3)
        wait(ready,"generation timeout",1500)
        scene("生成完成 · 查看进度与私有预览")
        show(b,"#game-title");dwell(6);click(b,"#preview");enter(b,"#screen iframe")
        click(b,"#exit");scene("发布 · 让作品出现在公开大厅")
        click(b,"#manage-versions")
        def publish_button():
            return b.js("return [...document.querySelectorAll('#work-content button')].find(e=>e.innerText.includes('发布此版本'))||null")
        button=wait(publish_button,"version publish action")
        dwell(5);b.req("POST","/element/"+next(iter(button.values()))+"/click",{})
        dwell(4);click(b,"dialog[open] .actions button:last-child")
        show(b,'#work-content a[href^="/play/"]')
        href=b.js("return document.querySelector('#work-content a[href^=\"/play/\"]').getAttribute('href')");dwell(6)
        (out/"published.json").write_text(json.dumps({"play":href}));stop()
    with h["browser"]() as b:
        home(b);scene("独立玩家 · 使用另一个账号进入大厅");login(b,"player","Player-Local-2026!");b.go("/");dwell(5)
        links='a[href="'+href+'"]'
        if not b.visible(links):
            game=next(g for g in b.fetch("/api/v1/games")["items"] if g["playUrl"]==href)
            click(b,'a[href="'+game["detailUrl"]+'"]')
        click(b,links);scene("Play · 加载公开版本并操作")
        wait(lambda:b.visible("#load-game") or b.visible("#play-screen iframe"),"load")
        if b.visible("#load-game"):click(b,"#load-game")
        enter(b,"#play-screen iframe")
        resources=b.js("return performance.getEntriesByType('resource').filter(e=>e.name.includes('/bundle/')).map(e=>[e.responseStatus,e.name.split('/bundle/')[1]])")
        assert resources and all(x[0]==200 for x in resources)
        scene("验收证据 · 动态加载、数据库与服务日志")
        version=next(x.split('/versions/')[1].split('/')[0] for x in b.js("return performance.getEntriesByType('resource').map(e=>e.name)") if '/versions/' in x and '/bundle/' in x)
        urls=b.js("return performance.getEntriesByType('resource').filter(e=>e.name.includes('/versions/'+arguments[0]+'/bundle/')).map(e=>e.name)",version)
        network=b.req("POST","/execute/async",dict(script="const done=arguments[1]; Promise.all(arguments[0].map(async u=>{const r=await fetch(u,{cache:'no-store'}); await r.arrayBuffer();return [r.status,u.split('/bundle/')[1],r.headers.get('x-request-id')]})).then(done)",args=[list(dict.fromkeys(urls))]))
        assert network and all(status==200 and rid for status,path,rid in network)
        card(b,"浏览器 Network · 公开资源复核","HTTP    Resource    ·    X-Request-Id\n"+"\n".join(f"{status}  {path}  {rid[:12]}" for status,path,rid in network))
        container=os.environ["QA_APP_CONTAINER"]
        for table,query in [("games","SELECT title, status FROM games ORDER BY published_at DESC"),("game_versions / publish_records","SELECT g.title, v.version_no, substr(r.published_at,1,19) AS published_utc FROM publish_records r JOIN games g ON g.id=r.game_id JOIN game_versions v ON v.id=r.version_id ORDER BY r.published_at DESC")]:
            sql="const d=new(require('node:sqlite').DatabaseSync)(process.env.SQLITE_PATH,{readOnly:true});console.table(d.prepare("+json.dumps(query)+").all())"
            rows=subprocess.check_output(["doas","docker","exec",container,"node","--disable-warning=ExperimentalWarning","-e",sql],text=True)
            card(b,"SQLite · "+table,query+"\n\n"+rows)
        lines=subprocess.check_output(["doas","docker","logs","--tail","2000",container],text=True,stderr=subprocess.STDOUT)
        logs=[]
        ids={rid for _,_,rid in network}
        for line in lines.splitlines():
            try:e=json.loads(line)
            except ValueError:continue
            if e.get("event")=="bundle_read" and e.get("requestId") in ids and e.get("versionId")==version:
                logs.append("bundle_read   "+e["path"]+"   "+e["requestId"][:12])
        assert logs
        card(b,"Docker logs · Fastify","event         path         requestId (prefix)\n"+"\n".join(logs[-8:]))
        (out/"verified.json").write_text(json.dumps(dict(play=href,version=version,resources=resources,network=network,logs=logs[-8:]),ensure_ascii=False))
finally:
    stop()
