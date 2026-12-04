"""阿测 第二轮 · A1 第三处：管理控制台「智能体密钥」入口 + manifest 描述口径（3190）。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright
BASE="http://127.0.0.1:3190"; R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page)
    # manifest 描述（登录前后都拉，匿名 manifest 也看）
    manifest = [x for x in api if "shell/manifest" in x[1]]
    R["manifest_calls"] = len(manifest)
    admin_console(page); expand_more(page)
    # 点「智能体密钥」
    key = page.get_by_text("智能体密钥", exact=True)
    clicked = False
    if key.count():
        for i in range(key.count()):
            try:
                if key.nth(i).is_visible(): key.nth(i).click(); clicked = True; break
            except Exception: pass
    page.wait_for_timeout(900)
    body = page.locator("body").inner_text()
    R["clicked"] = clicked
    R["后续开放"] = "后续开放" in body
    R["签发密钥"] = "签发密钥" in body
    R["接口路径不存在"] = "接口路径不存在" in body or "404" in body
    R["正在加载"] = "正在加载" in body
    R["片段"] = body[-800:]
    shot(page, "ace_r2_3190_A1_console_agentkey.png")
    R["_LOGS"] = logs[-8:]
    dump("ace_r2_a1third_result.json", R); browser.close()
    print(json.dumps(R, ensure_ascii=False, indent=2))
