from playwright.sync_api import sync_playwright
with sync_playwright() as p:
  b=p.chromium.launch(headless=True);pg=b.new_page(viewport={"width":1600,"height":1000})
  pg.goto('http://127.0.0.1:3180/',wait_until='networkidle')
  pg.locator('input[placeholder="请输入用户名"]').fill('admin')
  pg.locator('input[placeholder="请输入密码"]').fill('admin123')
  pg.locator("button:has-text('登 录')").click();pg.wait_for_timeout(1500)
  pg.locator('button.welcome-project:has-text("privhub")').first.click();pg.wait_for_timeout(1500)
  for i in range(2):
    pg.locator('.ph-scene.more').first.click();pg.wait_for_timeout(800)
    print('click',i+1,'moreOpen?? drawerCount=',pg.locator('.pnav-drawer').count(),'moreClass=',pg.locator('.ph-scene.more').first.get_attribute('class'),flush=True)
  b.close()
