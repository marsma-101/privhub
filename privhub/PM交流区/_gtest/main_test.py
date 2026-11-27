import json, sys, os, re, time
from playwright.sync_api import sync_playwright

OUT = r"G:\program\dsh-SQL\privhub\PM交流区"
G = OUT + r"\_gtest"

def safe(s):
    return re.sub(r'[\\/:*?"<>|]', '_', s)[:60]

def log(*a): print(*a, flush=True)

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={"width":1600,"height":1000})
    page = ctx.new_page()
    logs=[]
    reqs=[]
    def on_console(m): logs.append(f"CONSOLE[{m.type}] {m.text}")
    def on_pageerror(e): logs.append(f"PAGEERROR {e}")
    def on_req(r):
        try:
            body = r.post_data
            reqs.append(f"REQ {r.method} {r.url}" + (f" BODY={body[:400]}" if body else ""))
        except Exception: pass
    def on_resp(r):
        if r.status >= 400: logs.append(f"HTTP {r.status} {r.request.method} {r.url}")
    page.on("console", on_console)
    page.on("pageerror", on_pageerror)
    page.on("request", on_req)
    page.on("response", on_resp)
    page.goto("http://127.0.0.1:3180/", wait_until="networkidle", timeout=30000)
    page.locator('input[placeholder="请输入用户名"]').fill("admin")
    page.locator('input[placeholder="请输入密码"]').fill("admin123")
    page.locator("button:has-text('登 录')").click()
    page.wait_for_timeout(2000)

    def mark(tag):
        log(f"\n===== {tag} URL={page.url}")
        log("BODY:", repr(page.locator('body').inner_text()[:2200]))
        # geometry of four zones / key elements
        geo = page.evaluate("""() => {
          const sels = ['header','.topbar','.app-header','aside','.sidebar','.app-rail','main','.main','.content','.g19-crumb','.layer-bar','.f1-m','.welcome','.dashboard','.stat-card','.project-card','.card'];
          const out=[];
          for (const s of sels) {
            document.querySelectorAll(s).forEach(e=>{
              const r=e.getBoundingClientRect(); out.push({sel:s, tag:e.tagName, cls:(e.className||'').toString().slice(0,80), x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height), vis: getComputedStyle(e).visibility, ov: getComputedStyle(e).overflow});
            });
          }
          return out.slice(0,80);
        }""")
        log("GEO:", json.dumps(geo, ensure_ascii=False)[:5000])
        log("CRUMBS:", json.dumps(page.eval_on_selector_all('.g19-crumb button,.g19-crumb .here','els=>els.map(e=>({t:(e.innerText||\"\").trim(),cls:e.className}))'), ensure_ascii=False))
        page.screenshot(path=G + "\\" + safe(tag)+".png", full_page=True)
        snapshot_logs = logs[-30:]
        for l in snapshot_logs: log("  ",l)

    def click_text(txt, nth=0, timeout=5000):
        loc = page.locator(f"text={txt}").nth(nth)
        loc.click(timeout=timeout)
        page.wait_for_timeout(1200)

    mark("01-welcome")
    # select project privhub via project selector or welcome card
    sel = page.locator('select')
    if sel.count() > 0:
        log("SELECTS:", json.dumps(page.eval_on_selector_all('select','els=>els.map(e=>({outer:e.outerHTML.slice(0,400),opts:[...e.options].map(o=>({v:o.value,t:o.text}))}))'), ensure_ascii=False)[:4000])
    # click welcome-project privhub
    card = page.locator('button.welcome-project:has-text("privhub")')
    if card.count()==0:
        card = page.locator('.welcome-project:has-text("privhub")')
    log("privhub card count:", card.count())
    if card.count()>0:
        card.first.click()
        page.wait_for_timeout(2000)
    mark("02-project-entered")
    # dump nav items
    log("NAV:", json.dumps(page.eval_on_selector_all('.ph-nav, nav button, aside button, [class*=nav] button','els=>els.slice(0,100).map(e=>({t:(e.innerText||\"\").trim().slice(0,50),cls:e.className}))'), ensure_ascii=False)[:5000])
    # save state for reuse
    ctx.storage_state(path=G+r"\state.json")

    def try_click_and_mark(label, candidates):
        for cand in candidates:
            loc = page.locator(cand)
            if loc.count()>0:
                try:
                    loc.first.click(timeout=5000)
                    page.wait_for_timeout(1800)
                    mark(label)
                    return True
                except Exception as e:
                    log("click failed", cand, str(e)[:200])
        log("NO CANDIDATE for", label)
        return False

    # Try dashboard nav / stats links
    found = try_click_and_mark("03-dashboard", ['button:has-text("驾驶舱")', 'text=驾驶舱', '[class*=dash]', 'a:has-text("驾驶舱")'])
    if not found:
        log("dashboard nav not found; will use direct URL attempts later")
    # files
    try_click_and_mark("04-files", ['button:has-text("文件")', '.ph-nav:has-text("文件")', 'text=文件'])
    # board
    try_click_and_mark("05-board", ['button:has-text("看板")', '.ph-nav:has-text("看板")'])
    # calendar
    try_click_and_mark("06-calendar", ['button:has-text("日历")', '.ph-nav:has-text("日历")'])
    # settings
    try_click_and_mark("07-settings", ['button:has-text("设置")', '.ph-nav:has-text("设置")'])

    # breadcrumb test: click 总览
    crumb = page.locator('.g19-crumb button:has-text("总览")')
    if crumb.count()>0:
        crumb.first.click(); page.wait_for_timeout(1500); mark("08-crumb-back-overview")
    else:
        log("CRUMB 总览 button NOT FOUND")
    # dark mode
    dark = page.locator('button:has-text("深色")')
    if dark.count()>0:
        dark.first.click(); page.wait_for_timeout(1200); mark("09-dark-mode")
    log("\n===== ALL CONSOLE/HTTP ISSUES =====")
    for l in logs:
        if ('CONSOLE[error]' in l or 'PAGEERROR' in l or 'HTTP ' in l): log(l)
    log("\n===== API REQUESTS =====")
    for l in reqs: log(l)
    b.close()
