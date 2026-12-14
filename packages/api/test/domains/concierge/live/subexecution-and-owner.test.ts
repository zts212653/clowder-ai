import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import sharp from 'sharp';
import { MessageStore } from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { LiveCompanionCall } from '../../../../src/domains/concierge/live/LiveCompanionCall.js';
import {
  readLiveCompanionWorkCandidates as read,
  resolveLiveCompanionWorkPublication as resolve_2,
} from '../../../../src/domains/concierge/live/work/live-companion-work.js';
import { createLiveReviewFixture } from '../../../helpers/artifact-review-live-fixture.js';
import { voiceEnvelope } from '../../../helpers/f317-ns-reg-live.js';

describe('companion-work-owner', () => {
  test('normal Live source keeps two actual F309 byte versions on their original Task across a fresh reader', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'f317-live-work-owner-'));
    const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#f5b942' } })
      .png()
      .toBuffer();
    await writeFile(join(root, 'review-input.png'), png);
    const f = await createLiveReviewFixture(root);
    t.after(async () => {
      await f.dispatch.close();
      f.store.close();
      await rm(root, { recursive: true, force: true });
    });
    const first = await f.media.prepare({ ...f.prepare, principal: f.human });
    const options = {
      ownerUserId: 'operator',
      projectPath: root,
      tasks: f.tasks,
      messages: f.messages,
      threads: f.threads,
      artifactLineage: f.globalArtifactWorkLineage,
      assertCurrent: async () => {},
    };
    const scope = { userId: 'operator', catId: createCatId(f.cat.actor.actorId), threadId: f.thread.id };
    const [v1] = await read(options, scope);
    assert.ok(v1);
    assert.equal(v1.destination.artifact?.contentRef, first.contentRef);
    const secondBytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#2180d4' } })
      .png()
      .toBuffer();
    await writeFile(join(root, 'second.png'), secondBytes);
    const second = f.publish('second.png');
    await f.owner.settle({
      contentRef: first.contentRef,
      expectedOwnerRevision: 1,
      bytes: secondBytes,
      operationId: 'second-version',
      actor: f.cat.actor,
      sourcePublication: {
        artifactRef: '/uploads/second.png',
        sourceRef: `message:${f.thread.id}:${second.id}`,
        revision: String(second.timestamp),
      },
    });
    const count = (await f.messages.getByThread(f.thread.id)).length;
    const fresh = await read({ ...options }, { ...scope });
    const v2 = fresh.find((row) => row.destination.artifact?.ownerRevision === 2);
    assert.ok(v2);
    assert.equal(v1.revision, fresh.find((row) => row.id === v1.id)?.revision);
    for (const [version, candidate] of [
      [1, v1],
      [2, v2],
    ] as const) {
      const publication = await resolve_2(options, scope, candidate);
      assert.equal(publication?.artifact?.contentRef, first.contentRef);
      assert.equal(publication?.artifact?.ownerRevision, version);
    }
    const firstBytes = await f.media.read(first.contentRef, 1, f.human);
    const nextBytes = await f.media.read(first.contentRef, 2, f.human);
    assert.notEqual(firstBytes.blobDigest, nextBytes.blobDigest);
    assert.equal(f.tasks.listByThread(f.thread.id).length, 1);
    assert.equal((await f.messages.getByThread(f.thread.id)).length, count);
  });
});

describe('owner-voice-context', () => {
  test('a persisted owner correction reaches the active native context even without a realtime handoff', async () => {
    const store = new MessageStore();
    const writes: Array<{ text: string; refs: readonly string[]; kind: string }> = [];
    let wakes = 0;
    const catId = createCatId('codex61-sol');
    const call = await LiveCompanionCall.create({
      binding: { userId: 'owner', threadId: 'home', catId, callId: 'revision-call' },
      householdToolsEnabled: false,
      messageStore: store,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      verifyNativeBinding: async () => true,
      publish() {},
    });
    await call.configure({
      CAT_CAFE_API_URL: 'http://localhost:3012',
      CAT_CAFE_USER_ID: 'owner',
      CAT_CAFE_THREAD_ID: 'home',
      CAT_CAFE_CAT_ID: catId,
      CAT_CAFE_INVOCATION_ID: 'original',
      CAT_CAFE_CALLBACK_TOKEN: 'test-token',
    });
    await call.ready('native', {
      submitText: async () => 'unused',
      wakeBoundary: () => wakes++,
      submitContextAtBoundary: async (text, refs, kind, signal, authorize) => {
        assert.equal(signal.aborted, false);
        assert.equal(await authorize(), true);
        writes.push({ text, refs, kind });
        return 'active';
      },
      request: async (method) => {
        if (method === 'thread/realtime/start') {
          await call.observe({
            method: 'thread/realtime/started',
            params: { threadId: 'native', realtimeSessionId: 'rtc' },
          });
          await call.observe({ method: 'thread/realtime/sdp', params: { threadId: 'native', sdp: 'answer' } });
        }
        if (method === 'turn/interrupt')
          await call.observe({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'active' } } });
        return {};
      },
    });
    try {
      await call.start('offer');
      await call.observe({ method: 'turn/started', params: { threadId: 'native', turn: { id: 'active' } } });
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.observe(voiceEnvelope('foreign-rtc', 'user', 'foreign-revision', '改回Chrome。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(
        writes.length,
        1,
        'the native backend must receive the owner correction, not wait for another handoff',
      );
      assert.equal(writes[0].kind, 'owner_voice_context');
      assert.match(writes[0].text, /不用Chrome了，改用iPad外放/);
      const row = store.getByThread('home', 100, 'owner')[0];
      assert.deepEqual(writes[0].refs, [`home#${row.id}`]);
      assert.ok(wakes > 0);
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(writes.length, 1, 'native replay does not repeat the update');
      await call.observe(voiceEnvelope('foreign-rtc', 'user', 'foreign-revision', '改回Chrome。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(writes.length, 1, 'foreign sessions cannot update the current choice');
    } finally {
      await call.stop();
    }
  });
});
