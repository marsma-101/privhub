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
    print("TITLE", page.title())
    print("URL", page.url)
    print("BODY_HEAD", page.locator("body").inner_text()[:1500])
    print("INPUTS", page.locator("input").count())
    for i in range(page.locator("input").count()):
        el = page.locator("input").nth(i)
        print("INPUT", i, repr(el.get_attribute("placeholder")), el.get_attribute("type"))
    print("BUTTONS", page.locator("button").all_inner_texts()[:20])
    page.screenshot(path=os.path.join(OUT, "e2e_3190_00_login.png"), full_page=True)
    print("LOGS", json.dumps(logs[-10:], ensure_ascii=False))
    browser.close()
