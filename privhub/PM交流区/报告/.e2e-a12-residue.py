"""A12 界面级：3192 隔离根放入蓝绿残留 active.json，验证系统更新页 vs 设置页关于口径一致"""
from playwright.sync_api import sync_playwright
import json, os
BASE="http://127.0.0.1:3192"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page(); logs=[]; net=[]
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
    net.clear()
    page.get_by_text("系统更新",exact=True).first.click(); page.wait_for_timeout(1500)
    body=page.locator("body").inner_text(); i=body.rfind("系统更新")
    up=body[i:i+900] if i>=0 else body[-900:]
    print("UPDATE_PAGE",up)
    print("UPDATE_NET",json.dumps(net,ensure_ascii=False))
    print("HAS_371", "3.7.1" in up, "HAS_SLOT", "蓝绿槽" in up or "槽 blue" in up)
    page.screenshot(path=os.path.join(OUT,"e2e_3192_A12_update_residue.png"),full_page=True)
    # 设置关于
    page.get_by_text("设置",exact=True).first.click(); page.wait_for_timeout(1200)
    body=page.locator("body").inner_text(); j=body.find("关于")
    about=body[j:j+600] if j>=0 else body[-600:]
    print("SETTINGS_ABOUT",about)
    print("ABOUT_HAS_371","3.7.1" in about)
    page.screenshot(path=os.path.join(OUT,"e2e_3192_A12_settings_residue.png"),full_page=True)
    print("LOGS",json.dumps(logs[-3:],ensure_ascii=False))
    browser.close()
