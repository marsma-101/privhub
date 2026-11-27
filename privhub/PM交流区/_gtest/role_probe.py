import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
  b=p.chromium.launch(headless=True);pg=b.new_page(viewport={"width":1600,"height":1000})
  pg.goto('http://127.0.0.1:3180/',wait_until='networkidle')
  pg.locator('input[placeholder="请输入用户名"]').fill('admin')
  pg.locator('input[placeholder="请输入密码"]').fill('admin123')
  pg.locator("button:has-text('登 录')").click();pg.wait_for_timeout(2500)
  r=pg.evaluate("""()=>({
    role: window.PrivHub.AUTH.user.role,
    roleLabel: window.PrivHub.roleLabel(window.PrivHub.AUTH.user.role),
    isManager: window.PrivHub.isManager(),
    isSystemAdmin: window.PrivHub.isSystemAdmin(),
    capCan_nav_favorites: window.PrivHub.capCan('nav.favorites'),
    capCan_nav_agent: window.PrivHub.capCan('nav.agent'),
    capCan_dashboard_write: window.PrivHub.capCan('dashboard.write'),
    manifests: window.PrivHub.manifests.map(x=>({id:x.id,bar:(x.barItems||[]).map(b=>({v:b.view||b.slot,cap:b.capFeature||null}))}))
  })""")
  print(json.dumps(r,ensure_ascii=False,indent=1),flush=True)
  b.close()
