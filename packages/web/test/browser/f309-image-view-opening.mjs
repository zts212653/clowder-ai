import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { painted, panOriginalPoint, pinch } from './f309-image-view-gestures.mjs';

/** A delayed real read and a declared transport failure; neither manufactures an admitted owner. */
export async function checkImageOpening({
  page,
  context,
  openSecond,
  expectedSize,
  touch,
  out,
  detail,
  api,
  originalDigest,
}) {
  let mode = 'held',
    unlock;
  const gate = new Promise((resolve) => {
    unlock = resolve;
  });
  let releaseMedia, noteMedia;
  const mediaGate = new Promise((resolve) => {
    releaseMedia = resolve;
  });
  const mediaRequested = new Promise((resolve) => {
    noteMedia = resolve;
  });
  const mediaPattern = '**/api/content-publications/*/media/*';
  const facts = {};
  const holdMedia = async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `${api}${url.pathname}${url.search}` });
    const bytes = await response.body();
    facts.ownerResponse = {
      status: response.status(),
      mime: response.headers()['content-type'],
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    noteMedia();
    await mediaGate;
    await route.fulfill({ response, body: bytes });
  };
  const pattern = '**/api/content-publications/resolve';
  const handler = async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (mode === 'held') await gate;
    else if (mode === 'failed')
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'author_probe_transport_unavailable' }),
      });
    return route.fallback();
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  };
  const ownerReady = async () => {
    const dialog = page.getByRole('dialog');
    const image = dialog.locator('img[data-testid="workspace-content-review-media"]');
    await image.waitFor();
    await image.evaluate((node) => node.decode());
    await dialog.getByTestId('artwork-chat-preview').waitFor({ state: 'hidden' });
    await painted(page);
    return dialog;
  };
  await context.route(pattern, handler);
  await context.route(mediaPattern, holdMedia);
  try {
    await close();
    const request = page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/content-publications/resolve',
    );
    await openSecond();
    await request;
    const dialog = page.getByRole('dialog'),
      preview = dialog.getByTestId('artwork-chat-preview');
    await preview.waitFor();
    const image = preview.locator('img'),
      area = preview.locator('[data-image-viewport]');
    await image.evaluate((node) => node.decode());
    assert.equal(await dialog.getByRole('button', { name: '圈选', exact: true }).count(), 0);
    assert.equal(await dialog.getByRole('group', { name: '图片查看' }).count(), 1);
    await preview.getByRole('button', { name: '100%', exact: true }).click();
    await painted(page);
    const box = await area.boundingBox();
    if (touch) {
      const point = detail ?? { x: expectedSize[0] * 0.6, y: expectedSize[1] * 0.6, label: 'original image body' };
      facts.pendingPan = await panOriginalPoint(page, area, image, point, expectedSize[0]);
      assert.ok(
        Math.abs(facts.pendingPan.after.x - facts.pendingPan.before.x) > 100,
        'the pending preview must really move horizontally into the original body before admission',
      );
    } else {
      await area.hover();
      await page.mouse.wheel(240, 240);
      await painted(page);
    }
    const beforeResolve = await image.boundingBox();
    facts.pending = {
      rect: beforeResolve,
      viewport: box,
      natural: await image.evaluate((i) => [i.naturalWidth, i.naturalHeight]),
      constraints: await image.evaluate((i) => ({
        maxWidth: getComputedStyle(i).maxWidth,
        maxHeight: getComputedStyle(i).maxHeight,
      })),
    };
    assert.ok(
      Math.abs(beforeResolve.width - expectedSize[0]) < 0.1 && Math.abs(beforeResolve.height - expectedSize[1]) < 0.1,
      `the unadmitted preview really shows 100% pixels: ${JSON.stringify(facts.pending)}`,
    );
    await page.screenshot({ path: path.join(out, 'pending-100.png') });
    mode = 'normal';
    unlock();
    const ownerImage = dialog.locator('img[data-testid="workspace-content-review-media"]');
    await ownerImage.waitFor({ state: 'attached' });
    await mediaRequested;
    assert.equal(facts.ownerResponse.status, 200);
    assert.equal(facts.ownerResponse.mime.split(';')[0], 'image/png');
    assert.equal(facts.ownerResponse.sha256, originalDigest);
    assert.equal(
      await ownerImage.evaluate((node) => node.complete && node.naturalWidth > 0),
      false,
      'the original canvas has mounted but its actual media response is still withheld',
    );
    await preview.waitFor({ state: 'visible' });
    const latestArea = await area.boundingBox();
    // The owner now exists. Continue using the preview before the original bytes decode:
    // capturing a position on resolve/mount would miss this last choice.
    if (touch) {
      facts.lateZoom = await pinch(page, area, image, false, { factor: 0.75 });
      facts.latePan = await panOriginalPoint(
        page,
        area,
        image,
        detail ?? { x: expectedSize[0] * 0.6, y: expectedSize[1] * 0.6 },
        expectedSize[0],
      );
    } else {
      const anchor = { x: latestArea.x + 150, y: latestArea.y + 100 };
      await page.mouse.move(anchor.x, anchor.y);
      await page.keyboard.down('Control');
      try {
        await page.mouse.wheel(0, -120);
      } finally {
        await page.keyboard.up('Control');
      }
      await page.mouse.wheel(120, 150);
      await painted(page);
    }
    const before = await image.boundingBox();
    const latestView = await preview.getByRole('group', { name: '图片查看' }).innerText();
    facts.latestBeforeDecode = {
      rect: before,
      viewport: latestArea,
      view: latestView,
      ownerMounted: true,
      ownerDecoded: false,
      scale: before.width / expectedSize[0],
    };
    assert.ok(
      Math.abs(before.width - beforeResolve.width) > 1,
      'a different final zoom was really chosen after owner mount',
    );
    await page.screenshot({ path: path.join(out, 'latest-before-decode.png') });
    releaseMedia();
    await ownerReady();
    await context.unroute(mediaPattern, holdMedia);
    const after = await ownerImage.boundingBox();
    const ownerArea = await dialog.getByRole('region', { name: '作品画面', exact: true }).boundingBox();
    facts.handoff = {
      before,
      after,
      previewArea: latestArea,
      ownerArea,
      viewPreserved:
        Math.abs(after.width / before.width - 1) < 0.001 &&
        (await dialog.getByRole('group', { name: '图片查看' }).innerText()) === latestView,
      originalLeftBefore: (latestArea.x - before.x) / (before.width / expectedSize[0]),
      originalLeftAfter: (ownerArea.x - after.x) / (after.width / expectedSize[0]),
      originalTopBefore: (latestArea.y - before.y) / (before.width / expectedSize[0]),
      originalTopAfter: (ownerArea.y - after.y) / (after.width / expectedSize[0]),
    };
    facts.handoff.xPreserved = Math.abs(facts.handoff.originalLeftBefore - facts.handoff.originalLeftAfter) < 2;
    facts.handoff.yPreserved = Math.abs(facts.handoff.originalTopBefore - facts.handoff.originalTopAfter) < 2;
    facts.handoff.positionPreserved = facts.handoff.xPreserved && facts.handoff.yPreserved;
    await page.screenshot({ path: path.join(out, 'admitted-after-preview.png') });
    await close();
    mode = 'failed';
    await openSecond();
    const readonly = page.getByRole('dialog');
    await readonly
      .getByRole('status')
      .filter({ hasText: /无法批注/ })
      .waitFor();
    assert.equal(await readonly.getByRole('button', { name: '圈选', exact: true }).count(), 0);
    assert.equal(await readonly.getByTestId('artwork-lightbox-owner').count(), 0);
    await readonly.getByRole('button', { name: '100%', exact: true }).click();
    await painted(page);
    const fallback = readonly.getByTestId('artwork-chat-preview').locator('img');
    await fallback.evaluate((image) => image.decode());
    await painted(page);
    assert.deepEqual(await fallback.evaluate((i) => [i.naturalWidth, i.naturalHeight]), expectedSize);
    const fallbackRect = await fallback.boundingBox();
    assert.ok(
      Math.abs(fallbackRect.width - expectedSize[0]) < 0.1 && Math.abs(fallbackRect.height - expectedSize[1]) < 0.1,
    );
    facts.fallback = {
      injectedStatus: 503,
      readonly: true,
      rect: await fallback.boundingBox(),
      reason: await readonly
        .getByRole('status')
        .filter({ hasText: /无法批注/ })
        .innerText(),
    };
    if (touch)
      facts.fallback.bodyPan = await panOriginalPoint(
        page,
        readonly.getByTestId('artwork-chat-preview').locator('[data-image-viewport]'),
        fallback,
        detail ?? { x: expectedSize[0] * 0.6, y: expectedSize[1] * 0.6 },
        expectedSize[0],
      );
    await page.screenshot({ path: path.join(out, 'source-failure-preview.png') });
    await close();
    mode = 'normal';
    await context.unroute(pattern, handler);
    await openSecond();
    await ownerReady();
    return facts;
  } finally {
    unlock();
    releaseMedia();
    await context.unroute(mediaPattern, holdMedia);
    await context.unroute(pattern, handler);
    await writeFile(path.join(out, 'opening.json'), JSON.stringify(facts, null, 2));
  }
}
