import json, sys
from playwright.sync_api import sync_playwright

OUT = r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width":1600,"height":1000})
    logs=[]
    page.on("console", lambda m: logs.append(f"CONSOLE[{m.type}] {m.text}"))
    page.on("pageerror", lambda e: logs.append(f"PAGEERROR {e}"))
    page.on("requestfailed", lambda r: logs.append(f"REQFAILED {r.url} {r.failure}"))
    page.on("response", lambda r: logs.append(f"RESP {r.status} {r.request.method} {r.url}") if (r.status>=400 or "/privhub/api/" in r.url) else None)
    page.goto("http://127.0.0.1:3180/", wait_until="networkidle", timeout=30000)
    page.locator('input[placeholder="请输入用户名"]').fill("admin")
    page.locator('input[placeholder="请输入密码"]').fill("admin123")
    page.locator("button:has-text('登 录')").click()
    page.wait_for_timeout(2500)
    print("URL:", page.url)
    print("BODYTEXT:", repr(page.locator("body").inner_text()[:5000]))
    print("TOPLEVEL:", json.dumps(page.eval_on_selector_all("body > *", "els=>els.map(e=>({tag:e.tagName,id:e.id,cls:e.className,n:e.children.length}))"), ensure_ascii=False))
    print("BUTTONS:", json.dumps(page.eval_on_selector_all("button", "els=>els.map(e=>({text:(e.innerText||'').trim().slice(0,60),id:e.id,cls:e.className}))"), ensure_ascii=False)[:6000])
    print("LINKS:", json.dumps(page.eval_on_selector_all("a", "els=>els.map(e=>({text:(e.innerText||'').trim().slice(0,60),href:e.getAttribute('href'),cls:e.className}))"), ensure_ascii=False)[:6000])
    print("CLICKABLE:", json.dumps(page.eval_on_selector_all("[onclick], [role=button], .nav-item, .project-card", "els=>els.slice(0,80).map(e=>({tag:e.tagName,text:(e.innerText||'').trim().slice(0,60),cls:e.className,outer:e.outerHTML.slice(0,180)}))"), ensure_ascii=False)[:10000])
    page.screenshot(path=OUT+r"\01-after-login.png", full_page=True)
    print("\n--- LOGS ---")
    for l in logs: print(l)
    with open(OUT+r"\storage.json","w") as f: f.write(json.dumps(page.context.storage_state()))
    b.close()
