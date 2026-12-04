"""从使用者角度逐个点骨架视图入口，看被砍 provider 的下场"""
from playwright.sync_api import sync_playwright
import json, os
BASE="http://127.0.0.1:3190"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"
with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path=EXE,headless=True); ctx=b.new_context(viewport={"width":1440,"height":1000}); p=ctx.new_page()
    p.goto(BASE+"/",wait_until="domcontentloaded"); p.wait_for_load_state("networkidle",timeout=30000)
    p.get_by_placeholder("请输入用户名").fill("admin"); p.get_by_placeholder("请输入密码").fill("admin123")
    p.get_by_role("button",name="登 录").click(); p.wait_for_load_state("networkidle",timeout=30000); p.wait_for_timeout(800)
    # 尝试通过 window.PrivHub.nav.setActiveView 驱动（等价于点入口，避免图标定位难）
    views=['search','kg','rag','dashboard','wiki','agent','tags','template','refcheck']
    out={}
    for v in views:
        try:
            p.evaluate("v => window.PrivHub.nav.setActiveView(v)", v)
            p.wait_for_timeout(500)
            body=p.locator("body").inner_text()
            tail=body[-500:]
            out[v]={"tail":tail,"has_loading":"加载中" in tail, "has_placeholder":"后续开放" in tail or "暂不可用" in tail}
        except Exception as e:
            out[v]={"err":str(e)[:120]}
    print(json.dumps(out,ensure_ascii=False,indent=2)[:4000])
    p.screenshot(path=os.path.join(OUT,"e2e_3190_rail_views.png"),full_page=True)
    b.close()
