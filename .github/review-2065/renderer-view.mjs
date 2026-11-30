import { setTimeout as delay } from 'node:timers/promises';

// Drive the installed UI's own dismiss actions. Text behind a scrim is not visible evidence.
export async function revealOriginalMessage(call, evaluate, nonce, maxAttempts = 90) {
  let state;
  for (let n = 0; n < maxAttempts; n++) {
    state = await evaluate(`(async () => {
      if (!document.body) return { visible: false };
      const later = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '稍后再看');
      const box = later?.getBoundingClientRect();
      const guide = !!document.querySelector('.pop-host[data-pop="guide"]');
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walk.nextNode())) {
        const start = node.textContent.indexOf(${JSON.stringify(nonce)});
        if (start < 0 || node.parentElement.closest('script,style')) continue;
        node.parentElement.scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const range = document.createRange();
        range.setStart(node, start); range.setEnd(node, start + ${nonce.length});
        const r = range.getBoundingClientRect();
        const x = r.x + Math.min(r.width / 2, 30), y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const style = getComputedStyle(node.parentElement);
        const messageRoot = node.parentElement.closest('[data-mid]');
        const textHit = !!hit && (node.parentElement.contains(hit) ||
          (!!messageRoot && messageRoot.contains(hit) && hit.contains(node.parentElement)));
        const inViewport = !guide && r.width > 0 && r.height > 0 && style.visibility === 'visible' &&
          style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
        return { visible: inViewport && textHit, textInViewport: inViewport,
          visualReviewRequired: inViewport && !textHit,
          hitElement: hit?.outerHTML?.slice(0,700), textElement: node.parentElement.outerHTML.slice(0,700),
          hitPoint: { x, y },
          guide, messageRect: { x: r.x, y: r.y, width: r.width, height: r.height },
          dismissLater: box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null };
      }
      return { visible: false, guide, dismissLater: box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null };
    })()`);
    if (state.guide) {
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    } else if (state.dismissLater) {
      const point = state.dismissLater;
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    } else if (state.visible || state.visualReviewRequired) return state;
    if (n + 1 < maxAttempts) await delay(1000);
  }
  return state;
}
