from playwright.sync_api import sync_playwright
import json, os
BASE = "http://127.0.0.1:3190"
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE = r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

def login_admin(page):
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button", name="登 录").click()
    page.wait_for_load_state("networkidle", timeout=30000)
    page.wait_for_timeout(800)

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=EXE, headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    login_admin(page)
    page.get_by_text("管理控制台", exact=True).first.click()
    page.wait_for_timeout(1200)
    # 关闭引导弹窗（若有）
    for t in ["跳过", "✕"]:
        try:
            loc = page.get_by_text(t, exact=True)
            if loc.count() and loc.first.is_visible():
                loc.first.click(); page.wait_for_timeout(300)
        except Exception: pass
    # 展开所有 "+ 更多"
    for _ in range(5):
        more = page.get_by_text("+ 更多", exact=False)
        cnt = more.count()
        if cnt == 0: break
        for i in range(cnt):
            try:
                m = page.get_by_text("+ 更多", exact=False).first
                if m.is_visible(): m.click(); page.wait_for_timeout(200)
            except Exception as e: print("MORE_ERR", str(e)[:100])
    txt = page.locator("body").inner_text()
    print("MENU_BODY", txt[:5000])
    print("ALL_CLICKABLE", json.dumps(page.locator("a,button,[role=button]").all_inner_texts()[:120], ensure_ascii=False))
    page.screenshot(path=os.path.join(OUT,"e2e_3190_03_admin_menu_expanded.png"), full_page=True)
    browser.close()
