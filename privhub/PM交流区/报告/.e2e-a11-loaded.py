"""A11 界面级满载：3191 隔离实例（.testroot2，73 未完成任务）"""
from playwright.sync_api import sync_playwright
import json, os, time
BASE="http://127.0.0.1:3191"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page(); net=[]; logs=[]
    page.on("response", lambda r: net.append((r.status, r.url.split("/privhub/")[-1])) if "/privhub/api/" in r.url else None)
    page.on("pageerror", lambda e: logs.append(str(e)[:200]))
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
    net.clear(); t0=time.time()
    page.get_by_text("状态看板",exact=True).first.click()
    try: page.wait_for_load_state("networkidle",timeout=20000)
    except Exception as e: print("WAIT_ERR",str(e)[:120])
    page.wait_for_timeout(800)
    print("ELAPSED_MS",round((time.time()-t0)*1000))
    print("NET",json.dumps(net,ensure_ascii=False))
    body=page.locator("body").inner_text(); idx=body.find("📶 状态看板")
    print("BOARD",body[idx:idx+2000] if idx>=0 else body[-1800:])
    page.screenshot(path=os.path.join(OUT,"e2e_3191_A11_board_loaded.png"),full_page=True)
    print("LOGS",json.dumps(logs[-5:],ensure_ascii=False))
    browser.close()
