from playwright.sync_api import sync_playwright
import json, os
BASE = "http://127.0.0.1:3190"
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE = r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=EXE, headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    logs=[]; net=[]
    page.on("console", lambda m: logs.append((m.type, m.text)))
    page.on("pageerror", lambda e: logs.append(("pageerror", str(e))))
    def on_resp(r):
        if "/privhub/api/" in r.url:
            net.append((r.status, r.url.split("/privhub/")[-1]))
    page.on("response", on_resp)
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button", name="登 录").click()
    page.wait_for_load_state("networkidle", timeout=30000)
    page.wait_for_timeout(1000)
    net.clear()
    print("ADMIN_BTN", page.get_by_text("管理控制台", exact=True).count())
    page.get_by_text("管理控制台", exact=True).first.click()
    page.wait_for_timeout(2000)
    print("BODY_ADMIN", page.locator("body").inner_text()[:4000])
    page.screenshot(path=os.path.join(OUT,"e2e_3190_02_admin_console.png"), full_page=True)
    print("NET", json.dumps(net[-40:], ensure_ascii=False))
    print("LOGS", json.dumps(logs[-8:], ensure_ascii=False))
    browser.close()
