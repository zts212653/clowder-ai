import assert from 'node:assert/strict';
import { test } from 'node:test';

const { collectRecentGlobalWorkCandidates } = await import(
  '../../../../../../dist/domains/cats/services/agents/routing/recent-global-work-reader.js'
);

function fileMessage(id, timestamp, fileName) {
  return {
    id,
    userId: 'owner',
    threadId: 'thread-early-stop',
    catId: 'codex-sol',
    content: fileName,
    mentions: [],
    timestamp,
    extra: {
      rich: {
        v: 1,
        blocks: [{ kind: 'file', v: 1, id: fileName, url: `/uploads/${fileName}`, fileName }],
      },
    },
  };
}

test('a bounded window stops scanning once the newest complete group satisfies the artifact budget', async () => {
  const time = Date.now();
  const page = {
    messages: [
      fileMessage('m1', time, 'a.md'),
      fileMessage('m2', time - 1, 'b.md'),
      fileMessage('m3', time - 2, 'c.md'),
      fileMessage('m4', time - 3, 'd.md'),
    ],
    scannedCount: 4,
    exhausted: false,
    oldestTimelineGroupComplete: true,
    nextCursor: { timestamp: time - 4, id: 'cursor-1' },
  };
  let calls = 0;

  const result = await collectRecentGlobalWorkCandidates({
    store: {
      getOwnerBeforeBounded: async () => {
        calls += 1;
        return page;
      },
    },
    userId: 'owner',
    threadTitles: new Map([['thread-early-stop', 'Early stop']]),
    pageSize: 4,
    limit: 3,
    artifactLimit: 4,
  });

  assert.equal(calls, 1, 'the scan must not read the full message budget when the window is already full');
  assert.equal(result.scannedMessages, 4);
  assert.ok(result.artifacts.length >= 3);
  assert.equal(result.complete, false, 'an early-stopped scan still reports that older history exists');
});

test('the scan keeps reading while the boundary group is incomplete', async () => {
  const time = Date.now();
  let calls = 0;
  const pages = [
    {
      messages: [fileMessage('m1', time, 'a.md'), fileMessage('m2', time - 1, 'b.md')],
      scannedCount: 2,
      exhausted: false,
      oldestTimelineGroupComplete: false,
      nextCursor: { timestamp: time - 2, id: 'cursor-1' },
    },
    {
      messages: [fileMessage('m3', time - 3, 'c.md'), fileMessage('m4', time - 4, 'd.md')],
      scannedCount: 2,
      exhausted: false,
      oldestTimelineGroupComplete: true,
      nextCursor: { timestamp: time - 5, id: 'cursor-2' },
    },
  ];

  const result = await collectRecentGlobalWorkCandidates({
    store: {
      getOwnerBeforeBounded: async () => {
        const page = pages[Math.min(calls, pages.length - 1)];
        calls += 1;
        return page;
      },
    },
    userId: 'owner',
    threadTitles: new Map([['thread-early-stop', 'Early stop']]),
    pageSize: 2,
    limit: 3,
    artifactLimit: 2,
  });

  assert.equal(calls, 2, 'an incomplete timeline boundary must not cut the scan early');
  assert.ok(result.artifacts.length >= 2);
});
