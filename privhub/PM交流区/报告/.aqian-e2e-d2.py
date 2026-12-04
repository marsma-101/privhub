"""D2 真浏览器自验：7 个无 provider 的遗留视图给「该功能暂未开放」空态；
   再抽 3 个正常视图（files/home/me）确认未被误伤。3191 隔离实例，只读 UI。"""
from playwright.sync_api import sync_playwright
import json, sys, time
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
BASE="http://127.0.0.1:3191"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"
LEGACY=["search","kg","rag","wiki","tags","template","refcheck"]
NORMAL=["files","home","me"]
logs=[]
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page()
    page.on("pageerror", lambda e: logs.append(str(e)[:200]))
    page.goto(BASE+"/",wait_until="domcontentloaded"); page.wait_for_load_state("networkidle",timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin"); page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button",name="登 录").click(); page.wait_for_load_state("networkidle",timeout=30000); page.wait_for_timeout(800)
    results={}
    for v in LEGACY:
        page.evaluate("v => window.PrivHub.nav.setActiveView(v)", v)
        page.wait_for_timeout(400)
        txt=page.locator(".main").inner_text()
        ok=("该功能暂未开放" in txt)
        results[v]={"empty":ok,"tail":txt[-160:] if not ok else "OK"}
        print("LEGACY",v,"=>","PASS" if ok else "FAIL", "" if ok else txt[-200:])
    for v in NORMAL:
        page.evaluate("v => window.PrivHub.nav.setActiveView(v)", v)
        page.wait_for_timeout(500)
        txt=page.locator(".main").inner_text()
        wrongly = ("该功能暂未开放" in txt)
        # 正常视图只要有内容且不是空态即算未误伤
        results[v]={"wrong_empty":wrongly,"len":len(txt),"head":txt[:120]}
        print("NORMAL",v,"=>","PASS" if (not wrongly and len(txt)>0) else "FAIL","len",len(txt),"head",txt[:100])
    print("LOGS",json.dumps(logs[-5:],ensure_ascii=False))
    verdict = all(x["empty"] for k,x in results.items() if k in LEGACY) and all((not x["wrong_empty"]) and x["len"]>0 for k,x in results.items() if k in NORMAL)
    print("VERDICT","PASS" if verdict else "FAIL")
    browser.close()
    raise SystemExit(0 if verdict else 2)
