"""阿测 第二轮 · 独立复验 D2（7 遗留视图空态 + 3 正常视图未误伤）。3191。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, shot, dump, OUT, sync_playwright
BASE="http://127.0.0.1:3191"; R={}
LEGACY=["search","kg","rag","wiki","tags","template","refcheck"]
NORMAL=["files","home","me"]
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page)
    for v in LEGACY:
        page.evaluate("vv => window.PrivHub.nav.setActiveView(vv)", v)
        page.wait_for_timeout(450)
        txt = page.locator(".main").inner_text()
        ok = "该功能暂未开放" in txt
        R[v] = {"empty": ok, "head": txt[:120] if ok else txt[-200:]}
        print("LEGACY", v, "PASS" if ok else "FAIL")
        shot(page, f"ace_r2_3191_D2_{v}.png")
    for v in NORMAL:
        page.evaluate("vv => window.PrivHub.nav.setActiveView(vv)", v)
        page.wait_for_timeout(500)
        txt = page.locator(".main").inner_text()
        wrong = "该功能暂未开放" in txt
        R[v] = {"wrong_empty": wrong, "len": len(txt), "head": txt[:120]}
        ok = (not wrong) and len(txt) > 0
        print("NORMAL", v, "PASS" if ok else "FAIL", "len", len(txt))
        shot(page, f"ace_r2_3191_D2_{v}_normal.png")
    R["_LOGS"] = logs[-8:]
    dump("ace_r2_d2_result.json", R); browser.close()
    verdict = all(R[v]["empty"] for v in LEGACY) and all((not R[v]["wrong_empty"]) and R[v]["len"]>0 for v in NORMAL)
    print("VERDICT", "PASS" if verdict else "FAIL")
    raise SystemExit(0 if verdict else 2)
