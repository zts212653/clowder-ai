import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import WebSocket from 'ws';
import { resolveTerminalShell } from '../../src/domains/terminal/shell.js';
import { registerWorktrees } from '../../src/domains/workspace/workspace-security.js';
import { sessionAuthPlugin, sessionRoute } from '../../src/infrastructure/session-auth.js';
import { terminalRoutes } from '../../src/routes/terminal.js';

test('resolves Windows shell in pwsh, PowerShell, then cmd priority order', () => {
  const existing = new Set(['C:\\PowerShell\\powershell.exe', 'C:\\PowerShell\\pwsh.exe']);
  const shell = resolveTerminalShell(
    'win32',
    { PATH: 'C:\\PowerShell', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    (path) => existing.has(path),
  );
  assert.deepEqual(shell, { file: 'C:\\PowerShell\\pwsh.exe', args: ['-NoLogo'] });

  existing.delete('C:\\PowerShell\\pwsh.exe');
  assert.deepEqual(
    resolveTerminalShell('win32', { PATH: 'C:\\PowerShell', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, (path) =>
      existing.has(path),
    ),
    { file: 'C:\\PowerShell\\powershell.exe', args: ['-NoLogo'] },
  );

  existing.clear();
  assert.deepEqual(
    resolveTerminalShell('win32', { PATH: 'C:\\PowerShell', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, (path) =>
      existing.has(path),
    ),
    { file: 'C:\\Windows\\System32\\cmd.exe', args: [] },
  );
});

test('finds pwsh in a quoted Windows PATH entry surrounded by whitespace', () => {
  const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const shell = resolveTerminalShell(
    'win32',
    { Path: ' ; "" ;  "C:\\Program Files\\PowerShell\\7"  ; C:\\Windows\\System32' },
    (path) => path === pwsh,
  );
  assert.deepEqual(shell, { file: pwsh, args: ['-NoLogo'] });
});

test('resolves the configured POSIX shell or standard fallback', () => {
  assert.deepEqual(resolveTerminalShell('linux', { SHELL: '/usr/bin/zsh' }), {
    file: '/usr/bin/zsh',
    args: [],
  });
  assert.deepEqual(resolveTerminalShell('linux', {}), { file: '/bin/sh', args: [] });
});

test('starts, reconnects and explicitly closes an isolated direct PTY session', async (t) => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'terminal-direct-pty-'));
  registerWorktrees([{ id: 'terminal-direct-test', root: worktreeRoot, branch: 'test', head: 'test' }]);
  const app = Fastify();
  let socket: WebSocket | undefined;
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'default-user' });
  await app.register(websocket);
  await app.register(terminalRoutes, {});
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    socket?.terminate();
    await app.close();
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const port = (app.server.address() as import('node:net').AddressInfo).port;
  const origin = 'http://localhost:3003';
  const login = await app.inject({ method: 'GET', url: '/api/session', headers: { origin } });
  const cookieHeader = login.headers['set-cookie']?.split(';', 1)[0];
  assert.ok(cookieHeader);
  const headers = { origin, cookie: cookieHeader, 'content-type': 'application/json' };
  const rejectedOrigin = await app.inject({
    method: 'POST',
    url: '/api/terminal/sessions',
    headers: { ...headers, origin: 'https://evil.example' },
    payload: { worktreeId: 'terminal-direct-test' },
  });
  assert.equal(rejectedOrigin.statusCode, 403);
  const status = await app.inject({ method: 'GET', url: '/api/terminal/status', headers });
  assert.deepEqual(status.json(), { available: true, mode: 'direct-pty', agentPanesAvailable: false });

  const invalid = await app.inject({
    method: 'POST',
    url: '/api/terminal/sessions',
    headers,
    payload: { worktreeId: 'terminal-direct-test', cols: 1, rows: 24 },
  });
  assert.equal(invalid.statusCode, 400);

  const created = await app.inject({
    method: 'POST',
    url: '/api/terminal/sessions',
    headers,
    payload: { worktreeId: 'terminal-direct-test' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const { sessionId } = created.json();
  const terminalSocket = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/sessions/${sessionId}/ws`, {
    headers: { origin, cookie: cookieHeader },
  });
  socket = terminalSocket;
  await new Promise<void>((resolve, reject) => {
    terminalSocket.once('open', resolve);
    terminalSocket.once('error', reject);
  });
  const output = new Promise<string>((resolve, reject) => {
    // Shell startup can overlap other Windows CI tests. Match across PTY chunks.
    const timer = setTimeout(() => reject(new Error('PTY output timeout')), 15_000);
    let value = '';
    terminalSocket.on('message', (message) => {
      value = (value + message.toString()).slice(-1_024);
      if (value.includes('direct-pty-42')) {
        clearTimeout(timer);
        resolve(value);
      }
    });
  });
  const command =
    process.platform === 'win32' ? "Write-Output ('direct-pty-' + (6 * 7))\r" : "printf 'direct-pty-42\\n'\n";
  terminalSocket.send(JSON.stringify({ type: 'input', data: command }));
  assert.match(await output, /direct-pty-42/);
  const closedSocket = new Promise<void>((resolve) => terminalSocket.once('close', resolve));
  terminalSocket.close();
  await closedSocket;
  let afterDisconnect = await app.inject({ method: 'GET', url: '/api/terminal/sessions', headers });
  for (let attempt = 0; attempt < 40 && afterDisconnect.json()[0]?.status !== 'disconnected'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    afterDisconnect = await app.inject({ method: 'GET', url: '/api/terminal/sessions', headers });
  }
  assert.equal(afterDisconnect.json()[0]?.status, 'disconnected', afterDisconnect.body);

  const reconnected = await app.inject({
    method: 'POST',
    url: '/api/terminal/sessions',
    headers,
    payload: { worktreeId: 'terminal-direct-test' },
  });
  assert.deepEqual(reconnected.json(), { sessionId, reconnected: true });
  const unauthorizedDelete = await app.inject({
    method: 'DELETE',
    url: `/api/terminal/sessions/${sessionId}`,
    headers: { 'x-cat-cafe-user': 'another-user' },
  });
  assert.equal(unauthorizedDelete.statusCode, 403);
  const closed = await app.inject({
    method: 'DELETE',
    url: `/api/terminal/sessions/${sessionId}`,
    headers,
  });
  assert.deepEqual(closed.json(), { ok: true });
});
