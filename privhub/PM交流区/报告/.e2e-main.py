"""阿测 第一轮复验 · 3190 隔离实例 · 浏览器端到端（只读导航 + 只读按钮）"""
from playwright.sync_api import sync_playwright
import json, os, time
BASE = "http://127.0.0.1:3190"
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE = r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"
result = {}

def login(page):
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button", name="登 录").click()
    page.wait_for_load_state("networkidle", timeout=30000)
    page.wait_for_timeout(1000)

def admin_console(page):
    page.get_by_text("管理控制台", exact=True).first.click()
    page.wait_for_timeout(1000)
    for t in ["跳过", "✕"]:
        try:
            loc = page.get_by_text(t, exact=True)
            if loc.count() and loc.first.is_visible():
                loc.first.click(); page.wait_for_timeout(200)
        except Exception: pass

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=EXE, headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    logs=[]; net=[]
    page.on("console", lambda m: logs.append((m.type, m.text[:200])))
    page.on("pageerror", lambda e: logs.append(("pageerror", str(e)[:300])))
    def on_req(r):
        if "/privhub/api/" in r.url:
            net.append(("REQ", r.url.split("/privhub/")[-1]))
    def on_resp(r):
        if "/privhub/api/" in r.url:
            net.append(("RES", r.status, r.url.split("/privhub/")[-1]))
    page.on("request", on_req); page.on("response", on_resp)

    login(page)
    result["login_ok"] = "系统管理员" in page.locator("body").inner_text()

    # ============ A7 存储运维首屏 ============
    admin_console(page)
    for _ in range(5):
        more = page.get_by_text("+ 更多", exact=False)
        if more.count() == 0: break
        for i in range(more.count()):
            try:
                if more.first.is_visible(): more.first.click(); page.wait_for_timeout(150)
            except Exception: pass
    net.clear(); t0 = time.time()
    page.get_by_text("存储运维（超管）", exact=True).first.click()
    page.wait_for_timeout(2500)
    t1 = time.time()
    body = page.locator("body").inner_text()
    a7 = {
        "nav_elapsed_ms": round((t1-t0)*1000),
        "preview_calls_on_first_screen": [x for x in net if "move-preview" in str(x)],
        "storeops_calls": [x for x in net if "storeops" in str(x)],
        "body_snippet": body[body.find("存储运维"):body.find("存储运维")+1200] if "存储运维" in body else body[:1200],
    }
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A7_01_firstscreen.png"), full_page=True)
    # 看是否有“预览候选”按钮并点击
    btn = page.get_by_text("预览候选", exact=False)
    a7["preview_btn_count"] = btn.count()
    if btn.count() and btn.first.is_visible():
        net.clear(); t0=time.time()
        btn.first.click()
        try:
            page.wait_for_load_state("networkidle", timeout=30000)
        except Exception: pass
        page.wait_for_timeout(500)
        t1=time.time()
        body2 = page.locator("body").inner_text()
        a7["preview_click_elapsed_ms"] = round((t1-t0)*1000)
        a7["preview_click_net"] = [x for x in net if "storeops" in str(x)]
        a7["preview_body_snippet"] = body2[body2.find("候选"):body2.find("候选")+1500] if "候选" in body2 else body2[-1500:]
        page.screenshot(path=os.path.join(OUT,"e2e_3190_A7_02_after_preview.png"), full_page=True)
    result["A7"] = a7

    # ============ A11 状态看板 ============
    net.clear(); t0=time.time()
    page.get_by_text("状态看板", exact=True).first.click()
    try:
        page.wait_for_load_state("networkidle", timeout=20000)
    except Exception: pass
    page.wait_for_timeout(1500)
    t1=time.time()
    body = page.locator("body").inner_text()
    a11 = {
        "nav_elapsed_ms": round((t1-t0)*1000),
        "api_calls": [x for x in net if "status/" in str(x)],
        "body_snippet": body[body.find("状态看板"):body.find("状态看板")+2000] if "状态看板" in body else body[:2000],
    }
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A11_01_statusboard.png"), full_page=True)
    result["A11"] = a11

    # ============ A12 系统更新页 ============
    net.clear(); t0=time.time()
    page.get_by_text("系统更新", exact=True).first.click()
    try:
        page.wait_for_load_state("networkidle", timeout=20000)
    except Exception: pass
    page.wait_for_timeout(1200)
    t1=time.time()
    body = page.locator("body").inner_text()
    a12a = {
        "nav_elapsed_ms": round((t1-t0)*1000),
        "api_calls": [x for x in net if "update/" in str(x)],
        "body_snippet": body[body.find("系统更新"):body.find("系统更新")+1500] if "系统更新" in body else body[:1500],
    }
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A12_01_update_page.png"), full_page=True)
    # 设置页关于
    page.get_by_text("设置", exact=True).first.click()
    try:
        page.wait_for_load_state("networkidle", timeout=20000)
    except Exception: pass
    page.wait_for_timeout(1200)
    body = page.locator("body").inner_text()
    # 找关于区块
    idx = body.find("关于")
    a12b = {"about_snippet": body[idx:idx+1500] if idx>=0 else body[-1500:]}
    page.screenshot(path=os.path.join(OUT,"e2e_3190_A12_02_settings_about.png"), full_page=True)
    result["A12"] = {"update_page": a12a, "settings_about": a12b}

    result["LOGS"] = logs[-25:]
    with open(os.path.join(OUT,"e2e_3190_result.json"),"w",encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    browser.close()
