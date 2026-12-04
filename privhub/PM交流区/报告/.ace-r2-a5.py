"""阿测 第二轮 · A5 前端空态文案精验：3190 索引存在但物理缺失的文件，双击看预览是否显示后端明确文案。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, shot, dump, OUT, sync_playwright

BASE="http://127.0.0.1:3190"
R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page); page.wait_for_timeout(500)
    # 点文件视图的「📂 公共」项目卡片
    for sel in ["text=📂 公共", "text=公共"]:
        loc = page.locator(sel)
        if loc.count():
            for i in range(loc.count()):
                try:
                    if loc.nth(i).is_visible(): loc.nth(i).click(); break
                except Exception: pass
            break
    page.wait_for_timeout(1600)
    body = page.locator("body").inner_text()
    R["after_project_click"] = body[-2000:]
    shot(page, "ace_r2_3190_A5_public_project.png")
    # 找目标文件
    target = "G20BC_plain_1795769759585"
    tl = page.get_by_text(target, exact=False)
    R["target_count"] = tl.count()
    if not tl.count():
        # 打印树区域文字
        R["tree_area"] = body[body.find("总览"):body.find("总览")+1800]
        dump("ace_r2_a5_result.json", R); browser.close()
        print(json.dumps(R, ensure_ascii=False, indent=2)); raise SystemExit(0)
    # 双击第一条可见
    for i in range(tl.count()):
        try:
            if tl.nth(i).is_visible(): tl.nth(i).dblclick(); break
        except Exception: pass
    page.wait_for_timeout(1800)
    pbody = page.locator("body").inner_text()
    R["preview_body"] = pbody[-2000:]
    R["backend_exact_msg"] = "文件不存在、已丢失或被移走，无法预览" in pbody
    R["has_generic"] = "无法预览" in pbody
    R["preview_api"] = [x for x in api if "preview" in x[1] or "/raw" in x[1]]
    shot(page, "ace_r2_3190_A5_preview_error.png")
    R["_LOGS"] = logs[-10:]
    dump("ace_r2_a5_result.json", R); browser.close()
    print(json.dumps(R, ensure_ascii=False, indent=2))
