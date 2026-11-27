import json
from playwright.sync_api import sync_playwright
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"
with sync_playwright() as p:
  b=p.chromium.launch(headless=True)
  page=b.new_page(viewport={"width":1600,"height":1000})
  page.goto("http://127.0.0.1:3180/",wait_until="networkidle")
  page.locator('input[placeholder="请输入用户名"]').fill("admin");page.locator('input[placeholder="请输入密码"]').fill("admin123")
  page.locator("button:has-text('登 录')").click();page.wait_for_timeout(1800)
  page.locator('button.welcome-project:has-text("privhub")').first.click();page.wait_for_timeout(1500)
  print("barItems:",json.dumps(page.evaluate("()=>window.PrivHub.barItems.map(b=>({t:b.title,v:b.view||b.slot,g:b.group,cap:b.capFeature||null}))"),ensure_ascii=False),flush=True)
  print("capCan cache:",json.dumps(page.evaluate("()=>({cap:window.PrivHub.cap, admin:window.PrivHub.AUTH&&window.PrivHub.AUTH.user&&window.PrivHub.AUTH.user.role})"),ensure_ascii=False),flush=True)
  # open 更多 drawer and dump items
  more=page.locator('.ph-scene.more')
  if more.count()>0:
    more.first.click();page.wait_for_timeout(700)
    print("drawer:",json.dumps(page.evaluate("()=>[...document.querySelectorAll('.pnav-drawer .ph-sub-item,.pnav-drawer button')].map(e=>(e.innerText||'').trim().replace(/\\n/g,'|')).slice(0,80)"),ensure_ascii=False),flush=True)
    page.screenshot(path=OUT+r"\17-drawer-items.png",full_page=True)
  b.close()
