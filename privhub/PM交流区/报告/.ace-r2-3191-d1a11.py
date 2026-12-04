"""阿测 第二轮 · 独立复验 D1 + A11 满载态（3191/.testroot2，83 jobs/73 incomplete）。
自己写脚本走真用户路径，不信阿前自验。断言：5 卡 + 20 任务 + 进度条 + 无 TypeError + 分页可用。
另验 jobs 失败/慢时 health/drain 独立显示。
"""
import sys, os, json, time
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright

BASE="http://127.0.0.1:3191"; R={}
with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    login(page); admin_console(page); expand_more(page)
    api_before = len(api)
    page.get_by_text("状态看板", exact=True).first.click(); page.wait_for_timeout(2500)
    status_api = [x for x in api[api_before:] if "status/" in x[1]]
    R["D1_status_api"] = status_api
    # 结构化断言
    cards = page.locator(".ad-status-card").count()
    jobs = page.locator(".ad-status-job").count()
    title = page.locator(".ad-status-title").count()
    bars = page.locator(".ad-status-bar i").count()
    errbar = page.locator(".ad-status-err").count()
    pager = page.locator(".ad-status-pager").count()
    R["D1_assert"] = {"cards": cards, "jobs": jobs, "title": title, "progress_bars": bars,
                      "errbar": errbar, "pager": pager}
    type_errors = [x for x in logs if "TypeError" in str(x[1]) or "percent is not a function" in str(x[1]).lower()]
    R["D1_type_errors"] = type_errors
    body = page.locator("body").inner_text()
    idx = body.find("📶 状态看板")
    R["D1_board_text"] = body[idx:idx+1800] if idx>=0 else body[-1800:]
    shot(page, "ace_r2_3191_D1_status_board.png")
    # 分页：点下一页，看列表变化
    next_btn = page.get_by_text("下一页", exact=True)
    if next_btn.count() and next_btn.first.is_visible():
        before_first = page.locator(".ad-status-job").first.inner_text()[:80] if jobs else ""
        next_btn.first.click(); page.wait_for_timeout(1800)
        after_first = page.locator(".ad-status-job").first.inner_text()[:80] if page.locator(".ad-status-job").count() else ""
        pager_text = page.locator(".ad-status-pager").inner_text() if page.locator(".ad-status-pager").count() else ""
        R["A11_pagination"] = {"before": before_first, "after": after_first, "changed": before_first != after_first, "pager": pager_text}
        shot(page, "ace_r2_3191_A11_page2.png")
    # jobs 失败/慢时 health/drain 独立显示：用路由拦截让 /status/jobs 返回 500，看卡片仍在
    api_before = len(api)
    page.route("**/api/status/jobs*", lambda route: route.fulfill(status=500, content_type="application/json", body=json.dumps({"ok": False, "error": "模拟 jobs 服务不可用"})))
    # 点刷新触发重新取数
    refresh = page.get_by_text("刷新", exact=True)
    if refresh.count():
        for i in range(refresh.count()):
            try:
                if refresh.nth(i).is_visible(): refresh.nth(i).click(); break
            except Exception: pass
    page.wait_for_timeout(2000)
    body2 = page.locator("body").inner_text()
    cards2 = page.locator(".ad-status-card").count()
    hint = page.locator(".ad-status-hint").count()
    R["A11_jobs_fail_independent"] = {
        "cards": cards2,
        "健康卡显示": "账本健康" in body2 and "正常" in body2,
        "排空卡显示": "蓝绿切换排空" in body2 and "—" not in body2[body2.find("蓝绿切换排空"):body2.find("蓝绿切换排空")+20],
        "jobs错误提示": "任务列表读取失败" in body2 or "模拟 jobs" in body2,
        "hint_count": hint,
        "片段": body2[body2.find("📶 状态看板"):body2.find("📶 状态看板")+700] if "📶 状态看板" in body2 else body2[-700:],
    }
    shot(page, "ace_r2_3191_A11_jobs_fail_independent.png")
    page.unroute("**/api/status/jobs*")
    R["_LOGS"] = logs[-20:]
    dump("ace_r2_3191_d1a11_result.json", R); browser.close()
    print(json.dumps({k:v for k,v in R.items() if k!="_LOGS" and k!="D1_board_text" and k!="片段"}, ensure_ascii=False, indent=2))
