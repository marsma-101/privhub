import sys, json, io
from playwright.sync_api import sync_playwright

OUT = r"G:\program\dsh-SQL\privhub\PM交流区"

def dump(page, tag):
    print(f"\n===== {tag} ===== URL={page.url}")
    print("TITLE:", page.title())
    # body text (trimmed)
    txt = page.locator("body").inner_text()
    print("BODYTEXT:", repr(txt[:3000]))
    # inputs
    print("INPUTS:", json.dumps(page.eval_on_selector_all("input", """els => els.map(e=>({type:e.type,name:e.name,id:e.id,placeholder:e.placeholder,value:e.value,outer:e.outerHTML.slice(0,300)}))"""), ensure_ascii=False))
    # buttons
    print("BUTTONS:", json.dumps(page.eval_on_selector_all("button, [role=button]", """els => els.map(e=>({tag:e.tagName,text:(e.innerText||'').trim().slice(0,100),id:e.id,cls:e.className,outer:e.outerHTML.slice(0,250)}))"""), ensure_ascii=False))
    # links
    print("LINKS:", json.dumps(page.eval_on_selector_all("a", """els => els.map(e=>({text:(e.innerText||'').trim().slice(0,80),href:e.getAttribute('href'),id:e.id,cls:e.className}))"""), ensure_ascii=False)[:4000])
    # top-level structure
    print("TOPLEVEL:", json.dumps(page.eval_on_selector_all("body > *", """els => els.map(e=>({tag:e.tagName,id:e.id,cls:e.className,childCount:e.children.length,outer:e.outerHTML.slice(0,200)}))"""), ensure_ascii=False)[:4000])

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width":1600,"height":1000})
    logs=[]
    page.on("console", lambda m: logs.append(f"CONSOLE[{m.type}] {m.text}"))
    page.on("pageerror", lambda e: logs.append(f"PAGEERROR {e}"))
    page.on("requestfailed", lambda r: logs.append(f"REQFAILED {r.url} {r.failure}"))
    page.on("response", lambda r: logs.append(f"RESP {r.status} {r.url}") if r.status>=400 else None)
    page.goto("http://127.0.0.1:3180/", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1000)
    dump(page, "AFTER_GOTO")
    page.screenshot(path=OUT+r"\_gtest\00-initial.png", full_page=True)
    print("\n--- LOGS ---")
    for l in logs: print(l)
    b.close()
