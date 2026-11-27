import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
  b=p.chromium.launch(headless=True);pg=b.new_page(viewport={"width":1600,"height":1000})
  pg.goto('http://127.0.0.1:3180/',wait_until='networkidle')
  pg.locator('input[placeholder="请输入用户名"]').fill('admin')
  pg.locator('input[placeholder="请输入密码"]').fill('admin123')
  pg.locator("button:has-text('登 录')").click();pg.wait_for_timeout(1500)
  pg.locator('button.welcome-project:has-text("privhub")').first.click();pg.wait_for_timeout(1500)
  info=pg.evaluate("""()=>{
    const el=document.querySelector('.ph-scenes');
    const keys=Object.keys(el).filter(k=>k.startsWith('__vue')||k.startsWith('_vnode'));
    const vnode=el.__vnode; let c=vnode&&vnode.component;
    const out=[];
    while(c){out.push({type:c.type&&c.type.name,uid:c.uid,props:c.props?JSON.stringify(c.props).slice(0,200):null,moreOpen:c.proxy?c.proxy.moreOpen:undefined});c=c.parent}
    return {keys,chain:out};
  }""")
  print(json.dumps(info,ensure_ascii=False),flush=True)
  b.close()
