// Update installer transport policy — redirect authorization and header isolation.
// Uses real local HTTP sockets and the real filesystem; no canned network mocks.

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { describe, test, beforeEach, afterEach } = require('node:test');

const { downloadAsset, spawnInstaller } = require('./update-installer');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/**
 * Electron `net` adapter over node:http. It preserves manual redirect
 * semantics: a 'redirect' event is emitted and the next hop only starts when
 * the implementation calls followRedirect() inside that event.
 */
function electronNet({ finalUrlOverride } = {}) {
  const state = { modes: [], requests: [] };
  const net = {
    request(options) {
      state.modes.push(options.redirect);
      const req = new EventEmitter();
      const headers = {};
      let followed = false;
      let aborted = false;
      let native = null;
      req.setHeader = (name, value) => {
        headers[name] = value;
      };
      // A sent request must never rely on removeHeader() to hide a secret.
      req.removeHeader = () => {
        throw new Error('removeHeader must not be used after send');
      };
      req.abort = () => {
        aborted = true;
        native?.destroy();
      };
      req.followRedirect = () => {
        followed = true;
      };
      req.end = () => send(options.url, 0);

      function send(url, hops) {
        if (aborted) return;
        if (hops > 5) {
          req.emit('error', new Error('too many redirects'));
          return;
        }
        const target = new URL(url);
        native = http.request(target, { method: 'GET', headers }, (response) => {
          response.on('error', () => {});
          if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            const next = new URL(response.headers.location, target).href;
            response.resume();
            followed = false;
            req.emit('redirect', response.statusCode, 'GET', next, response.headers);
            if (followed) send(next, hops + 1);
            else req.emit('error', new Error('redirect was not followed'));
            return;
          }
          response.url = finalUrlOverride ? new URL(finalUrlOverride, target).href : target.href;
          req.emit('response', response);
        });
        native.on('error', (error) => req.emit('error', error));
        native.end();
      }
      return req;
    },
  };
  return { net, state };
}

function allowOnly(origins) {
  return (url) => {
    if (!origins.includes(new URL(url).origin)) throw new Error('Update policy denied: origin not allowed');
  };
}

describe('downloadAsset redirect policy', () => {
  let tempDir;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-policy-'));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('blocks a redirect hop that is not allow-listed before following it', async () => {
    const evilState = { requests: [] };
    const evil = await startServer((req, res) => {
      evilState.requests.push(req.url);
      res.writeHead(200, { 'content-length': 2 });
      res.end('OK');
    });
    const redirect = await startServer((req, res) => {
      res.writeHead(302, { location: `${evil.origin}/asset.exe` });
      res.end();
    });
    try {
      const { net, state } = electronNet();
      const dest = path.join(tempDir, 'app.exe');
      await assert.rejects(
        downloadAsset(
          net,
          { name: 'app.exe', size: 2, browser_download_url: `${redirect.origin}/asset.exe` },
          dest,
          '1.0.0',
          () => {},
          () => {},
          {
            authorizeRedirect: allowOnly([redirect.origin]),
          },
        ),
        /origin not allowed/,
      );
      assert.deepEqual(state.modes, ['manual']);
      assert.deepEqual(evilState.requests, []);
      assert.equal(fs.existsSync(dest), false);
    } finally {
      await stopServer(redirect.server);
      await stopServer(evil.server);
    }
  });

  test('follows an allow-listed same-origin redirect and keeps custom headers', async () => {
    const sameState = { requests: [] };
    const asset = Buffer.from('OK');
    const same = await startServer((req, res) => {
      sameState.requests.push({ url: req.url, headers: req.headers });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/asset.exe' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-length': asset.length });
      res.end(asset);
    });
    try {
      const { net, state } = electronNet();
      const dest = path.join(tempDir, 'app.exe');
      await downloadAsset(
        net,
        { name: 'app.exe', size: asset.length, browser_download_url: `${same.origin}/redirect` },
        dest,
        '1.0.0',
        () => {},
        () => {},
        {
          headers: { 'X-Api-Key': 'same-origin' },
          authorizeRedirect: allowOnly([same.origin]),
        },
      );
      assert.deepEqual(state.modes, ['manual']);
      const finalRequest = sameState.requests.find((request) => request.url === '/asset.exe');
      assert.equal(finalRequest.headers['x-api-key'], 'same-origin');
      assert.equal(fs.readFileSync(dest, 'utf8'), 'OK');
    } finally {
      await stopServer(same.server);
    }
  });

  test('refuses to follow an authorized cross-origin hop that carries custom headers', async () => {
    const cdnState = { requests: [] };
    const cdn = await startServer((req, res) => {
      cdnState.requests.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-length': 2 });
      res.end('OK');
    });
    const source = await startServer((req, res) => {
      res.writeHead(302, { location: `${cdn.origin}/asset.exe` });
      res.end();
    });
    try {
      const { net } = electronNet();
      const dest = path.join(tempDir, 'app.exe');
      await assert.rejects(
        downloadAsset(
          net,
          { name: 'app.exe', size: 2, browser_download_url: `${source.origin}/asset.exe` },
          dest,
          '1.0.0',
          () => {},
          () => {},
          {
            headers: { 'X-Api-Key': 'must-not-leak', Authorization: 'Bearer secret' },
            authorizeRedirect: allowOnly([source.origin, cdn.origin]),
          },
        ),
        /Cross-origin redirect/,
      );
      assert.deepEqual(cdnState.requests, []);
      assert.equal(fs.existsSync(dest), false);
    } finally {
      await stopServer(source.server);
      await stopServer(cdn.server);
    }
  });

  test('follows an authorized cross-origin redirect when no custom headers are set', async () => {
    const cdnState = { requests: [] };
    const cdn = await startServer((req, res) => {
      cdnState.requests.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-length': 2 });
      res.end('OK');
    });
    const source = await startServer((req, res) => {
      res.writeHead(302, { location: `${cdn.origin}/asset.exe` });
      res.end();
    });
    try {
      const { net } = electronNet();
      const dest = path.join(tempDir, 'app.exe');
      await downloadAsset(
        net,
        { name: 'app.exe', size: 2, browser_download_url: `${source.origin}/asset.exe` },
        dest,
        '1.0.0',
        () => {},
        () => {},
        {
          authorizeRedirect: allowOnly([source.origin, cdn.origin]),
        },
      );
      assert.equal(cdnState.requests.length, 1);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'OK');
    } finally {
      await stopServer(source.server);
      await stopServer(cdn.server);
    }
  });

  test('rejects a response whose final URL is not allow-listed', async () => {
    const same = await startServer((req, res) => {
      res.writeHead(200, { 'content-length': 2 });
      res.end('OK');
    });
    try {
      const { net } = electronNet({ finalUrlOverride: 'https://evil.example/app.exe' });
      const dest = path.join(tempDir, 'app.exe');
      await assert.rejects(
        downloadAsset(
          net,
          { name: 'app.exe', size: 2, browser_download_url: `${same.origin}/asset.exe` },
          dest,
          '1.0.0',
          () => {},
          () => {},
          {
            authorizeRedirect: allowOnly([same.origin]),
          },
        ),
        /origin not allowed/,
      );
      assert.equal(fs.existsSync(dest), false);
    } finally {
      await stopServer(same.server);
    }
  });

  test('rejects a response larger than the expected asset size', async () => {
    const same = await startServer((req, res) => {
      res.writeHead(200, { 'content-length': 10 });
      res.end('0123456789');
    });
    try {
      const { net } = electronNet();
      const dest = path.join(tempDir, 'app.exe');
      await assert.rejects(
        downloadAsset(
          net,
          { name: 'app.exe', size: 4, browser_download_url: `${same.origin}/asset.exe` },
          dest,
          '1.0.0',
          () => {},
          () => {},
          {
            authorizeRedirect: allowOnly([same.origin]),
          },
        ),
        /exceeds the expected update size/,
      );
      assert.equal(fs.existsSync(dest), false);
    } finally {
      await stopServer(same.server);
    }
  });

  test('refuses custom headers without an authorization callback', async () => {
    const { net } = electronNet();
    await assert.rejects(
      downloadAsset(
        net,
        { name: 'app.exe', size: 2, browser_download_url: 'https://example.test/app.exe' },
        path.join(tempDir, 'app.exe'),
        '1.0.0',
        () => {},
        () => {},
        {
          headers: { Authorization: 'Bearer secret' },
        },
      ),
      /require redirect authorization/,
    );
  });
});

describe('spawnInstaller platform policy', () => {
  test('Windows uses /SILENT with a separate /LOG argv slot', async () => {
    const calls = [];
    const spawn = (file, args, options) => {
      calls.push({ file, args, options });
      const child = new EventEmitter();
      process.nextTick(() => child.emit('close', 0));
      return child;
    };
    await spawnInstaller(spawn, 'win32', () => {}, 'C:\\Setup.exe', 'C:\\install.log');
    assert.equal(calls[0].file, 'C:\\Setup.exe');
    assert.ok(calls[0].args.includes('/SILENT'));
    assert.ok(calls[0].args.includes('/LOG=C:\\install.log'));
    assert.deepEqual(calls[0].options, { stdio: 'ignore' });
  });

  test('macOS opens the DMG without installer switches', async () => {
    const calls = [];
    const spawn = (file, args) => {
      calls.push({ file, args });
      const child = new EventEmitter();
      process.nextTick(() => child.emit('close', 0));
      return child;
    };
    await spawnInstaller(spawn, 'darwin', () => {}, '/tmp/ClowderAI.dmg', null);
    assert.deepEqual(calls[0], { file: 'open', args: ['/tmp/ClowderAI.dmg'] });
  });
});
