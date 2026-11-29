import assert from 'node:assert/strict';
export const painted = (page) =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
export async function touchDrag(page, from, to) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const contact = (p) => [{ id: 1, ...p, radiusX: 2, radiusY: 2, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: contact(from) });
    for (const portion of [0.35, 0.7, 1])
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: contact({ x: from.x + (to.x - from.x) * portion, y: from.y + (to.y - from.y) * portion }),
      });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await painted(page);
  } finally {
    await cdp.detach();
  }
}
export async function pinch(page, area, stage, cancelTool = false, { factor = 1.5, anchor } = {}) {
  const pageScaleBefore = await page.evaluate(() => window.visualViewport?.scale ?? 1);
  const cdp = await page.context().newCDPSession(page),
    box = await area.boundingBox();
  assert.ok(box);
  const before = await stage.boundingBox();
  const x = anchor?.x ?? box.x + Math.min(box.width / 2, 200),
    y = anchor?.y ?? box.y + Math.min(box.height / 2, 160);
  const contacts = (distance) => [
    { id: 1, x: x - distance / 2, y },
    { id: 2, x: x + distance / 2, y },
  ];
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: contacts(100).slice(0, 1) });
    if (cancelTool) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: x - 35, y: y + 25 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: contacts(100).slice(0, 1) });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: contacts(100) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: contacts(100 * factor) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await painted(page);
    const after = await stage.boundingBox(),
      ratio = after.width / before.width;
    assert.equal(
      await page.evaluate(() => window.visualViewport?.scale ?? 1),
      pageScaleBefore,
      'the image pinch must not zoom the whole page',
    );
    assert.ok(Math.abs(ratio - factor) < 0.06, JSON.stringify({ before, after, ratio, factor }));
    if (!cancelTool) {
      assert.ok(
        Math.abs((x - after.x) / after.width - (x - before.x) / before.width) < 0.002,
        'pinch keeps the original x under the midpoint',
      );
      assert.ok(
        Math.abs((y - after.y) / after.height - (y - before.y) / before.height) < 0.002,
        'pinch keeps the original y under the midpoint',
      );
    }
    return { before, after, ratio, anchor: { x, y } };
  } finally {
    await cdp.detach();
  }
}
export async function panOriginalPoint(page, area, stage, point, naturalWidth) {
  const viewport = await area.boundingBox();
  const anchor = { x: viewport.x + viewport.width / 2, y: viewport.y + Math.min(viewport.height / 2, 200) };
  const before = await stage.boundingBox(),
    scale = before.width / naturalWidth,
    gestures = [];
  for (let n = 0; n < 60; n++) {
    const rect = await stage.boundingBox();
    const dx = anchor.x - rect.x - point.x * scale,
      dy = anchor.y - rect.y - point.y * scale;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) break;
    const from = {
      x: viewport.x + viewport.width * (dx < 0 ? 0.85 : 0.15),
      y: viewport.y + viewport.height * (dy < 0 ? 0.8 : 0.2),
    };
    const to = {
      x: from.x + Math.max(-viewport.width * 0.65, Math.min(viewport.width * 0.65, dx)),
      y: from.y + Math.max(-viewport.height * 0.6, Math.min(viewport.height * 0.6, dy)),
    };
    await touchDrag(page, from, to);
    gestures.push({ from, to });
  }
  const after = await stage.boundingBox();
  const observed = { x: (anchor.x - after.x) / scale, y: (anchor.y - after.y) / scale };
  assert.ok(Math.abs(after.width - before.width) < 0.1, 'single-finger reading must not change scale');
  assert.ok(
    Math.abs(observed.x - point.x) < 2 && Math.abs(observed.y - point.y) < 2,
    JSON.stringify({ point, observed, before, after, anchor }),
  );
  return { point, observed, before, after, scale, anchor, gestures };
}
export async function scrollToLastLine(page, area, stage, touch) {
  const viewport = await area.boundingBox();
  if (!touch) {
    await area.hover();
    await page.mouse.wheel(0, 100000);
    await painted(page);
    return;
  }
  const from = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height - 70 };
  const to = { x: from.x, y: viewport.y + 20 };
  for (let count = 0; count < 35; count++) {
    const rect = await stage.boundingBox();
    if (rect.y + rect.height <= viewport.y + viewport.height - 44) return;
    await touchDrag(page, from, to);
  }
  assert.fail('the actual single-finger gesture cannot reach the final line');
}
export async function scrollToFirstLine(page, area, stage, touch) {
  const viewport = await area.boundingBox();
  if (!touch) {
    await area.hover();
    await page.mouse.wheel(0, -100000);
    await painted(page);
    return;
  }
  const from = { x: viewport.x + viewport.width / 2, y: viewport.y + 30 };
  const to = { x: from.x, y: viewport.y + viewport.height - 70 };
  for (let count = 0; count < 40; count++) {
    if ((await stage.boundingBox()).y >= viewport.y - 1) return;
    await touchDrag(page, from, to);
  }
  assert.fail('a view-mode finger drag cannot return to the first line');
}
