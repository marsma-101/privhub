"""阿测 第二轮 · A12 真正触发条件：3193 隔离根 config/active.json 残留 blue 3.7.1。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright
BASE="http://127.0.0.1:3193"; R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page); admin_console(page); expand_more(page)
    page.get_by_text("系统更新", exact=True).first.click(); page.wait_for_timeout(1200)
    ub = page.locator("body").inner_text()
    idx = ub.find("当前版本")
    R["update_current"] = ub[idx:idx+150] if idx>=0 else "NOT_FOUND"
    R["update_3.7.1"] = "3.7.1" in ub
    R["update_slot"] = "槽 blue" in ub or "blue" in ub
    shot(page, "ace_r2_3193_A12_update_residue.png")
    page.evaluate("() => window.PrivHub.nav.setActiveView('files')"); page.wait_for_timeout(300)
    page.get_by_text("设置", exact=True).first.click(); page.wait_for_timeout(1000)
    sb = page.locator("body").inner_text(); i2=sb.find("关于")
    R["about_text"] = sb[i2:i2+300] if i2>=0 else "NOT_FOUND"
    R["about_3.7.1"] = "3.7.1" in sb
    R["about_slot"] = "槽 blue" in sb or "blue" in sb
    shot(page, "ace_r2_3193_A12_about_residue.png")
    R["api"] = [x for x in api if "update/" in x[1]]
    dump("ace_r2_a12_residue_result.json", R); browser.close()
    print(json.dumps(R, ensure_ascii=False, indent=2))
