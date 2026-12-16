import assert from 'node:assert/strict';
import { test } from 'node:test';

const { isLocalCapabilityReadRequest, isLocalCapabilityWriteRequest } = await import(
  '../dist/config/capabilities/capability-write-guards.js'
);

function request(headers, ip = '127.0.0.1') {
  return { ip, headers, hostname: 'localhost' };
}

test('local page-server proxy with a loopback forwarded client keeps capability access', () => {
  const proxied = request({
    host: 'localhost:3103',
    origin: 'http://localhost:3103',
    'x-forwarded-for': '127.0.0.1',
    'x-forwarded-host': 'localhost:3103',
    'x-forwarded-proto': 'http',
  });
  assert.equal(isLocalCapabilityReadRequest(proxied), true);
  assert.equal(isLocalCapabilityWriteRequest(proxied), true);
});

test('remote or forwarded-remote callers still fail the capability boundary', () => {
  assert.equal(
    isLocalCapabilityReadRequest(
      request(
        {
          host: 'localhost:3103',
          origin: 'http://localhost:3103',
          'x-forwarded-for': '192.168.1.50',
        },
        '127.0.0.1',
      ),
    ),
    false,
  );
  assert.equal(isLocalCapabilityReadRequest(request({ host: 'localhost:3103' }, '192.168.1.50')), false);
});
