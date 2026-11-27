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
    const app=document.querySelector('#app').__vue_app__;
    const out=[];
    function walk(vnode,depth){
      if(!vnode||depth>15)return;
      const c=vnode.component;
      if(c&&c.type&&c.type.name==='shell-project-nav'){
        out.push({part:c.props&&c.props.part,moreOpen:c.proxy&&c.proxy.moreOpen,methods:Object.keys(c.proxy||{})});
      }
      (vnode.children||[]).forEach(ch=>walk(ch,depth+1));
      if(c&&c.subTree)walk(c.subTree,depth+1);
    }
    if(app&&app._instance&&app._instance.subTree)walk(app._instance.subTree,0);
    return out;
  }""")
  print(json.dumps(info,ensure_ascii=False),flush=True)
  b.close()
