"""阿测 第二轮 · A7 真预览按钮 + A5 前端空态文案（3190 干净态）。"""
import sys, os, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright

BASE="http://127.0.0.1:3190"
R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page); admin_console(page); expand_more(page)
    # A7：点真正的预览按钮（data-role=preview-btn）
    page.get_by_text("存储运维（超管）", exact=True).first.click(); page.wait_for_timeout(1200)
    real = page.locator('[data-role="preview-btn"]')
    R["A7_real_btn_count"] = real.count()
    api_before = len(api)
    if real.count() and real.first.is_visible():
        real.first.click(); page.wait_for_timeout(1800)
    newapi = api[api_before:]
    R["A7_preview_api"] = [x for x in newapi if "move-preview" in x[1]]
    body = page.locator("body").inner_text()
    # 找候选表头/候选行
    idx = body.find("候选")
    R["A7_candidate_snippet"] = body[idx:idx+1200] if idx>=0 else body[-1200:]
    R["A7_has_9cols"] = all(k in body for k in ["勾选","显示路径","项目","大小","加密","源位置","定位方式","状态","原因"])
    shot(page, "ace_r2_3190_A7_real_preview.png")

    # A5：找一个索引存在但物理缺失的文件（doctor 已报 公共/G20BC_plain_1795769759585.txt）
    # 通过文件 API 拿列表，再在 UI 里双击该条目触发预览错误
    api_before = len(api)
    page.evaluate("() => window.PrivHub.nav.setActiveView('files')"); page.wait_for_timeout(900)
    # 选公共项目
    try:
        page.get_by_text("公共", exact=True).first.click(); page.wait_for_timeout(1200)
    except Exception:
        pass
    body2 = page.locator("body").inner_text()
    R["A5_files_body"] = body2[-1500:]
    shot(page, "ace_r2_3190_A5_files.png")
    # 找悬空文件条目并双击
    target = "G20BC_plain_1795769759585.txt"
    tl = page.get_by_text(target, exact=False)
    R["A5_target_count"] = tl.count()
    if tl.count():
        # 双击打开文件预览
        for i in range(tl.count()):
            try:
                if tl.nth(i).is_visible():
                    tl.nth(i).dblclick(); break
            except Exception:
                pass
        page.wait_for_timeout(1500)
    pbody = page.locator("body").inner_text()
    # 前端应显示后端明确文案，不是硬编码"无法预览"
    R["A5_preview_text"] = pbody[-1200:]
    R["A5_backend_msg"] = "文件不存在、已丢失或被移走，无法预览" in pbody
    R["A5_generic_only"] = ("无法读取" in pbody and "文件不存在、已丢失或被移走" not in pbody)
    R["A5_preview_api"] = [x for x in api[api_before:] if "preview" in x[1] or "raw" in x[1]]
    shot(page, "ace_r2_3190_A5_preview_error.png")
    R["_LOGS"] = logs[-15:]
    dump("ace_r2_a7a5_result.json", R)
    browser.close()
    print(json.dumps(R, ensure_ascii=False, indent=2))
