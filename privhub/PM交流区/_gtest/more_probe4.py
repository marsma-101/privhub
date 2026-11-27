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
    let root=null;
    document.querySelector('#app')._value&&Object.keys(document.querySelector('#app')).forEach(k=>{});
    const app=document.querySelector('#app');
    function findVue(el){for(const k in el){if(k.startsWith('__vue'))return el[k]}}
    root=findVue(app)||findVue(app.firstElementChild);
    if(!root)return {err:'no vue root', keys:Object.keys(app), childKeys:Object.keys(app.firstElementChild||{})};
    const out=[];const seen=new Set();
    function walk(c,d){if(!c||d>30||seen.has(c.uid))return;seen.add(c.uid);
      const nm=(c.type&&(c.type.name||c.type.__name))||'';
      if(String(nm).toLowerCase().includes('nav')) out.push({uid:c.uid,name:nm,props:c.props?JSON.stringify(c.props):'',moreOpen:c.proxy?c.proxy.moreOpen:undefined});
      if(c.subTree)walkV(c.subTree,d+1);if(c.children)c.children.forEach(ch=>walk(ch,d+1));
    }
    function walkV(v,d){if(!v||d>30)return;if(v.component)walk(v.component,d);(v.children||[]).forEach(ch=>walkV(ch,d+1));}
    walk(root,0);return out;
  }""")
  print(json.dumps(info,ensure_ascii=False),flush=True)
  b.close()
