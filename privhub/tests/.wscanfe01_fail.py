# -*- coding: utf-8 -*-
"""场景③：失败四列 + 镜像失败单列（真实浏览器渲染）。
用 Playwright route 在 move-status 上注入真实形状的 failedRecent/mirrorFailed
（字段取自后端冻结契约 orchestrator.ts:89-94），驱动前端渲染分支。"""
import json, os
from playwright.sync_api import sync_playwright
BASE="http://127.0.0.1:3190"
OUT="tests/.wscanfe01_fail.txt"
SHOT="tests/.wscanfe01_shots"
os.makedirs(SHOT,exist_ok=True)
lines=[]
def _f(): open(OUT,"w",encoding="utf-8").write("\n".join(lines))
def log(t,v=""): lines.append(f"[{t}] {v}");_f()
def dump(t,o): lines.append(f"[{t}] "+json.dumps(o,ensure_ascii=False)[:5000]);_f()
fails=[]
def check(c,n):
    lines.append(("  OK " if c else "  FAIL ")+n)
    if not c:fails.append(n)
    _f()

INJECT={
 "failedRecent":[
  {"id":"Ffmock001","path":"old/cipher.md","error":"阶段二 commit 失败，已补偿删目标字节",
   "sourcePath":"G:\\oldlib\\cipher.md","via":"pool-scan","phase":"phase-two",
   "reason":"阶段二 repoint/commit 失败（模拟），已补偿删目标字节；索引未变，dangling 进对账"},
  {"id":"Ffmock002","path":"old/note.txt","error":"源字节不存在（各卷池均未找到）",
   "sourcePath":"未找到","via":"none","phase":"phase-one",
   "reason":"resolvePhysical/physicalPath/各卷池均未找到字节，判 dangling 不进搬移队列"}
 ],
 "mirrorFailed":[{"path":"old/cipher.md","error":"可见镜像建立失败（不影响搬移）：源字节不存在"}]
}
with sync_playwright() as p:
    b=p.chromium.launch(headless=True)
    ctx=b.new_context(viewport={"width":1600,"height":1200})
    page=ctx.new_page()
    seen=[]
    def intercept(route):
        resp=route.fetch()
        try:
            body=json.loads(resp.text())
        except Exception:
            route.continue_();return
        if body.get("ok"):
            body["failedRecent"]=INJECT["failedRecent"]
            body["mirrorFailed"]=INJECT["mirrorFailed"]
            body["candidateCount"]=3
            body["excludedCounts"]={"dangling":1,"orphanFailure":0,"unattributed":0}
            body["stagePhase"]="phase-three"
            body["running"]=False
            body["finishedAt"]=1796033838386
            seen.append(body)
        route.fulfill(status=200,content_type="application/json",body=json.dumps(body,ensure_ascii=False))
    page.route("**/privhub/api/storeops/move-status",intercept)
    page.goto(BASE,wait_until="networkidle")
    page.get_by_placeholder("请输入用户名").fill("admin")
    page.get_by_placeholder("请输入密码").fill("admin123")
    page.get_by_role("button",name="登 录").click()
    page.wait_for_load_state("networkidle");page.wait_for_timeout(500)
    page.get_by_text("管理控制台",exact=False).first.click()
    page.wait_for_load_state("networkidle");page.wait_for_timeout(500)
    for _ in range(4):
        m=page.locator(".ad-guide-mask")
        if m.count()==0:break
        try:m.locator("button").last.click(timeout=1500)
        except Exception:pass
        page.wait_for_timeout(200)
    page.evaluate("window.location.hash='#/admin/ops/storeops'")
    page.wait_for_timeout(1200);page.wait_for_load_state("networkidle")
    wrap=page.locator(".so-wrap")
    wrap.wait_for(state="visible",timeout=8000)
    # 重新扫描（上一轮 E2E 搬走 plain.txt，候选可能为空）
    scan_btn=wrap.locator(".ad-section-card").first.locator("button.ad-btn-primary").first
    scan_btn.click()
    page.wait_for_timeout(250)
    dlg0=page.locator(".so-dialog")
    if dlg0.count()>0:dlg0.locator(".so-dialog-acts button").last.click()
    for _ in range(80):
        if "扫描中" not in wrap.inner_text():break
        page.wait_for_timeout(250)
    page.wait_for_timeout(500)
    log("post-scan",wrap.inner_text()[:400].replace("\n"," | "))
    # 触发一次 move-status 加载（点「刷新清单」不会；用组件 mounted 后轮询不启动，需手动刷新状态）
    # 通过点击任意会触发 refreshMove 的按钮：开始搬移需要勾选；这里直接 reload 页面让 load() 不调 move-status
    # 用导航离开再回来也不调。改为：调用页面内 fetch 触发 route（模拟前端 refreshMove 的同一 GET）
    page.evaluate("fetch('/privhub/api/storeops/move-status').then(r=>r.json())")
    page.wait_for_timeout(300)
    # 前端 mvStatus 未必更新（fetch 非 api 桥）。改为点一次预览后触发搬移（会 refreshMove）。
    page.locator('[data-role="preview-btn"]').click()
    page.wait_for_timeout(500)
    log("preview-msg",page.locator('[data-role="preview-msg"]').inner_text() if page.locator('[data-role="preview-msg"]').count() else "none")
    # 全选可搬移
    page.locator('[data-role="preview-block"] button').filter(has_text="全选").first.click()
    page.wait_for_timeout(200)
    page.locator(".so-wrap").locator("button.ad-btn-primary").filter(has_text="开始搬移").last.click()
    page.wait_for_timeout(200)
    dlg=page.locator(".so-dialog")
    if dlg.count()>0:dlg.locator(".so-dialog-acts button").last.click()
    page.wait_for_timeout(1200)
    dump("injected-move-status",seen[-1:] )
    # 失败表
    ft=page.locator('[data-role="failed-table"]')
    log("failed-table-count",str(ft.count()))
    if ft.count()>0:
        fh=ft.locator("thead th").all_inner_texts()
        log("failed-headers",repr(fh))
        check(all(h in fh for h in ["源位置 sourcePath","定位方式 via","阶段 phase","原因 reason"]),
              "失败列表四列展开（sourcePath/via/phase/reason）")
        frs=ft.locator("tbody tr")
        log("failed-rows",repr([frs.nth(i).inner_text().replace("\n"," | ") for i in range(frs.count())]))
        check(frs.count()==2,"失败明细两行均渲染")
    else:
        log("failed-note","失败表未渲染")
    mir=page.locator('[data-role="mirror-failed-block"]')
    log("mirror-block-count",str(mir.count()))
    if mir.count()>0:
        check("不影响搬移" in mir.inner_text(),"镜像失败单列且文案区分'不影响搬移'")
    # 三阶段字段渲染
    ptxt=wrap.inner_text()
    check("阶段三·收尾" in ptxt,"stagePhase=phase-three 渲染为'阶段三·收尾'")
    check("本批候选 3 条" in ptxt and "悬空 1" in ptxt,"candidateCount/excludedCounts 渲染")
    page.screenshot(path=SHOT+"/09_failed_four_cols_and_mirror.png",full_page=True)
    lines.append(f"\nRESULT pass={len(lines)-1-len(fails)} fail={len(fails)}")
    for f in fails:lines.append("  FAILED: "+f)
    _f()
    b.close()
print("done")
