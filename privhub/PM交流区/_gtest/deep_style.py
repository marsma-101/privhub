import json,re
from playwright.sync_api import sync_playwright
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"
def shot(page,name): page.screenshot(path=OUT+"\\"+name+".png",full_page=True)

def geom(page):
  return page.evaluate("""() => {
    const out={};
    for (const s of ['.app-top','.main','.app-side','.v3-side','.layer-bar','.ph-scenes','.main-welcome','.ph-nav','.g19-crumb']){
      const e=document.querySelector(s); if(!e) continue; const r=e.getBoundingClientRect(); const cs=getComputedStyle(e);
      out[s]={x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),sw:e.scrollWidth,sh:e.scrollHeight,cw:e.clientWidth,ch:e.clientHeight,ovx:cs.overflowX,ovy:cs.overflowY};
    }
    return out;
  }""")

with sync_playwright() as p:
  b=p.chromium.launch(headless=True)
  ctx=b.new_context(viewport={"width":1600,"height":1000})
  page=ctx.new_page()
  logs=[]
  page.on("console",lambda m: logs.append(f"[{m.type}] {m.text}") if m.type in ('error','warning') else None)
  page.on("response",lambda r: logs.append(f"HTTP {r.status} {r.url}") if r.status>=400 else None)
  page.goto("http://127.0.0.1:3180/",wait_until="networkidle")
  page.locator('input[placeholder="请输入用户名"]').fill("admin");page.locator('input[placeholder="请输入密码"]').fill("admin123")
  page.locator("button:has-text('登 录')").click();page.wait_for_timeout(1500)
  page.locator('button.welcome-project:has-text("privhub")').first.click();page.wait_for_timeout(1500)
  print("TOP GEOM:",json.dumps(geom(page),ensure_ascii=False),flush=True)
  # breadcrumb return test
  print("CRUMB BEFORE:",page.eval_on_selector_all('.g19-crumb button,.g19-crumb .here','els=>els.map(e=>e.innerText.trim())'),flush=True)
  crumb=page.locator('.g19-crumb button:has-text("总览")')
  if crumb.count()>0:
    crumb.first.click();page.wait_for_timeout(1200)
    print("AFTER CRUMB BODY:",repr(page.locator('body').inner_text()[:400]),flush=True)
    print("AFTER CRUMB CRUMBS:",page.eval_on_selector_all('.g19-crumb button,.g19-crumb .here','els=>els.map(e=>e.innerText.trim())'),flush=True)
    shot(page,"11-crumb-back")
  # re-enter project via select
  page.locator('select.project-select').select_option('privhub');page.wait_for_timeout(1500)
  # nav to board via JS and click top-bar 我的 to see me view
  page.evaluate("()=>window.PrivHub.nav.setActiveView('taskboard',{noToggle:true})");page.wait_for_timeout(1200)
  # open side panel on files
  page.evaluate("()=>window.PrivHub.nav.setActiveView('files',{noToggle:true})");page.wait_for_timeout(1200)
  side=page.locator('.v3-side-reopen')
  if side.count()>0:
    side.first.click();page.wait_for_timeout(1200)
    print("SIDE OPEN GEOM:",json.dumps(geom(page),ensure_ascii=False),flush=True)
    print("SIDE BODY:",repr(page.locator('body').inner_text()[-700:]),flush=True)
    shot(page,"12-side-panel")
  # dark mode screenshot on files page
  page.locator('button:has-text("深色")').first.click();page.wait_for_timeout(1000)
  print("DARK GEOM:",json.dumps(geom(page),ensure_ascii=False),flush=True)
  print("DARK BG:",page.evaluate("()=>getComputedStyle(document.body).backgroundColor"),flush=True)
  shot(page,"13-dark-files")
  # dark home view
  page.evaluate("()=>window.PrivHub.nav.setActiveView('home',{noToggle:true})");page.wait_for_timeout(1500)
  shot(page,"14-dark-home")
  # small viewport test
  page.set_viewport_size({"width":1280,"height":800});page.wait_for_timeout(800)
  print("SMALL GEOM:",json.dumps(geom(page),ensure_ascii=False),flush=True)
  shot(page,"15-small-viewport")
  # 1024 viewport
  page.set_viewport_size({"width":1024,"height":768});page.wait_for_timeout(800)
  print("1024 GEOM:",json.dumps(geom(page),ensure_ascii=False),flush=True)
  shot(page,"16-1024-viewport")
  print("ISSUES:",json.dumps(logs[-25:],ensure_ascii=False),flush=True)
  b.close()
