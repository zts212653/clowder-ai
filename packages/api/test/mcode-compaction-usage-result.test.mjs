import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcodeCompactionApiFixture } from './helpers/mcode-compaction-api-fixture.mjs';

test('native completed compact with unavailable usage returns success and journals the original record once', async (t) => {
  const f = await createMcodeCompactionApiFixture();
  t.after(() => f.app.close());
  const response = await f.app.inject({
    method: 'POST',
    url: `/api/threads/${f.threadId}/sessions/${f.catId}/compact-native`,
    headers: f.headers,
    payload: { sessionId: f.session.cliSessionId },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().outcome, 'observed');
  assert.equal(response.json().contextUsageStatus, 'unavailable');
  assert.equal(response.json().contextEpoch, 2);
  const record = f.store.get(f.session.id);
  assert.equal(record.compressionCount, 1, 'callback plus returned event are one native compaction');
  assert.equal(record.cliSessionId, f.session.cliSessionId);
  assert.equal(record.contextHealth, undefined, 'missing usage must not invent a token estimate');
  assert.deepEqual(f.calls, ['load', '/compact']);
});
