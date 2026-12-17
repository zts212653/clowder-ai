const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, it } = require('node:test');

const { inspectProxyTarget, proxyTargetError } = require('../scripts/web-proxy-target.cjs');

const roots = [];
function makeWebRoot(bakedOrigin = 'http://localhost:3004') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-cafe-web-proxy-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.next'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.next', 'routes-manifest.json'),
    JSON.stringify({
      rewrites: [
        { source: '/api/:path*', destination: `${bakedOrigin}/api/:path*` },
        { source: '/socket.io/:path*', destination: `${bakedOrigin}/socket.io/:path*` },
      ],
    }),
  );
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('production /api proxy target guard', () => {
  it('accepts a build whose baked API origin matches the runtime API port', () => {
    const result = inspectProxyTarget({ webRoot: makeWebRoot(), env: { API_SERVER_PORT: '3004' } });
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'matched');
  });

  it('accepts a FRONTEND_PORT build whose sibling API port matches', () => {
    const result = inspectProxyTarget({
      webRoot: makeWebRoot('http://localhost:3104'),
      env: { FRONTEND_PORT: '3103' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'matched');
  });

  it('refuses to start when the baked origin and the runtime API port drift', () => {
    const result = inspectProxyTarget({ webRoot: makeWebRoot(), env: { API_SERVER_PORT: '3104' } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'mismatched');
    const message = proxyTargetError(result);
    assert.match(message, /http:\/\/localhost:3004/);
    assert.match(message, /http:\/\/localhost:3104/);
    assert.match(message, /Internal Server Error/);
  });

  it('compares an explicit NEXT_PUBLIC_API_URL by origin', () => {
    const matched = inspectProxyTarget({
      webRoot: makeWebRoot('http://localhost:3004'),
      env: { NEXT_PUBLIC_API_URL: 'http://localhost:3004/' },
    });
    assert.equal(matched.ok, true, 'trailing slash must not look like a different origin');
    const mismatched = inspectProxyTarget({
      webRoot: makeWebRoot('http://localhost:3004'),
      env: { NEXT_PUBLIC_API_URL: 'http://127.0.0.1:3004' },
    });
    assert.equal(mismatched.ok, false, 'a different loopback spelling is a different baked origin');
  });

  it('allows a start with no explicit runtime target but keeps the baked origin visible', () => {
    const result = inspectProxyTarget({ webRoot: makeWebRoot(), env: {} });
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'no-explicit-runtime-target');
    assert.equal(result.baked, 'http://localhost:3004');
  });

  it('fails closed when the build manifest is missing or has no API rewrite', () => {
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-cafe-web-proxy-'));
    roots.push(missing);
    const result = inspectProxyTarget({ webRoot: missing, env: { API_SERVER_PORT: '3004' } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'missing-manifest');
    assert.match(proxyTargetError(result), /routes-manifest\.json/);
  });
});
