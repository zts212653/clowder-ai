import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerCollaborativeContentRoutes } from '../../dist/routes/collaborative-content-routes.js';

test('reports a retryable file-in-use save error without exposing the local path', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerCollaborativeContentRoutes(app, {
    ownerUserId: 'operator',
    bridge: {
      load: async () => assert.fail('not reached'),
      settle: async () => {
        const lockedFile = process.env.CLOWDER_TEST_LOCKED_DOCX;
        if (lockedFile) {
          await writeFile(lockedFile, 'new document');
          assert.fail('the Windows fixture must refuse a conflicting file write');
        }
        throw Object.assign(new Error('private-local-path'), { code: 'EBUSY' });
      },
    },
  });
  const result = await app.inject({
    method: 'POST',
    url: '/api/collaborative-content/editor-bridge',
    headers: { 'x-cat-cafe-user': 'operator', 'content-type': 'application/json' },
    payload: {
      v: 1,
      sessionToken: `editor_${'a'.repeat(40)}`,
      operation: 'content.settle',
      payload: { expectedOwnerRevision: 7, operationId: 'save-8', bytesBase64: 'AQID' },
    },
  });
  assert.equal(result.statusCode, 409);
  assert.deepEqual(result.json(), {
    ok: false,
    error: { code: 'file_in_use', message: 'The file is in use' },
  });
});
