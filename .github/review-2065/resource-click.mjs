import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForRendererDocument } from '../desktop-acceptance/renderer-document.mjs';
import { revealOriginalMessage } from './renderer-view.mjs';

export function sameResourceUrl(actual, expected) {
  const a = new URL(actual), e = new URL(expected, 'http://localhost:3004');
  if (a.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(a.hostname) ||
      !['3003', '3004'].includes(a.port)) return false;
  const uploadPath = value => value.replace(/^\/api\/uploads\//, '/uploads/');
  if (e.pathname.startsWith('/uploads/')) return uploadPath(a.pathname) === e.pathname;
  return a.pathname === e.pathname && ['worktreeId', 'path'].every(key =>
    a.searchParams.getAll(key).length === 1 && e.searchParams.getAll(key).length === 1 &&
    a.searchParams.get(key) === e.searchParams.get(key));
}

export function completedResourceResponse(responses, expectedUrl) {
  return responses.find(response => response.complete && response.method === 'GET' &&
    sameResourceUrl(response.url, expectedUrl));
}

// These are evidence probes. A failed locator or missing response is retained, never called a UI pass.
export async function probeResourceClicks({ call, evaluate, expected, responses, evidence, label }) {
  const results = [];
  for (const [kind, text, url, digest] of [
    ['workspace-image', 'Original workspace image', expected.imageUrl, expected.pictureSha256],
    ['uploaded-document', 'old-upload.txt', expected.uploadUrl, expected.uploadSha256],
  ]) {
    const result = { kind, actualMouseClick: false, originalResponseMatched: false };
    try {
      await call('Page.navigate', { url: 'http://localhost:3003/thread/' + encodeURIComponent(expected.threadId) });
      await waitForRendererDocument({ read: () => evaluate('({origin:location.origin,readyState:document.readyState,hasBody:!!document.body})'), origin: 'http://localhost:3003' });
      const visibility = await revealOriginalMessage(call, evaluate, expected.nonce);
      if (!visibility?.visible && !visibility?.textInViewport) throw new Error('Original message did not enter the viewport before clicking');
      const point = await evaluate(`(() => {
        const root = document.querySelector('[data-mid="' + ${JSON.stringify(expected.messageId)} + '"]') || document.body;
        const items = [...root.querySelectorAll('button,a,[role="button"],[data-act]')]
          .filter(el => el.textContent.includes(${JSON.stringify(text)}) && el.textContent.trim().length < 200)
          .sort((a,b) => a.textContent.length - b.textContent.length);
        const el = items[0]; if (!el) return null;
        el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x,y);
        return r.width && r.height && hit && el.contains(hit) ? { x,y,element:el.outerHTML.slice(0,700) } : null;
      })()`);
      if (!point) throw new Error('No unobscured matching resource control');
      result.control = point.element;
      const responseStart = responses.length;
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      result.actualMouseClick = true;
      for (let n = 0; n < 60; n++) {
        const response = completedResourceResponse(responses.slice(responseStart), url);
        if (response) {
          const body = await call('Network.getResponseBody', { requestId: response.requestId });
          const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
          const actual = createHash('sha256').update(bytes).digest('hex');
          result.response = { url: response.url, status: response.status, sha256: actual };
          result.originalResponseMatched = response.status === 200 && actual === digest;
          break;
        }
        await delay(250);
      }
    } catch (error) { result.error = error.message; }
    const screenshot = await call('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(evidence, label + '-clicked-' + kind + '.png'), Buffer.from(screenshot.data, 'base64'));
    results.push(result);
    fs.writeFileSync(path.join(evidence, label + '-ui-resource-clicks.json'), JSON.stringify(results, null, 2));
  }
  return results;
}
