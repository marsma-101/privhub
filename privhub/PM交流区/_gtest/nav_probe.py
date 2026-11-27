import json
from playwright.sync_api import sync_playwright
OUT=r"G:\program\dsh-SQL\privhub\PM交流区\_gtest"
with sync_playwright() as p:
    b=p.chromium.launch(headless=True)
    ctx=b.new_context(viewport={"width":1600,"height":1000})
    ctx.add_init_script("""if(location.pathname!=='/')history.replaceState(null,'','/')""")
    page=ctx.new_page()
    logs=[]
    page.on("console", lambda m: logs.append(f"[{m.type}] {m.text}") if m.type in ('error','warning') else None)
    page.on("response", lambda r: logs.append(f"HTTP {r.status} {r.request.method} {r.url}") if r.status>=400 else None)
    page.goto("http://127.0.0.1:3180/",wait_until="networkidle")
    page.locator('input[placeholder="请输入用户名"]').fill("admin")
    page.locator('input[placeholder="请输入密码"]').fill("admin123")
    page.locator("button:has-text('登 录')").click(); page.wait_for_timeout(1800)
    page.locator('button.welcome-project:has-text("privhub")').first.click(); page.wait_for_timeout(1800)
    # dump ALL visible clickable elements with bounding
    info = page.evaluate("""() => {
      const els=[...document.querySelectorAll('button,[role=button],.ph-nav,.ph-scene,.ph-tnode,a,[tabindex]')];
      return els.filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}).slice(0,150).map(e=>{
        const r=e.getBoundingClientRect();
        return {tag:e.tagName,text:(e.innerText||'').trim().slice(0,45).replace(/\\n/g,'|'),cls:(e.className||'').toString().slice(0,70),id:e.id,x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),title:e.title||''};
      });
    }""")
    print("CLICKABLES:",json.dumps(info,ensure_ascii=False,indent=1))
    # click '更多'
    more=page.locator('.ph-scene.more')
    print("MORE cnt",more.count())
    if more.count()>0:
        more.first.click();page.wait_for_timeout(1200)
        print("AFTER MORE BODY:",repr(page.locator('body').inner_text()[:1500]))
        page.screenshot(path=OUT+r"\10-more-menu.png",full_page=True)
        info2=page.evaluate("""() => [...document.querySelectorAll('button,[role=button],.ph-nav,.ph-scene,a')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}).slice(0,120).map(e=>({text:(e.innerText||'').trim().slice(0,40).replace(/\\n/g,'|'),cls:(e.className||'').toString().slice(0,60)}))""")
        print("AFTER MORE CLICKABLES:",json.dumps(info2,ensure_ascii=False))
    print("ISSUES:",logs)
    b.close()
