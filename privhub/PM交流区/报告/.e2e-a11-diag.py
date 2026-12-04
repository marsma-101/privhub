"""A11 深挖：3191 满载状态看板空白，抓 console/pageerror/DOM/API body"""
from playwright.sync_api import sync_playwright
import json, os, time
BASE="http://127.0.0.1:3191"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page(); logs=[]; bodies={}
    page.on("console", lambda m: logs.append((m.type, m.text[:400])))
    page.on("pageerror", lambda e: logs.append(("PAGEERROR", str(e)[:500])))
    def on_resp(r):
        if "/privhub/api/status/" in r.url:
            key=r.url.split("status/")[-1].split("?")[0]
            try: bodies[key]=r.json()
            except Exception as ex: bodies[key]="BODY_ERR "+str(ex)[:100]
    page.on("response", on_resp)
    page.goto(BASE+"/",wait_until="domcontentloaded"); page.wait_for_load_state("networkidle",timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin"); page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button",name="登 录").click(); page.wait_for_load_state("networkidle",timeout=30000); page.wait_for_timeout(800)
    page.get_by_text("管理控制台",exact=True).first.click(); page.wait_for_timeout(800)
    for t in ["跳过","✕"]:
        try:
            l=page.get_by_text(t,exact=True)
            if l.count() and l.first.is_visible(): l.first.click(); page.wait_for_timeout(150)
        except: pass
    for _ in range(5):
        m=page.get_by_text("+ 更多",exact=False)
        if m.count()==0: break
        for i in range(m.count()):
            try:
                if m.first.is_visible(): m.first.click(); page.wait_for_timeout(120)
            except: pass
    page.get_by_text("状态看板",exact=True).first.click()
    page.wait_for_timeout(2500)
    print("API_BODIES",json.dumps({k:(str(v)[:600]) for k,v in bodies.items()},ensure_ascii=False))
    print("LOGS",json.dumps(logs[-40:],ensure_ascii=False))
    # 主区域 DOM（admin-console main）
    main=page.locator(".admin-main, .admin-console-main, main").first
    print("MAIN_COUNT",page.locator("main").count())
    # 找状态看板组件根节点
    for sel in [".status-board","[class*=status-board]","[class*=status-panel]"]:
        loc=page.locator(sel)
        print(sel,"count",loc.count(), "inner" , (loc.first.inner_text()[:400] if loc.count() else ""))
    # 取整个右侧主体 HTML 片段
    html=page.content()
    i=html.find("账本健康")
    print("HTML_AROUND_HEALTH",html[i-300:i+600] if i>=0 else "NOT FOUND 账本健康")
    j=html.find("status")
    print("HTML_STATUS_CLASS_SNIPPET",html[j-200:j+400] if j>=0 else "")
    browser.close()
