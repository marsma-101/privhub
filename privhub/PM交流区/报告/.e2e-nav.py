from playwright.sync_api import sync_playwright
import json, os
BASE = "http://127.0.0.1:3190"
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE = r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=EXE, headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    logs = []
    page.on("console", lambda m: logs.append(("console:" + m.type, m.text)))
    page.on("pageerror", lambda e: logs.append(("pageerror", str(e))))
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button", name="登 录").click()
    page.wait_for_load_state("networkidle", timeout=30000)
    page.wait_for_timeout(1500)
    print("AFTER_LOGIN_URL", page.url)
    print("BODY", page.locator("body").inner_text()[:3000])
    print("SETTINGS", page.locator("button, a, [role=button]").all_inner_texts()[:80])
    page.screenshot(path=os.path.join(OUT, "e2e_3190_01_after_login.png"), full_page=True)
    print("LOGS", json.dumps(logs[-20:], ensure_ascii=False))
    browser.close()
