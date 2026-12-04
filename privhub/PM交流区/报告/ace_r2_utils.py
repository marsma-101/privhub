"""阿测 第二轮 E2E 公共工具：真浏览器登录/导航/截图/收集控制台日志。"""
import json, os, time, sys
from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE = r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

def open_browser(pw, base, viewport=None):
    browser = pw.chromium.launch(executable_path=EXE, headless=True)
    ctx = browser.new_context(viewport=viewport or {"width": 1440, "height": 1000})
    page = ctx.new_page()
    logs = []
    api = []
    page.on("console", lambda m: logs.append((m.type, m.text[:300])))
    page.on("pageerror", lambda e: logs.append(("PAGEERROR", str(e)[:400])))
    def on_resp(r):
        if "/privhub/api/" in r.url or "/privhub/_version" in r.url:
            try:
                body = r.json()
                body = json.dumps(body, ensure_ascii=False)[:300]
            except Exception:
                body = ""
            api.append((r.status, r.url.split("/privhub/")[-1], body))
    page.on("response", on_resp)
    page.goto(base + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    return browser, ctx, page, logs, api

def login(page):
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button", name="登 录").click()
    page.wait_for_load_state("networkidle", timeout=30000)
    page.wait_for_timeout(800)

def admin_console(page):
    page.get_by_text("管理控制台", exact=True).first.click()
    page.wait_for_timeout(1000)
    for t in ["跳过", "✕"]:
        try:
            loc = page.get_by_text(t, exact=True)
            if loc.count() and loc.first.is_visible():
                loc.first.click(); page.wait_for_timeout(200)
        except Exception:
            pass

def expand_more(page, times=8):
    for _ in range(times):
        m = page.get_by_text("+ 更多", exact=False)
        if m.count() == 0: break
        clicked = False
        for i in range(m.count()):
            try:
                if m.nth(i).is_visible():
                    m.nth(i).click(); clicked = True; page.wait_for_timeout(180)
                    break
            except Exception:
                pass
        if not clicked: break

def shot(page, name, full=True):
    p = os.path.join(OUT, name)
    page.screenshot(path=p, full_page=full)
    return p

def dump(name, obj):
    p = os.path.join(OUT, name)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    return p
