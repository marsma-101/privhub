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
    const root=document.querySelector('#app').__vue_app__._instance;
    const out=[];const seen=new Set();
    function walk(c,depth){if(!c||depth>25||seen.has(c.uid))return;seen.add(c.uid);
      const nm=(c.type&&(c.type.name||c.type.__name))||'';
      if(nm.toLowerCase().includes('projectnav')||nm.toLowerCase().includes('shell-project-nav')||nm.includes('project-nav')){
        out.push({uid:c.uid,name:nm,props:c.props,moreOpen:c.proxy&&c.proxy.moreOpen,subCount:c.subTree&&c.subTree.children?c.subTree.children.length:0});
      }
      if(c.subTree)walkSub(c.subTree,depth+1);
      c.children.forEach(ch=>walk(ch,depth+1));
    }
    function walkSub(v,depth){if(!v||depth>25)return;if(v.component)walk(v.component,depth);(v.children||[]).forEach(ch=>walkSub(ch,depth+1));}
    walk(root,0);return out;
  }""")
  print(json.dumps(info,ensure_ascii=False),flush=True)
  b.close()
