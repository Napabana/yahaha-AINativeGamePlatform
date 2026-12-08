"""Run from the acceptance VM against its isolated, freshly seeded reviewer stack."""
import json
import os
import runpy
import secrets
import subprocess
import time
from pathlib import Path
import urllib.request

h=runpy.run_path(str(Path(__file__).with_name("lighthouse-journey.py")))
origin=h["ORIGIN"]
assert origin=="http://localhost:18951","Use the isolated install"
catalog=json.load(urllib.request.urlopen(origin+"/api/v1/games"))["items"]
assert {g["title"] for g in catalog}=={"海边邮局：小狗送信","Night Tide Buoys","Paper Crane Post"}
for game in catalog:
    with h["browser"]() as b:
        b.go(game["playUrl"])
        h["wait"](lambda:b.visible("#load-game") or b.visible("#play-screen iframe"),"No load action")
        if b.visible("#load-game"):b.click("#load-game")
        h["wait"](lambda:b.visible("#play-screen iframe"),"Missing game iframe")
        assert b.js("return document.querySelector('#play-screen iframe').getAttribute('sandbox')")=="allow-scripts"
        h["wait"](lambda:b.js("return performance.getEntriesByType('resource').some(e=>e.name.includes('/bundle/') && e.responseStatus===200)"),"No dynamic bundle resource")
        el=b.element("#play-screen iframe")
        b.req("POST","/frame",{"id":el})
        h["wait"](lambda:b.visible("canvas") or b.visible("#play"),"Missing runtime stage")
        if b.visible("#play"):b.click("#play")
        b.req("POST","/actions",{"actions":[{"type":"key","id":"input","actions":[{"type":"keyDown","value":"\ue014"},{"type":"pause","duration":350},{"type":"keyUp","value":"\ue014"}]}]})
        print("PASS isolated browser load and input:",game["title"],flush=True)
with h["browser"]() as b:
    email=secrets.token_hex(8)+"@example.test"
    password=secrets.token_urlsafe(24)
    b.go("/auth")
    b.click('[data-mode="register"]')
    for k,v in {"displayName":"Reviewer","email":email,"password":password}.items():b.fill('#register [name="'+k+'"]',v)
    b.click('#register [type="submit"]')
    h["wait"](lambda:b.visible("#logout"),"Registration failed")
    assert not b.visible("#admin-link")
    subprocess.run(["doas","docker","exec","yahaha-review-app-1","node","scripts/product/operator.mjs","bootstrap",email,"Isolated acceptance"],stdout=subprocess.DEVNULL,check=True)
    b.click("#logout")
    h["wait"](lambda:b.visible("#login"),"No login")
    b.click('#login [value="admin"]')
    b.fill('#login [name="email"]',email)
    b.fill('#login [name="password"]',password)
    b.click('#login [type="submit"]')
    h["wait"](lambda:b.js("return location.pathname")=="/admin","Administrator landing failed")
    assert isinstance(b.fetch("/api/v1/admin/users"),dict)
    print("PASS registration, logout, administrator sign-in and protected user list",flush=True)
