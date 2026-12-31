"""Offline smoke test of the real bundled work frame in headless Chromium.

Requires Node 24, Python Playwright, and a Chromium install (or PW_CHANNEL).
The separate simulator run covers the ArkWeb-to-native handoff.
"""
import json
import os
from pathlib import Path
import subprocess
import time

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
MAIN = ROOT / "harmonyos/entry/src/main"
ORIGIN = "https://clowder.localhost"
PAGE = """<!doctype html><html><head></head><body>
<button id="open" onclick="document.querySelector('dialog').showModal()">Guide</button>
<dialog>Guide</dialog>
<button id="export">Export</button>
<script>
document.body.dataset.ready = "yes";
document.getElementById("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["trip"]));
  a.download = "trip.txt";
  a.click();
  URL.revokeObjectURL(a.href);
};
</script></body></html>"""

node = """
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { buildWorkPreviewSrcDoc } from './web/src/lib/workPreviewFit.ts';
const routes = stripTypeScriptTypes(readFileSync('harmonyos/entry/src/main/ets/Routes.ets','utf8'));
const {APP_POLICY, WORK_POLICY} = await import('data:text/javascript,' + encodeURIComponent(routes));
console.log(JSON.stringify({APP_POLICY, WORK_POLICY,
  html:buildWorkPreviewSrcDoc(readFileSync(0,'utf8'), 'test', 'https://clowder.localhost', true)}));
"""
assets = json.loads(subprocess.check_output(
    ["node", "--input-type=module", "-e", node], cwd=ROOT, input=PAGE.encode()
))
assert assets["APP_POLICY"] and assets["WORK_POLICY"]
unexpected = []


def serve(route):
    url = route.request.url
    if url == ORIGIN + "/":
        route.fulfill(content_type="text/html", body='<script>window.leak = true</script><iframe sandbox="allow-scripts"></iframe>',
                      headers={"Content-Security-Policy": assets["APP_POLICY"]})
    elif url == ORIGIN + "/work-frame.html":
        route.fulfill(path=MAIN / "resources/rawfile/work-frame.html",
                      headers={"Content-Security-Policy": assets["WORK_POLICY"]})
    elif url == ORIGIN + "/harmony-preview.js":
        route.fulfill(path=ROOT / "web/public/harmony-preview.js")
    else:
        unexpected.append(url)
        route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True, channel=os.environ.get("PW_CHANNEL"))
    page = browser.new_page()
    page.set_default_timeout(4000)
    page.route("**/*", serve)
    page.goto(ORIGIN)
    assert not page.evaluate("!!window.leak"), "inline script ran in app"
    page.evaluate("""html => {
      const frame = document.querySelector('iframe');
      window.events = [];
      addEventListener('message', e => {
        if (e.source !== frame.contentWindow || e.origin !== 'null') return;
        if (e.data === 'work-frame-ready') e.ports[0].postMessage(html);
        else if (e.data?.type) events.push(e.data);
      });
      frame.src='/work-frame.html';
    }""", assets["html"])
    work = page.frame_locator("iframe")
    work.locator("body[data-ready=yes]").wait_for()
    assert work.locator("body").evaluate("""async () => {
      if (self.origin !== 'null') return false;
      try { void parent.document; return false; } catch {}
      try { void localStorage.length; return false; } catch {}
      try { await fetch('https://example.invalid/check'); return false; } catch {}
      return true;
    }""") and not unexpected
    print("PASS scripts run only in the isolated frame, no app storage or fetch access")
    work.locator("#open").click()
    work.locator("dialog[open]").wait_for()
    def wait_event(kind):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if page.evaluate("kind => events.some(e=>e.type === kind && e.open !== false)", kind):
                return
            time.sleep(.05)
        raise AssertionError("missing " + kind)

    wait_event("work-modal")
    page.evaluate("document.querySelector('iframe').contentWindow.postMessage('work-dismiss', '*')")
    work.locator("dialog").wait_for(state="hidden")
    print("PASS dismiss the dialog without navigating away")
    work.locator("#export").click()
    wait_event("work-blob")
    assert page.evaluate("""async () => {
      const event = events.find(e=>e.type==='work-blob');
      return event.name === 'trip.txt' && await event.blob.text() === 'trip';
    }""")
    print("PASS detached anchor export survives immediate URL revocation")
    browser.close()
