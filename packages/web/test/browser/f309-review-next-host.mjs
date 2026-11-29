import assert from 'node:assert/strict';
import { WorkspaceContentSourceService } from '../../../api/src/domains/workspace/workspace-content-source.ts';
import { openWorkspaceTools } from './f307-workspace-open.mjs';
import {
  startF309OrdinaryWorkspaceJourney,
  stopF309OrdinaryWorkspaceJourney,
} from './f309-ordinary-workspace-journey-runtime.mjs';
import { createNextReviewFixture } from './f322-inbox-review-next.fixture.mjs';
import { disabledWatcherRead } from './fixtures/f322-watcher-read.mjs';

/** Existing F322 Next host and original F309 owner. Only the browser consumer changes entry. */
export async function startReviewNextHost(root, mediaType, evidence) {
  // Compose the same original publication ledger as the existing F309 review host. The current
  // generic Works opening resolves its Task contexts through this shipped read service.
  const workspace = new WorkspaceContentSourceService({
    ownerUserId: 'operator',
    resolveWorktreeRoot: async () => ({ root, canonicalWorktreeId: 'work' }),
  });
  const fixture = await createNextReviewFixture(root, { mediaType, workspace });
  let runtime;
  try {
    runtime = await startF309OrdinaryWorkspaceJourney({
      apiUrl: `http://127.0.0.1:${fixture.apiPort}`,
      diagnostics: evidence,
    });
    const origin = new URL(`/thread/${fixture.review.thread.id}?shell=v2`, runtime.baseUrl).href;
    return {
      ...fixture.review,
      browser: runtime.browser,
      origin,
      apiOrigin: `http://127.0.0.1:${fixture.apiPort}`,
      inboxReads: fixture.reads,
      mutations: fixture.mutations,
      catCallback: (operation, body) => fixture.callback(`artifact-review/${operation}`, body),
      taskCallback: fixture.callback,
      async open(page, mode) {
        // This F309 owner does not run a Watcher. Keep the same read-only header boundary as the
        // native artwork session, scoped to this real dynamic thread; all F309/Inbox HTTP remains live.
        await page.route('**/api/threads/*/watcher', (route) => {
          const request = route.request();
          const snapshot = disabledWatcherRead(request, new URL(request.url()), [fixture.review.thread.id]);
          return snapshot ? route.fulfill(snapshot) : route.fallback();
        });
        const connected = new Promise((resolve) => {
          page.on('websocket', (socket) => {
            if (!socket.url().includes('/socket.io/')) return;
            socket.on('framereceived', ({ payload }) => {
              if (String(payload).startsWith('40')) resolve();
            });
          });
        });
        await page.addInitScript(() => {
          localStorage.setItem('cat-cafe:shell-presentation', 'v2');
          localStorage.setItem('cat-cafe:shell-language', 'zh');
        });
        // Next's first thread navigation may still compile. Wait for its document, rather than
        // every unrelated page resource; retain each case's existing overall deadline.
        await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await connected;
        if (mode === 'needs-me') await openReviewInbox(page);
        else await openReviewSchedule(page);
      },
      async close() {
        try {
          await stopF309OrdinaryWorkspaceJourney(runtime);
        } finally {
          await fixture.close();
        }
      },
    };
  } catch (error) {
    await stopF309OrdinaryWorkspaceJourney(runtime);
    await fixture.close();
    throw error;
  }
}

export async function openReviewInbox(page) {
  const panel = page.getByTestId('mailbox-panel');
  if (!(await panel.isVisible())) await page.getByTestId('mailbox-button').click();
  await panel.waitFor();
}

export function reviewInboxRow(page) {
  return page.getByTestId('mailbox-item').filter({ has: page.getByTestId('mailbox-review-card') });
}

/** Assert the canonical owner/producer identity from the real whole-Inbox read, not a test DOM copy. */
export function reviewInboxIdentity(host, reviewId) {
  const read = host.inboxReads.at(-1);
  assert.equal(read.identity.ownerUserId, 'operator');
  assert.equal(read.consistency.state, 'verified');
  const item = read.items.find((value) => value.decisionRef === `f309.content_review:${reviewId}`);
  assert.ok(item);
  const source = item.linkedNeedsMe.find((value) => value.receipt.producer.producerId === 'f309.content_review');
  assert.ok(source);
  assert.equal(source.ownerRead.envelope.subjectRef, `task:work:${host.taskId}`);
  assert.equal(source.receipt.taskRef.subjectRef, source.ownerRead.envelope.subjectRef);
  assert.equal(source.receipt.taskRef.observedRevision, source.ownerRead.envelope.revision);
  assert.equal(source.receipt.producer.subjectRef, reviewId);
  return {
    decisionRef: item.decisionRef,
    taskRef: source.receipt.taskRef,
    producer: source.receipt.producer,
  };
}

export async function openReviewSchedule(page) {
  const inbox = page.getByTestId('mailbox-panel');
  if (await inbox.isVisible()) await page.getByTestId('mailbox-button').click();
  const tools = await openWorkspaceTools(page);
  await tools.getByRole('button', { name: '打开日程', exact: true }).click();
  await page.getByTestId('product-schedule-panel').waitFor();
}
