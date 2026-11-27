import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
  b=p.chromium.launch(headless=True);pg=b.new_page(viewport={"width":1600,"height":1000})
  logs=[]
  pg.on("console",lambda m: logs.append(f"[{m.type}] {m.text}") if m.type=='error' else None)
  pg.goto('http://127.0.0.1:3180/',wait_until='networkidle')
  pg.locator('input[placeholder="请输入用户名"]').fill('admin')
  pg.locator('input[placeholder="请输入密码"]').fill('admin123')
  pg.locator("button:has-text('登 录')").click();pg.wait_for_timeout(2500)
  def show(tag):
    items=pg.evaluate("()=>({bar:window.PrivHub.barItems.map(x=>({t:x.title,v:x.view||x.slot,cap:x.capFeature||null,adminOnly:!!x.adminOnly})),cap:JSON.parse(JSON.stringify(window.PrivHub.cap)),role:window.PrivHub.AUTH&&window.PrivHub.AUTH.user&&window.PrivHub.AUTH.user.role, scenes:[...document.querySelectorAll('.ph-scene')].map(e=>e.innerText.trim().replace(/\\n/g,'|'))})")
    print(tag,json.dumps(items,ensure_ascii=False),flush=True)
  show("T+2.5s")
  pg.wait_for_timeout(3000)
  show("T+5.5s")
  print("errors:",logs,flush=True)
  b.close()
