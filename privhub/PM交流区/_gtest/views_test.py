import json, re
from playwright.sync_api import sync_playwright
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"

def mark(page, tag, logs):
    print(f"\n===== {tag} URL={page.url}",flush=True)
    print("BODY:",repr(page.locator('body').inner_text()[:2600]),flush=True)
    print("CRUMBS:",json.dumps(page.eval_on_selector_all('.g19-crumb button,.g19-crumb .here','els=>els.map(e=>({t:(e.innerText||"").trim(),cls:e.className}))'),ensure_ascii=False),flush=True)
    print("ISSUES:",json.dumps([l for l in logs if 'error' in l.lower() or 'HTTP 4' in l or 'HTTP 5' in l][-12:],ensure_ascii=False),flush=True)
    page.screenshot(path=OUT+"\\"+re.sub(r'[\\/:*?"<>|]','_',tag)+".png",full_page=True)

with sync_playwright() as p:
    b=p.chromium.launch(headless=True)
    ctx=b.new_context(viewport={"width":1600,"height":1000})
    page=ctx.new_page()
    logs=[]
    page.on("console",lambda m: logs.append(f"[{m.type}] {m.text}") if m.type in ('error','warning') else None)
    page.on("pageerror",lambda e: logs.append(f"PAGEERROR {e}"))
    page.on("response",lambda r: logs.append(f"HTTP {r.status} {r.request.method} {r.url}") if r.status>=400 else None)
    page.goto("http://127.0.0.1:3180/",wait_until="networkidle")
    page.locator('input[placeholder="请输入用户名"]').fill("admin")
    page.locator('input[placeholder="请输入密码"]').fill("admin123")
    page.locator("button:has-text('登 录')").click();page.wait_for_timeout(1500)
    page.locator('button.welcome-project:has-text("privhub")').first.click();page.wait_for_timeout(1500)
    logs.clear()
    # Access window.PrivHub nav to switch views directly (test view availability)
    for view in ['dashboard','taskboard','calendar','home','me','trash','settings','admin']:
        try:
            page.evaluate(f"() => window.PrivHub.nav.setActiveView('{view}', {{noToggle:true}})")
            page.wait_for_timeout(1800)
            mark(page,f"V-{view}",logs)
        except Exception as e:
            print("ERR view",view,str(e)[:200])
        logs.clear()
    print("\n===== FINAL ALL LOGS =====")
    for l in logs: print(l)
    b.close()
