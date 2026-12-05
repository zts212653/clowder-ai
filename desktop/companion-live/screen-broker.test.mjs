import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { createScreenBroker, readSharedScreen } from './screen-broker.mjs';

test('only the active native turn can retrieve a currently granted frame; revocation is immediate', async () => {
  let frame = { frameId: 'synthetic', image: 'data:image/jpeg;base64,/9j/AA==' };
  const grant = { threadId: 'native', turnId: 'active', token: 'synthetic-call' };
  const broker = await createScreenBroker(
    () => frame,
    (meta) => meta.threadId === grant.threadId && meta.turnId === grant.turnId && meta.token === grant.token,
  );
  try {
    if (process.platform === 'win32') assert.ok(broker.path.startsWith('\\\\.\\pipe\\clowder-live-screen-'));
    else assert.equal((await stat(broker.path)).mode & 0o777, 0o600);
    assert.deepEqual(await readSharedScreen(broker.path, grant), { frame });
    assert.ok((await readSharedScreen(broker.path, { ...grant, turnId: 'old' })).error);
    assert.ok((await readSharedScreen(broker.path, { ...grant, token: undefined })).error);
    frame = undefined;
    assert.ok((await readSharedScreen(broker.path, grant)).error);
  } finally {
    await broker.close();
  }
  await assert.rejects(readSharedScreen(broker.path, grant));
});
