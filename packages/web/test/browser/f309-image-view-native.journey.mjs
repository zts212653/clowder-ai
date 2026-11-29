import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { painted, pinch, scrollToLastLine } from './f309-image-view-gestures.mjs';
import { checkImageOpening } from './f309-image-view-opening.mjs';
import { checkBottomPlace } from './f309-image-view-places.mjs';
import { startRealDocumentOwner } from './f309-ordinary-document-owner.mjs';
import { openDocumentSession } from './f309-ordinary-document-session.mjs';
import {
  startF309OrdinaryWorkspaceJourney,
  stopF309OrdinaryWorkspaceJourney,
} from './f309-ordinary-workspace-journey-runtime.mjs';

const evidence = process.env.F309_IMAGE_VIEW_EVIDENCE ?? path.join(tmpdir(), 'f309-image-view-native');
// Private Human samples are supplied explicitly; this journey never searches a user's workspace or calls runtime.
const samples = process.env.F309_IMAGE_VIEW_SAMPLES;
const fixture = (relative) => new URL(`../../../../docs/evidence/${relative}`, import.meta.url);
const ordinaryPictures = [
  '2026-09-29-f309-studio-northstar/shots/picture-1-in-chat-1440.png',
  '2026-10-12-f309-studio297-image/fixtures/original035-long.png',
  '2026-09-29-f309-studio-northstar/shots/picture-2-open-1440.png',
  '2026-09-29-f309-studio-northstar/shots/picture-10-phone-390.png',
].map((relative, index) => ({
  path: fixture(relative),
  alt: `Original picture ${index + 1}`,
  caption: `Picture ${index + 1}`,
}));
export function registerImageViewJourneys(sharedSuite) {
  for (const width of [1440, 390])
    test(`image viewer: four original gallery items ${width}`, { timeout: 180000 }, async () => {
      const out = path.join(evidence, String(width));
      await mkdir(out, { recursive: true });
      const data = path.join(out, 'data');
      await mkdir(data, { recursive: true });
      const inputs = samples ? JSON.parse(await readFile(samples, 'utf8')) : ordinaryPictures;
      assert.equal(inputs.length, 4);
      const hashes = [],
        items = [];
      let expectedSize;
      for (const [i, input] of inputs.entries()) {
        const bytes = await readFile(input.path);
        hashes.push(createHash('sha256').update(bytes).digest('hex'));
        if (i === 1) expectedSize = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
        await writeFile(path.join(data, `native-original-${i + 1}.png`), bytes);
        items.push({ url: `/uploads/native-original-${i + 1}.png`, alt: input.alt, caption: input.caption });
      }
      assert.equal(new Set(hashes).size, 4, 'four distinct original pictures, not four copies of one');
      if (inputs[1].detail?.sha256) assert.equal(inputs[1].detail.sha256, hashes[1]);
      console.log(`[image-view-native] ${width}: four original files ready`);
      const owner = await startRealDocumentOwner(data, { media: true, executionSource: 'original-human' });
      console.log(`[image-view-native] ${width}: private production owner ready`);
      const publication = owner.messages.append({
        userId: 'operator',
        threadId: owner.thread.id,
        from: { kind: 'agent', catId: owner.catId },
        mentions: [],
        timestamp: Date.now(),
        content: '四张原图，保留这份草稿。',
        extra: {
          rich: {
            v: 1,
            blocks: [{ id: 'f117-realpage-boards-20261122-0632', kind: 'media_gallery', v: 1, title: '原四图', items }],
          },
        },
      });
      let suite, session;
      const result = { width, hashes, publication: publication.id, steps: [] };
      try {
        suite = sharedSuite ? sharedSuite() : await startF309OrdinaryWorkspaceJourney({ apiUrl: owner.api });
        session = await openDocumentSession(() => suite, owner, {
          width,
          height: width === 390 ? 844 : 900,
          touch: width === 390,
          shell: 'v2',
        });
        const { page } = session;
        console.log(`[image-view-native] ${width}: original Chat session ready`);
        const composer = page.getByLabel('消息输入框', { exact: true });
        await composer.fill('原四图草稿，编号不能丢。');
        const originalComposer = await composer.elementHandle();
        const openSecond = () =>
          page
            .locator(`[data-message-id="${publication.id}"]`)
            .getByRole('button', { name: `打开作品 ${items[1].alt}`, exact: true })
            .click();
        await openSecond();
        const dialog = page.getByRole('dialog');
        const image = dialog.locator('img[data-testid="workspace-content-review-media"]');
        await image.waitFor();
        await image.evaluate((i) => i.decode());
        await dialog.getByTestId('artwork-chat-preview').waitFor({ state: 'hidden' });
        assert.deepEqual(await image.evaluate((i) => [i.naturalWidth, i.naturalHeight]), expectedSize);
        const stage = dialog.getByTestId('review-media-stage');
        const margin = await dialog.getByRole('region', { name: '作品画面', exact: true }).evaluate((node) => {
          const style = getComputedStyle(node);
          return [style.marginTop, style.marginRight, style.marginBottom, style.marginLeft];
        });
        result.margin = margin;
        await page.screenshot({ path: path.join(out, 'fit-original-second.png') });
        result.steps.push({
          name: 'fit',
          rect: await stage.boundingBox(),
          text: (await dialog.innerText()).slice(0, 1400),
        });
        await writeFile(path.join(out, 'observations.json'), JSON.stringify(result, null, 2));
        assert.deepEqual(
          margin,
          ['8px', '8px', '8px', '8px'],
          'floating owner margins must win over the old 44/72px reservation regardless of CSS loading order',
        );
        assert.equal(
          await dialog.getByRole('button', { name: '按宽', exact: true }).count(),
          1,
          'the actual owner must visibly offer width reading',
        );
        await dialog.getByRole('button', { name: '按宽', exact: true }).click();
        await painted(page);
        await page.screenshot({ path: path.join(out, 'width-first.png') });
        const area = dialog.getByRole('region', { name: '作品画面', exact: true });
        const widthFirst = await stage.boundingBox();
        const ratioBefore = widthFirst.width / expectedSize[0];
        await scrollToLastLine(page, area, stage, width === 390);
        const widthLast = await stage.boundingBox();
        const ratioAfter = widthLast.width / expectedSize[0];
        const widthArea = await area.boundingBox();
        const widthControls = await dialog.getByRole('group', { name: '图片查看' }).boundingBox();
        assert.ok(
          Math.abs(widthFirst.width - widthLast.width) < 0.1,
          'reading by width does not change the chosen scale',
        );
        assert.ok(
          widthLast.y + widthLast.height > widthArea.y && widthLast.y + widthLast.height <= widthControls.y,
          JSON.stringify({ widthFirst, widthLast, widthArea, widthControls }),
        );
        await page.screenshot({ path: path.join(out, 'width-last.png') });
        result.steps.push({
          name: 'width',
          first: widthFirst,
          last: widthLast,
          ratioBefore,
          ratioAfter,
          displayedRatio: await dialog.getByRole('group', { name: '图片查看' }).innerText(),
          viewport: widthArea,
          controls: widthControls,
          scaleUnchanged: true,
        });
        await writeFile(path.join(out, 'observations.json'), JSON.stringify(result, null, 2));
        result.opening = await checkImageOpening({
          page,
          context: session.context,
          openSecond,
          expectedSize,
          touch: width === 390,
          out,
          detail: inputs[1].detail,
          api: owner.api,
          originalDigest: hashes[1],
        });
        await writeFile(path.join(out, 'observations.json'), JSON.stringify(result, null, 2));
        await dialog.getByRole('button', { name: '100%', exact: true }).click();
        result.steps.push({ name: 'actual', rect: await stage.boundingBox() });
        if (width === 390) {
          result.pinch = await pinch(page, area, stage);
          await dialog.getByRole('button', { name: '100%', exact: true }).click();
        }
        await scrollToLastLine(page, area, stage, width === 390);
        await page.screenshot({ path: path.join(out, 'actual-last.png') });
        const end = await stage.boundingBox(),
          controls = await dialog.getByRole('group', { name: '图片查看' }).boundingBox();
        assert.ok(end && controls && end.y + end.height <= controls.y, JSON.stringify({ end, controls }));
        assert.equal(await composer.inputValue(), '原四图草稿，编号不能丢。');
        assert.equal(await composer.evaluate((node, original) => node === original, originalComposer), true);
        assert.deepEqual(session.errors, []);
        result.steps.push({ name: 'last', end, controls });
        result.place = await checkBottomPlace({
          page,
          dialog,
          stage,
          area,
          width,
          owner,
          out,
          detail: inputs[1].detail,
        });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        assert.equal(await composer.evaluate((node, original) => node === original, originalComposer), true);
        assert.equal(await composer.inputValue(), '原四图草稿，编号不能丢。');
        assert.equal(
          owner.messages.getByThread(owner.thread.id, 200).length,
          1,
          'preview and local places do not send a message',
        );
        assert.ok(
          result.opening.handoff.viewPreserved && result.opening.handoff.positionPreserved,
          `preview→owner must preserve the person's chosen view: ${JSON.stringify(result.opening.handoff)}`,
        );
        result.passed = true;
      } catch (error) {
        result.error = error.stack;
        await session?.page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
        throw error;
      } finally {
        result.calls = session?.calls.map(({ method, path, status, upstream }) => ({ method, path, status, upstream }));
        result.pageErrors = session?.errors;
        await writeFile(path.join(out, 'observations.json'), JSON.stringify(result, null, 2));
        await session?.context.close();
        if (!sharedSuite) await stopF309OrdinaryWorkspaceJourney(suite);
        await owner.close();
      }
    });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let suite;
  before(async () => {
    suite = await startF309OrdinaryWorkspaceJourney({ diagnostics: path.join(evidence, 'startup') });
  });
  after(async () => {
    if (suite) await stopF309OrdinaryWorkspaceJourney(suite);
  });
  registerImageViewJourneys(() => suite);
}
