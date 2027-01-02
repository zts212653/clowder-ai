# SPDX-License-Identifier: MIT
"""用无网络的全新浏览器上下文复验本地交互样例。"""
import hashlib
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright


def check(page, width):
    page.set_default_timeout(10000)
    page.goto(Path(sys.argv[1]).resolve().as_uri())
    q = page.locator
    q("#topic-1").wait_for()
    assert page.evaluate("document.body.scrollWidth <= innerWidth")
    assert "2031f11ae46a" in q("#history").inner_text()
    q("#message").fill("话题一的草稿")
    q("#new").click()
    assert q("#message").input_value() == ""
    q("#message").fill("猫咖QA-1235")
    q("#send").click()
    q("#answer-2").wait_for()
    result = q("#answer-2").inner_text()
    assert "fc6390013d6f" in result and "2031f11ae46a" not in result
    assert "猫咖QA-1234" not in q("#history").inner_text()
    q("#topic-1").click()
    assert q("#message").input_value() == "话题一的草稿"
    q("#restore").click()
    page.get_by_text("已恢复 2 条", exact=True).wait_for()
    assert "猫咖QA-1235" in q("#history").inner_text()
    q("#topic-1").click()
    assert q("#message").input_value() == ""
    value = "只续话题一 " + str(width)
    q("#message").fill(value)
    q("#message").press("Control+Enter")
    q("#answer-3").wait_for()
    result = q("#answer-3").inner_text()
    assert hashlib.sha256(value.encode()).hexdigest()[:12] in result
    assert "2031f11ae46a" in result and "fc6390013d6f" not in result
    q("#member").select_option("kimi")
    q("#message").fill("<i>仅给 Kimi</i>")
    q("#send").click()
    q("#answer-4").wait_for()
    result = q("#answer-4").inner_text()
    assert "kimi" in result and "背景" not in result and not q("#history i").count()
    q("#message").fill("超" * 342)
    assert q("#send").is_disabled()
    q("#reset").click()
    q("#answer-1").wait_for()
    assert q("#topic-2").count() == 0 and not q("#answer-3").count()
    assert page.evaluate("document.body.scrollWidth <= innerWidth")


with sync_playwright() as engine:
    browser = engine.chromium.launch(channel="msedge", headless=True, chromium_sandbox=True,
                                     args=["--disable-background-networking", "--disable-sync"])
    try:
        for width in (1260, 390, 790):
            ctx = browser.new_context(offline=True, viewport={"width": width, "height": 900})
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.on("request", lambda req: errors.append("outgoing") if req.url.startswith("http") else None)
            check(page, width)
            assert not errors, errors
            print(width, "ok", flush=True)
            ctx.close()
    finally:
        browser.close()
