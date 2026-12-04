"""阿测 E2E 工具：Playwright 连接隔离实例（3190），只读界面操作 + 截图 + 网络计时。"""
import json, time, sys, os
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:3190"
OUT = r"G:\program\dsh-SQL\privhub\PM交流区\报告"

def new_page(pw, label):
    browser = pw.chromium.launch(executable_path=r"C:\Users\Administrator\AppData\Local\ms-playwright\chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe", headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    logs = []
    page.on("console", lambda m: logs.append(("console:" + m.type, m.text)))
    page.on("pageerror", lambda e: logs.append(("pageerror", str(e))))
    return browser, ctx, page, logs

def login(page, user="admin", pwd="admin123"):
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.wait_for_load_state("networkidle", timeout=30000)
    # 登录表单是插件渲染的：先侦察 DOM
    return page

def shot(page, name):
    path = os.path.join(OUT, name)
    page.screenshot(path=path, full_page=True)
    return path
