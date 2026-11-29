import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { painted, panOriginalPoint, pinch, scrollToFirstLine, touchDrag } from './f309-image-view-gestures.mjs';

// 20px number + 2px stroke; SVG layout can round at subpixel boundaries after a pinch.
const maxBadgeDiameter = 22 + 0.1;

export async function checkBottomPlace({ page, dialog, stage, area, width, owner, out, detail }) {
  const secondSrc = await dialog.locator('img[data-testid="workspace-content-review-media"]').getAttribute('src');
  await dialog.getByRole('button', { name: '圈选', exact: true }).click();
  const numbered = page.getByTestId('context-attachment-list').getByTestId('media-selection-number');
  let detailProof;
  if (width === 390) {
    await pinch(page, area, stage, true);
    assert.equal(
      await numbered.count(),
      0,
      'a second finger cancels the transient region instead of submitting a false point',
    );
    const circle = dialog.getByRole('button', { name: '圈选', exact: true });
    if ((await circle.getAttribute('aria-pressed')) === 'true') await circle.click();
    await dialog.getByRole('button', { name: '100%', exact: true }).click();
    await painted(page);
    const natural = await dialog
      .locator('img[data-testid="workspace-content-review-media"]')
      .evaluate((image) => ({ width: image.naturalWidth, height: image.naturalHeight }));
    const point = detail ?? { x: natural.width * 0.6, y: natural.height * 0.6, label: 'original image detail' };
    const horizontal = await panOriginalPoint(page, area, stage, point, natural.width);
    assert.ok(
      Math.abs(horizontal.after.x - horizontal.before.x) > 100,
      'read the body by actual horizontal finger panning',
    );
    const zoom = await pinch(page, area, stage, false, { factor: 0.6, anchor: horizontal.anchor });
    await page.screenshot({ path: path.join(out, 'detail.png') });
    await dialog.getByRole('button', { name: '100%', exact: true }).click();
    await painted(page);
    const forSelection = await panOriginalPoint(page, area, stage, point, natural.width);
    assert.ok(Math.abs(forSelection.scale - 1) < 0.001, 'the nearby circle still names actual 100% original pixels');
    detailProof = { label: point.label, point, horizontal, zoom, forSelection };
    await circle.click();
  }
  const viewport = await area.boundingBox(),
    before = await stage.boundingBox();
  const from = detailProof
      ? { x: detailProof.forSelection.anchor.x - 40, y: detailProof.forSelection.anchor.y - 20 }
      : { x: Math.max(viewport.x, before.x) + 45, y: viewport.y + viewport.height - 120 },
    to = { x: from.x + 65, y: from.y + 40 };
  if (width === 390) await touchDrag(page, from, to);
  else {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y);
    await page.mouse.up();
    await painted(page);
  }
  await numbered.first().waitFor();
  const attachment = await page.evaluate((threadId) => {
    const entries = JSON.parse(sessionStorage.getItem('cat-cafe:thread-context-attachment-drafts') ?? '[]');
    return entries
      .find(([thread]) => thread === threadId)?.[1]
      ?.find((item) => item.kind === 'media' && item.selections.length);
  }, owner.thread.id);
  assert.ok(attachment);
  assert.equal(attachment.gallery.index, 1);
  const naturalWidth = await dialog
    .locator('img[data-testid="workspace-content-review-media"]')
    .evaluate((image) => image.naturalWidth);
  const selection = attachment.selections.at(-1),
    region = selection.selection,
    scale = before.width / naturalWidth;
  assert.equal(region.kind, 'image-region');
  for (const [key, expected] of Object.entries({
    x: (from.x - before.x) / scale,
    y: (from.y - before.y) / scale,
    width: 65 / scale,
    height: 40 / scale,
  }))
    assert.ok(Math.abs(region[key] - expected) <= 2, JSON.stringify({ key, expected, region }));
  if (detailProof) {
    const badge = await dialog.locator(`[data-selection-id="${selection.id}"] circle`).boundingBox();
    assert.ok(
      badge && badge.width <= maxBadgeDiameter && badge.height <= maxBadgeDiameter,
      `the image's UI number must not cover a paragraph at 100%: ${JSON.stringify(badge)}`,
    );
    await page.screenshot({ path: path.join(out, 'detail-100-circle.png') });
    await writeFile(path.join(out, 'detail.json'), JSON.stringify({ ...detailProof, region }, null, 2));
  }
  await dialog.getByTestId('artwork-gallery-thumbnails').locator('button').first().click();
  await page.waitForFunction(
    (src) =>
      document
        .querySelector('[role="dialog"] img[data-testid="workspace-content-review-media"]')
        ?.getAttribute('src') &&
      document
        .querySelector('[role="dialog"] img[data-testid="workspace-content-review-media"]')
        .getAttribute('src') !== src,
    secondSrc,
  );
  await dialog.getByTestId('artwork-chat-preview').waitFor({ state: 'hidden' });
  await painted(page);
  assert.equal(
    await dialog.getByRole('button', { name: '全图', exact: true }).getAttribute('aria-pressed'),
    'true',
    'a newly selected picture recomputes its own default whole-image view',
  );
  const firstPicture = await stage.boundingBox(),
    firstViewport = await area.boundingBox();
  assert.ok(
    firstPicture.x >= firstViewport.x &&
      firstPicture.y >= firstViewport.y &&
      firstPicture.x + firstPicture.width <= firstViewport.x + firstViewport.width + 1 &&
      firstPicture.y + firstPicture.height <= firstViewport.y + firstViewport.height - 40,
    JSON.stringify({ firstPicture, firstViewport }),
  );
  await page.screenshot({ path: path.join(out, 'first-picture-default.png') });
  await page.getByRole('button', { name: `打开图 2 · 第 ${selection.id} 处`, exact: true }).click();
  await page.waitForFunction(
    (src) =>
      document
        .querySelector('[role="dialog"] img[data-testid="workspace-content-review-media"]')
        ?.getAttribute('src') === src,
    secondSrc,
  );
  await dialog.getByTestId('artwork-chat-preview').waitFor({ state: 'hidden' });
  await painted(page);
  assert.equal(
    await dialog.getByRole('group', { name: '图片查看' }).count(),
    1,
    'only the presented owner exposes viewing controls after the original source is ready',
  );
  const mark = dialog.locator(`[data-selection-id="${selection.id}"][data-active="true"]`);
  await mark.waitFor();
  const waitForPresentedPlace = () =>
    page.waitForFunction(
      ({ id, src }) => {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog || dialog.querySelector('[data-testid="artwork-chat-preview"]')) return false;
        const image = dialog.querySelector('img[data-testid="workspace-content-review-media"]');
        if (image?.getAttribute('src') !== src) return false;
        const box = dialog
          .querySelector(`[data-selection-id="${id}"][data-active="true"] rect`)
          ?.getBoundingClientRect();
        const canvas = dialog.querySelector('section[data-image-viewport]')?.getBoundingClientRect();
        const controls = dialog.querySelector('fieldset[aria-label="图片查看"]')?.getBoundingClientRect();
        return (
          box &&
          canvas &&
          controls &&
          box.left >= canvas.left &&
          box.top >= canvas.top &&
          box.right <= canvas.right &&
          box.bottom <= controls.top
        );
      },
      { id: selection.id, src: secondSrc },
      { timeout: 5000 },
    );
  await writeFile(
    path.join(out, 'place-before-return-check.json'),
    JSON.stringify(
      {
        region,
        image: await stage.boundingBox(),
        viewport: await area.boundingBox(),
        rect: await mark.locator('rect').boundingBox(),
      },
      null,
      2,
    ),
  );
  await waitForPresentedPlace();
  const rect = await mark.locator('rect').boundingBox(),
    canvas = await area.boundingBox();
  assert.ok(
    rect &&
      rect.x >= canvas.x &&
      rect.y >= canvas.y &&
      rect.x + rect.width <= canvas.x + canvas.width &&
      rect.y + rect.height <= canvas.y + canvas.height - 44,
    JSON.stringify({ rect, canvas }),
  );
  await page.screenshot({ path: path.join(out, 'numbered-place-return.png') });
  const circle = dialog.getByRole('button', { name: '圈选', exact: true });
  if ((await circle.getAttribute('aria-pressed')) === 'true') await circle.click();
  await scrollToFirstLine(page, area, stage, width === 390);
  const zoomBefore = await stage.boundingBox();
  if (width === 390) await pinch(page, area, stage);
  else {
    await page.mouse.move(canvas.x + 100, canvas.y + 100);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await painted(page);
  }
  const zoomAfter = await stage.boundingBox();
  if (width !== 390)
    assert.ok(
      Math.abs(
        (canvas.y + 100 - zoomAfter.y) / zoomAfter.height - (canvas.y + 100 - zoomBefore.y) / zoomBefore.height,
      ) < 0.002,
      'an active old bottom number must not pull pointer-anchored zoom back down',
    );
  await page.getByRole('button', { name: `打开图 2 · 第 ${selection.id} 处`, exact: true }).click();
  await waitForPresentedPlace();
  await painted(page);
  const relocated = await dialog
    .locator(`[data-selection-id="${selection.id}"][data-active="true"] rect`)
    .boundingBox();
  assert.ok(
    relocated && relocated.y >= canvas.y && relocated.y + relocated.height <= canvas.y + canvas.height - 44,
    JSON.stringify({ relocated, canvas }),
  );
  const zoomedBadge = await dialog.locator(`[data-selection-id="${selection.id}"] circle`).boundingBox();
  await page.screenshot({ path: path.join(out, 'same-number-repeated.png') });
  assert.ok(
    zoomedBadge && zoomedBadge.width <= maxBadgeDiameter && zoomedBadge.height <= maxBadgeDiameter,
    `the same number stays compact after anchored zoom: ${JSON.stringify(zoomedBadge)}`,
  );
  return {
    attachment,
    region,
    rect,
    canvas,
    secondSrc,
    zoomBefore,
    zoomAfter,
    relocated,
    zoomedBadge,
    detail: detailProof,
  };
}
