const labels = { markup: '标注', comment: '评论' };

/** Drive the existing owner notification, including v2 headers without a persistent refresh button. */
export async function notifyReviewChanged(page, host, reviewId) {
  await page.waitForFunction(
    () => document.querySelector('[data-testid="review-host-socket"]')?.getAttribute('data-connected') === 'true',
  );
  const refreshed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/artifact-reviews/${reviewId}` && response.request().method() === 'GET',
  );
  host.emitToUser('operator', 'artifact_review_changed', { reviewId });
  await refreshed;
}

async function reviewVersionControl(page) {
  const v2 = await page.evaluate(() => document.documentElement.dataset.shell === 'v2');
  await page.getByTestId('artifact-review-surface').waitFor();
  // ContentLandingHeader portals the live version control into the floating header,
  // outside the review body. Keep its exact accessible identity and strict uniqueness.
  return page.getByRole('combobox', { name: v2 ? '作品版本' : '审阅版本', exact: true });
}

export async function selectReviewVersion(page, version) {
  await (await reviewVersionControl(page)).selectOption(String(version));
}

export async function openVersionComparison(page) {
  const v2 = await page.evaluate(() => document.documentElement.dataset.shell === 'v2');
  if (v2) await (await reviewVersionControl(page)).selectOption('compare');
  else await page.getByRole('button', { name: '对比版本', exact: true }).click();
}

async function isImageReview(page) {
  const media = page.getByTestId('review-media-stage').locator('img, video');
  await media.waitFor();
  return media.evaluate((element) => element.tagName === 'IMG');
}

/** PNG saves live in the editing menu; the original video save remains directly reachable. */
export async function openAnnotationSave(page) {
  const save = page.getByRole('button', { name: '保存批注', exact: true });
  const actions = page.getByLabel('批注操作', { exact: true });
  if ((await actions.count()) > 0 && !(await save.isVisible())) await actions.click();
  await save.waitFor();
  return save;
}

async function selectVideoReviewMode(page, tools, mode) {
  const frame = tools.getByRole('button', { name: '圈这一帧', exact: true });
  const editing = page.getByRole('region', { name: '作品画布工具', exact: true });
  const current = (await editing.isVisible())
    ? 'markup'
    : (await frame.getAttribute('aria-pressed')) === 'true'
      ? 'comment'
      : 'view';
  if (current === mode) return;
  if (current === 'markup') await editing.getByRole('button', { name: '退出标注', exact: true }).click();
  if (mode === 'markup') {
    await tools.getByLabel('更多视频工具', { exact: true }).click();
    await tools.getByRole('button', { name: '画笔', exact: true }).click();
    await editing.waitFor();
    return;
  }
  if (mode === 'comment') await frame.click();
  else {
    // The range toggle returns the actual video controls to view without submitting a range.
    const range = tools.getByRole('button', { name: '选时间段', exact: true });
    await range.click();
    await range.click();
  }
  await page.waitForFunction(
    ([node, active]) => node.getAttribute('aria-pressed') === String(active),
    [await frame.elementHandle(), mode === 'comment'],
  );
}

export async function selectReviewMode(page, mode) {
  const videoTools = page.getByRole('toolbar', { name: '视频批注工具', exact: true });
  if (await videoTools.count()) return selectVideoReviewMode(page, videoTools, mode);
  const toolbar = page.getByRole('region', { name: '作品画布工具' });
  const image = await isImageReview(page);
  const current = await toolbar.getAttribute('data-review-mode');
  if (current === mode) return;
  if (current !== 'view')
    await toolbar
      .getByRole('button', { name: image && current === 'comment' ? '圈选' : `退出${labels[current]}`, exact: true })
      .click();
  if (mode !== 'view')
    await toolbar
      .getByRole('button', { name: image ? { markup: '画笔', comment: '圈选' }[mode] : labels[mode], exact: true })
      .click();
  await page.waitForFunction(
    (expected) => document.querySelector('[data-review-mode]')?.getAttribute('data-review-mode') === expected,
    mode,
  );
}

export async function selectMarkupTool(page, tool) {
  if (['矩形', '椭圆', '箭头'].includes(tool)) await page.getByLabel('形状', { exact: true }).click();
  await page.getByRole('button', { name: tool, exact: true }).click();
}

export async function selectMarkupColor(page, color) {
  await page.getByLabel('颜色与线条', { exact: true }).click();
  await page.getByRole('button', { name: `选择颜色 ${color}`, exact: true }).click();
}

export async function openReviewPanel(page, panel) {
  const targets = {
    comments: { landmark: '作品讨论', button: '打开作品讨论' },
    decision: { landmark: '审阅结论', button: '完成审阅' },
    details: { landmark: '版本与历史', button: '审阅详情' },
  };
  const target = targets[panel];
  const drawer = page.getByRole('complementary', { name: target.landmark, exact: true });
  if (await drawer.isVisible()) return;
  if (panel === 'comments') {
    // Chat and Works cards expose the same menu. Use this review's live chrome:
    // floating actions are portaled into its header, other presentations keep them in the body.
    const controls = (await page.getByTestId('artwork-lightbox-owner').isVisible())
      ? page.getByTestId('artwork-header')
      : page.getByTestId('artifact-review-surface');
    await controls.getByRole('button', { name: '作品更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: target.button, exact: true }).click();
  } else if (panel === 'details' && (await page.evaluate(() => document.documentElement.dataset.shell === 'v2'))) {
    await (await reviewVersionControl(page)).selectOption('details');
  } else {
    await page.getByRole('button', { name: target.button, exact: typeof target.button === 'string' }).click();
  }
  await drawer.waitFor();
}

/** Read the real composer's persisted attachment; no test-side source/coordinate reconstruction. */
export async function imageChatAttachment(page) {
  return page.evaluate(() => {
    const entries = JSON.parse(localStorage.getItem('cat-cafe:thread-context-attachment-drafts') || '[]');
    return entries.flatMap(([, attachments]) => attachments).find((item) => item.kind === 'media') ?? null;
  });
}

/** Retained discussion is fixture history; the anchor comes from the actual media-to-Chat action.
 * The existing image helper also accepts V2 video frame selections, using the same persisted draft. */
export async function seedRetainedImageAnnotation(page, host, reviewId, body, annotationId = 'retained-image-comment') {
  await page.waitForFunction(() => {
    const entries = JSON.parse(localStorage.getItem('cat-cafe:thread-context-attachment-drafts') || '[]');
    return entries
      .flatMap(([, attachments]) => attachments)
      .some((item) => item.kind === 'media' && item.selections.length > 0);
  });
  const attachment = await imageChatAttachment(page);
  const view = await host.reviews.read(reviewId, host.human);
  await host.reviews.act(
    {
      reviewId,
      expectedRevision: view.review.revision,
      expectedTaskRevision: view.authority.taskRevision,
      round: view.review.rounds.at(-1).number,
      operationId: annotationId,
      action: { kind: 'annotate', annotationId, anchor: attachment.selections.at(-1).selection, body },
    },
    host.human,
  );
  await notifyReviewChanged(page, host, reviewId);
}
