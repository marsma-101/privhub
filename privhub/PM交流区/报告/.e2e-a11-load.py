"""A11 界面级：在隔离根构造 N 个未完成任务 + 全本 atoms，验证 status/jobs 分页后界面指标不再卡死。
只读 UI 操作；写的是隔离测试根 .testroot-g20bc 的账本文件（非 3180/3181，非 privhub 源码）。"""
from playwright.sync_api import sync_playwright
import json, os, time, pathlib
BASE="http://127.0.0.1:3190"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"
DATA=r"G:\program\dsh-SQL\privhub\.testroot-g20bc\data"
# 查看 ledger 目录结构，不写；先看现有结构
import subprocess
print("LEDGER_FILES", os.listdir(os.path.join(DATA,"ledger")))
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page(); net=[]; logs=[]
    page.on("response", lambda r: net.append((r.status, r.url.split("/privhub/")[-1])) if "/privhub/api/" in r.url else None)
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
    print("BOARD",body[idx:idx+1200] if idx>=0 else body[-1500:])
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A11_02_board_clean.png"),full_page=True)
    browser.close()
