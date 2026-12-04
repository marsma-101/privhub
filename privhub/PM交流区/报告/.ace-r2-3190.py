"""阿测 第二轮 · 3190 干净态 · 真浏览器逐项复验：A1/A2/A6/A10/A9/A7/A12。"""
import sys, os, json, time
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ace_r2_utils import open_browser, login, admin_console, expand_more, shot, dump, OUT, sync_playwright

BASE = "http://127.0.0.1:3190"
R = {}
logs_all, api_all = [], []

def snap(page, name):
    shot(page, name)
    page.wait_for_timeout(200)

with sync_playwright() as pw:
    browser, ctx, page, logs, api = open_browser(pw, BASE)
    # ---------- A1 第一处：登录页 ----------
    lb = page.locator("body").inner_text()
    R["A1_login"] = {"签发密钥": "签发密钥" in lb, "后续开放": "后续开放" in lb,
                     "开放时间口径": "具体开放时间以系统内公告为准" in lb,
                     "有agent前缀": "/privhub/api/agent/v1/" in lb,
                     "正文": lb[:500]}
    login(page)

    # ---------- A6 顶栏 + ----------
    plus = page.locator(".plus-btn").first
    plus_meta = {"title": plus.get_attribute("title"), "aria": plus.get_attribute("aria-label")}
    # 记录点击前后 view（点 + 应开新建项目对话框，不是上传）
    before = page.evaluate("() => window.PrivHub.nav.activeView")
    plus.click(); page.wait_for_timeout(600)
    body_after = page.locator("body").inner_text()
    plus_meta["before"] = before
    plus_meta["dialog_or_newproject"] = ("新建项目" in body_after or "项目名称" in body_after)
    plus_meta["upload_words"] = ("上传文件" in body_after[-1200:] or "拖拽" in body_after[-1200:])
    snap(page, "ace_r2_3190_A6_plus_click.png")
    # 关闭对话框（Escape 或点取消）
    try:
        cancel = page.get_by_text("取 消", exact=True)
        if cancel.count() and cancel.first.is_visible(): cancel.first.click(); page.wait_for_timeout(300)
        else:
            page.evaluate("() => window.PrivHub.nav && window.PrivHub.nav.cancelNavInput && window.PrivHub.nav.cancelNavInput()")
            page.wait_for_timeout(300)
    except Exception:
        page.evaluate("() => window.PrivHub.nav && window.PrivHub.nav.cancelNavInput && window.PrivHub.nav.cancelNavInput()")
        page.wait_for_timeout(300)

    # ---------- A1 第二处：侧栏智能体接入（用户视角） ----------
    agent = page.get_by_text("智能体接入", exact=True)
    agent_clicked = False
    if agent.count():
        for i in range(agent.count()):
            try:
                if agent.nth(i).is_visible():
                    agent.nth(i).click(); clicked = True; break
            except Exception:
                pass
    page.wait_for_timeout(800)
    abody = page.locator("body").inner_text()
    R["A1_sidebar_agent"] = {
        "后续开放": "后续开放，当前暂不可用" in abody,
        "签发密钥": "签发密钥" in abody,
        "接口路径不存在": "接口路径不存在" in abody,
        "正在加载": "正在加载" in abody,
        "片段": abody[-700:],
    }
    snap(page, "ace_r2_3190_A1_agent_sidebar.png")
    # 回到文件视图
    page.evaluate("() => window.PrivHub.nav.setActiveView('files')"); page.wait_for_timeout(300)

    # ---------- 管理控制台 ----------
    admin_console(page)
    expand_more(page)

    # ---------- A2 三个入口：功能权限/标签管理/模板管理 ----------
    a2 = {}
    for label in ["功能权限", "标签管理", "模板管理"]:
        loc = page.get_by_text(label, exact=True)
        clicked = False
        if loc.count():
            for i in range(loc.count()):
                try:
                    if loc.nth(i).is_visible():
                        loc.nth(i).click(); clicked = True; break
                except Exception:
                    pass
        page.wait_for_timeout(700)
        body = page.locator("body").inner_text()
        a2[label] = {
            "clicked": clicked,
            "已停用": "已停用" in body,
            "后续开放": "后续开放" in body or "已停用" in body,
            "落回概览": "用户与角色" in body and "管理概览" in body,
            "片段": body[-600:],
        }
        snap(page, f"ace_r2_3190_A2_{label}.png")
    R["A2"] = a2

    # ---------- A10 水印配置 ----------
    wm = page.get_by_text("水印配置", exact=True)
    wm_clicked = False
    if wm.count():
        for i in range(wm.count()):
            try:
                if wm.nth(i).is_visible(): wm.nth(i).click(); wm_clicked = True; break
            except Exception:
                pass
    page.wait_for_timeout(700)
    wbody = page.locator("body").inner_text()
    R["A10"] = {"clicked": wm_clicked, "已停用": "已停用" in wbody,
                "空白页": len(wbody.strip()) < 50,
                "片段": wbody[-700:]}
    snap(page, "ace_r2_3190_A10_watermark.png")

    # ---------- A9 自检：点重新检查，断言报告渲染 ----------
    doc = page.get_by_text("系统自检", exact=True)
    if doc.count():
        for i in range(doc.count()):
            try:
                if doc.nth(i).is_visible(): doc.nth(i).click(); break
            except Exception:
                pass
    page.wait_for_timeout(1600)
    dbody = page.locator("body").inner_text()
    report_visible = ("检查项" in dbody and "重新检查" in dbody)
    R["A9_initial"] = {"report_visible": report_visible,
        "对账时间": "对账时间" in dbody, "上次结果": "上次结果" in dbody,
        "重新检查": "重新检查" in dbody,
        "片段": dbody[dbody.find("系统自检"):dbody.find("系统自检")+1000] if "系统自检" in dbody else dbody[-1000:]}
    snap(page, "ace_r2_3190_A9_doctor_initial.png")
    # 点"重新检查"
    rr = page.get_by_text("重新检查", exact=True)
    if rr.count() and rr.first.is_visible():
        rr.first.click(); page.wait_for_timeout(1800)
    dbody2 = page.locator("body").inner_text()
    R["A9_after_recheck"] = {"report_visible": ("检查项" in dbody2),
        "重新检查": "重新检查" in dbody2,
        "片段": dbody2[dbody2.find("系统自检"):dbody2.find("系统自检")+900] if "系统自检" in dbody2 else dbody2[-900:]}
    snap(page, "ace_r2_3190_A9_doctor_after.png")

    # ---------- A7 存储运维首屏 + 预览候选（只读按钮） ----------
    so = page.get_by_text("存储运维（超管）", exact=True)
    if so.count():
        for i in range(so.count()):
            try:
                if so.nth(i).is_visible(): so.nth(i).click(); break
            except Exception:
                pass
    page.wait_for_timeout(1200)
    sbody = page.locator("body").inner_text()
    R["A7_firstscreen"] = {"面板A": "面板 A" in sbody or "扫描登记" in sbody,
        "面板B": "面板 B" in sbody or "物理搬移" in sbody,
        "预览候选按钮": page.get_by_text("预览候选", exact=False).count(),
        "片段": sbody[sbody.find("存储运维"):sbody.find("存储运维")+1200] if "存储运维" in sbody else sbody[-1200:]}
    snap(page, "ace_r2_3190_A7_firstscreen.png")
    pv = page.get_by_text("预览候选", exact=False)
    if pv.count():
        for i in range(pv.count()):
            try:
                if pv.nth(i).is_visible(): pv.nth(i).click(); break
            except Exception:
                pass
        page.wait_for_timeout(1500)
    pvbody = page.locator("body").inner_text()
    R["A7_preview"] = {"候选": "候选" in pvbody, "片段": pvbody[pvbody.find("候选"):pvbody.find("候选")+900] if "候选" in pvbody else pvbody[-900:]}
    snap(page, "ace_r2_3190_A7_preview.png")

    # ---------- A12 版本口径：系统更新页 + 设置关于 ----------
    upd = page.get_by_text("系统更新", exact=True)
    if upd.count():
        for i in range(upd.count()):
            try:
                if upd.nth(i).is_visible(): upd.nth(i).click(); break
            except Exception:
                pass
    page.wait_for_timeout(1000)
    ubody = page.locator("body").inner_text()
    R["A12_update"] = {"当前版本3.7.0": "3.7.0" in ubody, "残留3.7.1": "3.7.1" in ubody,
        "直连": "单进程直连" in ubody or "不是蓝绿" in ubody,
        "片段": ubody[ubody.find("系统更新"):ubody.find("系统更新")+800] if "系统更新" in ubody else ubody[-800:]}
    snap(page, "ace_r2_3190_A12_update.png")
    # 关于：回到文件视图点设置
    page.evaluate("() => window.PrivHub.nav.setActiveView('files')"); page.wait_for_timeout(300)
    st = page.get_by_text("设置", exact=True)
    if st.count():
        for i in range(st.count()):
            try:
                if st.nth(i).is_visible(): st.nth(i).click(); break
            except Exception:
                pass
    page.wait_for_timeout(900)
    setbody = page.locator("body").inner_text()
    idx = setbody.find("关于")
    R["A12_about"] = {"有关于": idx >= 0, "残留3.7.1": "3.7.1" in setbody,
        "版本3.7.0": "3.7.0" in setbody,
        "片段": setbody[idx:idx+600] if idx>=0 else setbody[-600:]}
    snap(page, "ace_r2_3190_A12_about.png")

    R["_LOGS"] = logs[-30:]
    R["_API"] = api[-40:]
    dump("ace_r2_3190_result.json", R)
    browser.close()
    print(json.dumps({k: (v if not isinstance(v, dict) else {kk: vv for kk, vv in v.items() if kk != "片段" and kk != "正文"}) for k, v in R.items() if k != "_API"}, ensure_ascii=False, indent=2))
