"""任务2 功能影响：从使用者角度逐个数被砍插件对应的菜单/功能是否还在"""
from playwright.sync_api import sync_playwright
import json, os
BASE="http://127.0.0.1:3190"; OUT=r"G:\program\dsh-SQL\privhub\PM交流区\报告"
EXE=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe"

def probe_view(page, name):
    """点击给定文本的侧栏视图入口，记录主区文本与是否出现错误/空态"""
    try:
        loc=page.get_by_text(name, exact=True)
        if loc.count()==0: return {"entry":name,"present":False}
        loc.first.click(); page.wait_for_timeout(700)
        body=page.locator("body").inner_text()
        return {"entry":name,"present":True,"tail":body[-800:]}
    except Exception as e:
        return {"entry":name,"error":str(e)[:120]}

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=EXE,headless=True)
    ctx=browser.new_context(viewport={"width":1440,"height":1000})
    page=ctx.new_page(); logs=[]
    page.on("pageerror", lambda e: logs.append(str(e)[:150]))
    page.goto(BASE+"/",wait_until="domcontentloaded"); page.wait_for_load_state("networkidle",timeout=30000)
    page.get_by_placeholder("请输入用户名").fill("admin"); page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button",name="登 录").click(); page.wait_for_load_state("networkidle",timeout=30000); page.wait_for_timeout(800)
    out={}
    # 应用侧栏（展示区/控制区）可见入口
    rail=page.locator("body").inner_text()
    for name in ["智能体接入","🔌\n智能体接入","知识图谱","全文检索","搜索","批注","模型","RAG","总览台","项目驾驶舱","工作台"]:
        out[name]=probe_view(page,name)
    # 管理控制台侧栏（展开）
    page.get_by_text("管理控制台",exact=True).first.click(); page.wait_for_timeout(800)
    for t in ["跳过","✕"]:
        try:
            l=page.get_by_text(t,exact=True)
            if l.count() and l.first.is_visible(): l.first.click(); page.wait_for_timeout(150)
        except: pass
    for _ in range(5):
        m=page.get_by_text("+ 更多",exact=False)
        if m.count()==0: break
        for i in range(m.count()):
            try:
                if m.first.is_visible(): m.first.click(); page.wait_for_timeout(120)
            except: pass
    admin_body=page.locator("body").inner_text()
    out["admin_menu_has_智能体密钥"]="智能体密钥" in admin_body
    out["admin_menu_has_功能权限"]="功能权限" in admin_body
    out["admin_menu_has_水印配置"]="水印配置" in admin_body
    out["admin_menu_has_标签管理"]="标签管理" in admin_body
    out["admin_menu_has_模板管理"]="模板管理" in admin_body
    with open(os.path.join(OUT,"e2e_3190_features.json"),"w",encoding="utf-8") as f:
        json.dump(out,f,ensure_ascii=False,indent=2)
    print(json.dumps(out,ensure_ascii=False,indent=2)[:4000])
    print("LOGS",json.dumps(logs[-5:],ensure_ascii=False))
    browser.close()
