"""D1 真浏览器自验：3191 隔离实例（.testroot2，83 jobs / 388 atoms 满载态）
打开状态看板 → 断言：4+ 张指标卡、任务列表至少 1 条、控制台无 TypeError。
复用阿测 .e2e-a11-diag.py 的登录/导航路径；全程只读 UI 操作，不点写接口。
"""
from playwright.sync_api import sync_playwright
import json, os, time, sys
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
BASE="http://127.0.0.1:3191"
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

logs=[]; api_bodies={}
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page()
    page.on("console", lambda m: logs.append((m.type, m.text[:400])))
    page.on("pageerror", lambda e: logs.append(("PAGEERROR", str(e)[:500])))
    def on_resp(r):
        if "/privhub/api/status/" in r.url:
            key=r.url.split("status/")[-1].split("?")[0]
            try: api_bodies[key]=r.json()
            except Exception as ex: api_bodies[key]="BODY_ERR "+str(ex)[:100]
    page.on("response", on_resp)
    page.goto(BASE+"/",wait_until="domcontentloaded"); page.wait_for_load_state("networkidle",timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin"); page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button",name="登 录").click(); page.wait_for_load_state("networkidle",timeout=30000); page.wait_for_timeout(800)
    page.get_by_text("管理控制台",exact=True).first.click(); page.wait_for_timeout(800)
    for t in ["跳过","✕"]:
        try:
            l=page.get_by_text(t,exact=True)
            if l.count() and l.first.is_visible(): l.first.click(); page.wait_for_timeout(150)
        except Exception: pass
    for _ in range(6):
        m=page.get_by_text("+ 更多",exact=False)
        if m.count()==0: break
        for i in range(m.count()):
            try:
                if m.first.is_visible(): m.first.click(); page.wait_for_timeout(120)
            except Exception: pass
    t0=time.time()
    page.get_by_text("状态看板",exact=True).first.click()
    try: page.wait_for_load_state("networkidle",timeout=25000)
    except Exception as e: print("WAIT_ERR",str(e)[:120])
    page.wait_for_timeout(2200)
    print("ELAPSED_MS",round((time.time()-t0)*1000))
    print("API_KEYS",json.dumps(list(api_bodies.keys())))
    print("API_BODIES",json.dumps({k:(str(v)[:400]) for k,v in api_bodies.items()},ensure_ascii=False))

    cards=page.locator(".ad-status-card").count()
    jobs=page.locator(".ad-status-job").count()
    title=page.locator(".ad-status-title").count()
    errbar=page.locator(".ad-status-err").count()
    errtext=page.locator(".ad-status-err").first.inner_text() if errbar else ""
    body=page.locator("body").inner_text()
    idx=body.find("📶 状态看板")
    board=body[idx:idx+1400] if idx>=0 else body[-1600:]
    print("ASSERT cards=",cards,"jobs=",jobs,"title=",title,"errbar=",errbar,"errtext=",errtext)
    print("BOARD",board)
    page.screenshot(path=os.path.join(OUT,"e2e_3191_D1_status_board.png"),full_page=True)

    type_errors=[x for x in logs if "TypeError" in str(x[1]) or "percent" in str(x[1]).lower()]
    print("LOGS_TAIL",json.dumps(logs[-12:],ensure_ascii=False))
    print("TYPE_ERRORS",json.dumps(type_errors,ensure_ascii=False))
    verdict = (cards>=4 and jobs>=1 and title==1 and not type_errors and errbar==0)
    print("VERDICT","PASS" if verdict else "FAIL")
    browser.close()
    raise SystemExit(0 if verdict else 2)
