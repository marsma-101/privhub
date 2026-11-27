import json,re
from playwright.sync_api import sync_playwright
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"
with sync_playwright() as p:
  b=p.chromium.launch(headless=True)
  page=b.new_page(viewport={"width":1600,"height":1000})
  logs=[]
  page.on("response",lambda r: logs.append(f"{r.status} {r.url}") if r.status>=400 else None)
  page.goto("http://127.0.0.1:3180/",wait_until="networkidle")
  page.locator('input[placeholder="请输入用户名"]').fill("admin");page.locator('input[placeholder="请输入密码"]').fill("admin123")
  page.locator("button:has-text('登 录')").click();page.wait_for_timeout(1500)
  page.locator('button.welcome-project:has-text("privhub")').first.click();page.wait_for_timeout(1500)
  def snap(tag):
    data=page.evaluate("""() => {
      const out={nav:{project:window.PrivHub.nav.project,activeView:window.PrivHub.nav.activeView,entries:window.PrivHub.nav.entries.length},badges:JSON.parse(JSON.stringify(window.PrivHub.badges||{})),scenes:[...document.querySelectorAll('.ph-scene')].map(e=>({t:e.innerText.trim().replace(/\\n/g,'|'),cls:e.className})),crumb:[...document.querySelectorAll('.g19-crumb>*')].map(e=>e.innerText.trim())};
      return out;
    }""")
    print(tag,json.dumps(data,ensure_ascii=False),flush=True)
  snap("AFTER-ENTER")
  page.locator('select.project-select').select_option('privhub');page.wait_for_timeout(1500)
  snap("AFTER-SELECT")
  print("ISSUES:",logs,flush=True)
  b.close()
