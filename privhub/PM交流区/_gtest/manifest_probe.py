import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
  b=p.chromium.launch(headless=True);pg=b.new_page()
  pg.goto('http://127.0.0.1:3180/',wait_until='networkidle')
  pg.locator('input[placeholder="请输入用户名"]').fill('admin')
  pg.locator('input[placeholder="请输入密码"]').fill('admin123')
  pg.locator("button:has-text('登 录')").click();pg.wait_for_timeout(2000)
  m=pg.evaluate('()=>window.PrivHub.manifests.map(x=>({id:x.id,slots:x.slots,bar:(x.barItems||[]).map(b=>(b.view||b.slot))}))')
  print(json.dumps(m,ensure_ascii=False))
  b.close()
