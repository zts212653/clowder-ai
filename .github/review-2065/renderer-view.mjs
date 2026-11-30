import { setTimeout as delay } from 'node:timers/promises';

// Drive the installed UI's own dismiss actions. Text behind a scrim is not visible evidence.
export async function revealOriginalMessage(call, evaluate, nonce) {
  let state;
  for (let n = 0; n < 90; n++) {
    state = await evaluate(`(() => {
      if (!document.body) return { visible: false };
      const later = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '稍后再看');
      const box = later?.getBoundingClientRect();
      const guide = !!document.querySelector('.pop-host[data-pop="guide"]');
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walk.nextNode())) {
        const start = node.textContent.indexOf(${JSON.stringify(nonce)});
        if (start < 0 || node.parentElement.closest('script,style')) continue;
        node.parentElement.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.setStart(node, start); range.setEnd(node, start + ${nonce.length});
        const r = range.getBoundingClientRect();
        const x = r.x + Math.min(r.width / 2, 30), y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const style = getComputedStyle(node.parentElement);
        return { visible: !guide && r.width > 0 && r.height > 0 && style.visibility === 'visible' &&
          style.display !== 'none' && !!hit && node.parentElement.contains(hit),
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
    } else if (state.visible) return state;
    await delay(1000);
  }
  return state;
}
