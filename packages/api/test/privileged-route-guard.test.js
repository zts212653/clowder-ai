import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requirePrivilegedRouteOwner } from '../dist/utils/privileged-route-guard.js';

function request(headers = {}, sessionUserId) {
  return { ip: '127.0.0.1', headers, ...(sessionUserId ? { sessionUserId } : {}) };
}
function reply() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
}
async function withOwnerEnv(ownerId, run) {
  const previous = process.env.DEFAULT_OWNER_USER_ID;
  if (ownerId === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
  else process.env.DEFAULT_OWNER_USER_ID = ownerId;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previous;
  }
}

test('a proxied local console session passes the privileged guard in single-user mode', async () => {
  await withOwnerEnv(undefined, async () => {
    const result = requirePrivilegedRouteOwner(
      request(
        {
          host: '127.0.0.1:3103',
          origin: 'http://127.0.0.1:3103',
          'x-forwarded-for': '127.0.0.1',
          'x-forwarded-host': '127.0.0.1:3103',
          'x-forwarded-proto': 'http',
        },
        'fixture-owner',
      ),
      reply(),
      { surface: 'DSH setup' },
    );
    assert.deepEqual(result, { ok: true, userId: 'fixture-owner' });
  });
});

test('a proxy forwarding a remote client still requires a non-default owner', async () => {
  await withOwnerEnv(undefined, async () => {
    const response = reply();
    const result = requirePrivilegedRouteOwner(
      request({ host: '127.0.0.1:3103', 'x-forwarded-for': '127.0.0.1, 203.0.113.9' }, 'fixture-owner'),
      response,
      { surface: 'DSH setup' },
    );
    assert.equal(result.ok, false);
    assert.equal(response.statusCode, 403);
    assert.match(result.response.error, /from non-localhost requires DEFAULT_OWNER_USER_ID/);
  });
});

test('a direct loopback session passes and a missing session is refused first', async () => {
  await withOwnerEnv(undefined, async () => {
    assert.deepEqual(
      requirePrivilegedRouteOwner(
        request({ host: '127.0.0.1:3104', origin: 'http://127.0.0.1:3103' }, 'fixture-owner'),
        reply(),
        { surface: 'DSH setup' },
      ),
      { ok: true, userId: 'fixture-owner' },
    );
    const response = reply();
    const missing = requirePrivilegedRouteOwner(request({ host: '127.0.0.1:3104' }), response, {
      surface: 'DSH setup',
    });
    assert.equal(missing.ok, false);
    assert.equal(response.statusCode, 401);
  });
});

test('a configured owner still isolates other sessions even on the local proxy', async () => {
  await withOwnerEnv('fixture-owner', async () => {
    const response = reply();
    const result = requirePrivilegedRouteOwner(
      request({ host: '127.0.0.1:3103', origin: 'http://127.0.0.1:3103' }, 'someone-else'),
      response,
      { surface: 'DSH setup' },
    );
    assert.equal(result.ok, false);
    assert.equal(response.statusCode, 403);
    assert.match(result.response.error, /configured owner/);
  });
});
