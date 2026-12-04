from playwright.sync_api import sync_playwright
import json, os, time
BASE="http://127.0.0.1:3190"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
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
    page.get_by_text("存储运维（超管）",exact=True).first.click()
    page.wait_for_timeout(2000)
    print("FIRST_SCREEN_NET",json.dumps(net,ensure_ascii=False))
    print("FIRST_SCREEN_MS",round((time.time()-t0)*1000))
    # 找真正的按钮：button 元素且文本精确含 预览候选
    btns = page.locator("button")
    print("BUTTONS_TAIL",json.dumps(btns.all_inner_texts()[-30:],ensure_ascii=False))
    # 滚动到底部
    page.locator("button", has_text="预览候选").last.scroll_into_view_if_needed()
    target = page.locator("button", has_text="预览候选").last
    print("TARGET_VISIBLE",target.is_visible(),"TEXT",repr(target.inner_text()))
    net.clear(); t0=time.time()
    target.click()
    try: page.wait_for_load_state("networkidle",timeout=30000)
    except: pass
    page.wait_for_timeout(400)
    print("PREVIEW_MS",round((time.time()-t0)*1000))
    print("PREVIEW_NET",json.dumps(net,ensure_ascii=False))
    body=page.locator("body").inner_text()
    idx=body.find("候选结果")
    print("CANDIDATE_SECTION",body[idx:idx+1500] if idx>=0 else body[-1800:])
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A7_03_preview_real.png"),full_page=True)
    print("LOGS",json.dumps(logs[-5:],ensure_ascii=False))
    browser.close()
