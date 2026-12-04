"""阿测 第二轮 · A12 版本口径（残留 active.json 夹具）+ A6 tooltip 悬停（3190）。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright

BASE="http://127.0.0.1:3190"
R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page)
    # A6 tooltip：悬停 + 号，看 title 属性与可见气泡
    plus = page.locator(".plus-btn").first
    R["A6"] = {"title": plus.get_attribute("title"), "aria": plus.get_attribute("aria-label")}
    try:
        plus.hover(); page.wait_for_timeout(700)
        R["A6"]["tooltip_visible"] = page.locator('[role="tooltip"]').count() > 0 or "新建项目" in page.locator("body").inner_text()[-400:]
    except Exception as e:
        R["A6"]["hover_err"] = str(e)[:120]
    # A12：当前 3190 的 update/status + about 两处口径
    admin_console(page); expand_more(page)
    page.get_by_text("系统更新", exact=True).first.click(); page.wait_for_timeout(1200)
    ub = page.locator("body").inner_text()
    idx = ub.find("当前版本")
    R["A12_update_current"] = ub[idx:idx+120] if idx>=0 else "NOT_FOUND"
    R["A12_update_no_residue"] = ("3.7.1" not in ub and "槽 blue" not in ub)
    R["A12_update_direct"] = "单进程直连模式" in ub or "当前不是蓝绿部署" in ub
    shot(page, "ace_r2_3190_A12_update_focus.png")
    # 设置关于
    page.evaluate("() => window.PrivHub.nav.setActiveView('files')"); page.wait_for_timeout(300)
    page.get_by_text("设置", exact=True).first.click(); page.wait_for_timeout(1000)
    sb = page.locator("body").inner_text()
    i2 = sb.find("关于")
    R["A12_about_text"] = sb[i2:i2+250] if i2>=0 else "NOT_FOUND"
    R["A12_about_no_residue"] = ("3.7.1" not in sb and "槽 blue" not in sb)
    R["A12_both_consistent"] = (R["A12_update_current"].split("\n")[0] in R["A12_about_text"] or "unknown" in R["A12_about_text"] and "unknown" in R["A12_update_current"])
    shot(page, "ace_r2_3190_A12_about_focus.png")
    R["A12_api"] = [x for x in api if "update/" in x[1]]
    dump("ace_r2_a12fix_result.json", R); browser.close()
    print(json.dumps(R, ensure_ascii=False, indent=2))
