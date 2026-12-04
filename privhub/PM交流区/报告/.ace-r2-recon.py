"""第二轮侦察：3190 登录页/主界面/管理控制台 DOM，落截图与 JSON。"""
import sys, json, os
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import *  # noqa
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT

with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, "http://127.0.0.1:3190")
    # 登录页口径（A1 第一处）
    login_html = page.content()
    login_body = page.locator("body").inner_text()
    dump("ace_r2_3190_login_body.json", {"body": login_body, "has_签发密钥": "签发密钥" in login_body,
          "has_后续开放": "后续开放" in login_body})
    shot(page, "ace_r2_3190_login.png")

    login(page)
    main_body = page.locator("body").inner_text()
    dump("ace_r2_3190_main_body.json", {"body": main_body[:5000]})
    shot(page, "ace_r2_3190_main.png")

    # 顶栏 + 按钮（A6）
    plus = page.locator(".plus-btn")
    plus_info = {"count": plus.count()}
    if plus.count():
        plus_info["title"] = plus.first.get_attribute("title")
        plus_info["aria"] = plus.first.get_attribute("aria-label")
        plus_info["text"] = plus.first.inner_text()
    dump("ace_r2_3190_plus.json", plus_info)

    # 侧栏智能体入口（A1 第二处）
    dump("ace_r2_3190_sidebar_text.json", {"body_contains_后续开放": "后续开放" in main_body,
          "body_contains_签发密钥": "签发密钥" in main_body})

    admin_console(page)
    expand_more(page)
    admin_body = page.locator("body").inner_text()
    dump("ace_r2_3190_admin_body.json", {"body": admin_body[:7000]})
    shot(page, "ace_r2_3190_admin.png")

    # 列出所有可见菜单文字，便于确认入口命名
    menu_texts = []
    for sel in [".ad-nav-item", ".ad-nav", ".ad-sidebar", "[class*=nav]"]:
        loc = page.locator(sel)
        n = loc.count()
        if n:
            texts = [loc.nth(i).inner_text()[:80] for i in range(min(n, 60))]
            menu_texts.append({"sel": sel, "count": n, "texts": texts})
    dump("ace_r2_3190_menus.json", menu_texts)

    dump("ace_r2_3190_recon_logs.json", logs[-30:])
    browser.close()
print("RECON DONE")
