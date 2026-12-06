import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { StoredMessage } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../src/domains/plugin/carrier/plugin-owner-request-context.js';
import { createCollectiveArtifactOwnerProxy } from '../src/domains/plugin/host-surface/collective-artifact-owner.js';

const pluginId = 'official.collective-connector';
const contributionId = 'collective-v1-return-artifact';
const instanceId = 'collective-instance';
const path = 'v1/return-artifact';
const coordinates = { connectionId: 'con_aaaaaaaa', sessionId: 'ses_aaaaaaaa', threadId: 'thread-1' };
const html = '<h1>本地原型</h1>';
const message: StoredMessage = {
  id: 'message-1',
  threadId: 'thread-1',
  userId: 'owner',
  catId: null,
  content: 'private planning and logs',
  timestamp: 1,
  extra: { rich: { v: 1, blocks: [{ id: 'widget-1', kind: 'html_widget', v: 1, title: '原型', html }] } },
};
const proxy = createCollectiveArtifactOwnerProxy({
  owner: () => undefined,
  pluginInstanceId: instanceId,
  assertCurrent: async () => {},
  sessionReturn: {
    getThread: async () => ({ createdBy: 'owner' }),
    getMessage: async () => message,
  },
});

const prepareSessionReturn = proxy.prepareSessionReturn;
assert.ok(prepareSessionReturn);

function ownerCall(raw: string, run: () => Promise<unknown>, userId = 'owner') {
  return withPluginOwnerRequest(
    {
      pluginId,
      contributionId,
      userId,
      operation: 'write',
      signal: new AbortController().signal,
      requestIdentity: {
        requestId: 'owner-request',
        transportRequestId: 'test',
        method: 'POST',
        declaredPath: path,
        path,
        bodyDigest: createHash('sha256').update(raw).digest('hex'),
        queryDigest: createHash('sha256').update('').digest('hex'),
      },
    },
    () => withPluginOwnerWebhook(pluginId, contributionId, instanceId, false, () => {}, run),
  );
}

test('returns the exact selected widget without exposing the conversation or local source coordinates', async () => {
  const raw = JSON.stringify({ ...coordinates, messageId: message.id, blockId: 'widget-1' });
  assert.deepEqual(await ownerCall(raw, () => prepareSessionReturn(raw)), {
    connectionId: coordinates.connectionId,
    sessionId: coordinates.sessionId,
    artifact: { format: 'html', title: '原型', content: html, sourceThreadLabel: '我的 Café' },
  });
});

test('only the exact authenticated owner request may select a local work', async () => {
  const raw = JSON.stringify({ ...coordinates, messageId: message.id, blockId: 'widget-1' });
  const substituted = JSON.stringify({ ...coordinates, messageId: message.id, blockId: 'other-widget' });
  await assert.rejects(async () => prepareSessionReturn(raw), /access_denied/);
  await assert.rejects(
    ownerCall(raw, () => prepareSessionReturn(raw), 'other-owner'),
    /access_denied/,
  );
  await assert.rejects(
    ownerCall(raw, () => prepareSessionReturn(substituted)),
    /access_denied/,
  );
});

test('accepts a selected Markdown or PR Diff preview through the same owner request', async () => {
  const markdown = { format: 'markdown', title: '说明', content: '## 说明' };
  const diff = { format: 'pr_diff', title: '差异', content: '@@ -1 +1 @@\n-before\n+after' };
  await Promise.all(
    [markdown, diff].map(async (artifact) => {
      const raw = JSON.stringify({ ...coordinates, artifact });
      assert.deepEqual(await ownerCall(raw, () => prepareSessionReturn(raw)), {
        connectionId: coordinates.connectionId,
        sessionId: coordinates.sessionId,
        artifact: { ...artifact, sourceThreadLabel: '我的 Café' },
      });
    }),
  );
});
