import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sameResourceUrl } from './resource-click.mjs';

test('a UI response must match the original workspace identity and path across the local proxy', () => {
  const original = '/api/workspace/file/raw?worktreeId=old-authorized-root&path=original.png';
  assert.ok(sameResourceUrl('http://localhost:3003/api/workspace/file/raw?path=original.png&worktreeId=old-authorized-root', original));
  for (const actual of [
    'http://localhost:3004/api/workspace/file/raw?worktreeId=other-account&path=original.png',
    'http://localhost:3004/api/workspace/file/raw?worktreeId=old-authorized-root&path=different.png',
    'http://localhost:3004/api/workspace/file/raw?worktreeId=old-authorized-root&worktreeId=other&path=original.png',
    'http://example.com:3004/api/workspace/file/raw?worktreeId=old-authorized-root&path=original.png',
  ]) assert.equal(sameResourceUrl(actual, original), false);
});
test('an upload response keeps the original file identity and loopback origin', () => {
  assert.ok(sameResourceUrl('http://127.0.0.1:3004/api/uploads/original.txt', '/uploads/original.txt'));
  assert.equal(sameResourceUrl('http://localhost:3004/uploads/other.txt', '/uploads/original.txt'), false);
  assert.equal(sameResourceUrl('https://example.com:3004/uploads/original.txt', '/uploads/original.txt'), false);
});

test('a click observes its completed GET instead of the same URL CORS preflight', async () => {
  const { completedResourceResponse } = await import('./resource-click.mjs');
  const url = '/uploads/original.txt';
  const responses = [
    { requestId: 'preflight', method: 'OPTIONS', complete: true, status: 204, url: 'http://localhost:3004' + url },
    { requestId: 'fetch', method: 'GET', complete: true, status: 200, url: 'http://localhost:3004' + url },
  ];
  assert.equal(completedResourceResponse(responses, url)?.requestId, 'fetch');
});
