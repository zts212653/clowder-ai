import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { readAuditLog } from '../../../dist/config/capabilities/capability-audit.js';
import {
  readCapabilitiesConfig,
  resolveServersForCat,
  writeCapabilitiesConfig,
} from '../../../dist/config/capabilities/capability-orchestrator.js';
import {
  isLocalCapabilityReadRequest,
  isLocalCapabilityWriteRequest,
  requireLocalCapabilityReadRequest,
} from '../../../dist/config/capabilities/capability-write-guards.js';
import { migrateStartupCodexMcpConfig } from '../../../dist/config/capabilities/startup-cli-config.js';
import { capabilitiesMcpWriteRoutes } from '../../../dist/routes/capabilities-mcp-write.js';
import '../../helpers/setup-cat-registry.js';

const HEADER_ONLY_OWNER_HEADERS = { 'x-cat-cafe-user': 'you' };
const OWNER_HEADERS = { 'x-test-session-user': 'you' };
const NON_OWNER_HEADERS = { 'x-test-session-user': 'codex' };
const LOCAL_OWNER_HEADERS = { ...OWNER_HEADERS, host: 'localhost:3004', origin: 'http://localhost:3003' };
const LOCAL_NON_OWNER_HEADERS = { ...NON_OWNER_HEADERS, host: 'localhost:3004', origin: 'http://localhost:3003' };
const REDACTED_SECRET = '••••••';

const savedEnv = new Map();

function setEnv(key, value) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function restoreEnv() {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

function getCliConfigPaths(projectRoot) {
  return {
    google: join(projectRoot, '.gemini', 'settings.json'),
  };
}

async function buildApp(projectRoot, homeDir) {
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    const raw = request.headers['x-test-session-user'];
    if (typeof raw === 'string' && raw.trim()) {
      request.sessionUserId = raw.trim();
    }
  });
  await app.register(capabilitiesMcpWriteRoutes, {
    getProjectRoot: () => projectRoot,
    getCliConfigPaths,
    ...(homeDir ? { getHomeDir: () => homeDir } : {}),
  });
  await app.ready();
  return app;
}

describe('capabilities MCP write routes', () => {
  let projectRoot;
  let app;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cap-mcp-write-'));
    await mkdir(join(projectRoot, '.cat-cafe'), { recursive: true });
    await writeCapabilitiesConfig(projectRoot, { version: 1, capabilities: [] });
    setEnv('DEFAULT_OWNER_USER_ID', undefined);
    app = await buildApp(projectRoot);
  });

  afterEach(async () => {
    await app?.close();
    await rm(projectRoot, { recursive: true, force: true });
    restoreEnv();
  });

  it('rejects non-owner install writes when DEFAULT_OWNER_USER_ID is configured', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_NON_OWNER_HEADERS,
      payload: {
        id: 'external-mcp',
        resolver: 'chrome-extension',
      },
    });

    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.payload).error, /owner/);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects non-owner MCP discovery writes when DEFAULT_OWNER_USER_ID is configured', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/discover',
      headers: LOCAL_NON_OWNER_HEADERS,
    });

    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.payload).error, /owner/);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects configured-owner MCP writes outside direct localhost Hub access', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: { ...OWNER_HEADERS, host: 'staging.example.test' },
      payload: {
        id: 'external-mcp',
        resolver: 'chrome-extension',
      },
    });

    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('allows direct localhost MCP writes when API_SERVER_HOST=0.0.0.0 (case 1)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'external-mcp',
        resolver: 'chrome-extension',
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.ok(config?.capabilities.some((entry) => entry.id === 'external-mcp'));
  });

  it('rejects LAN and Tailscale peer MCP writes with local-looking headers when API_SERVER_HOST=0.0.0.0 (case 2)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');

    for (const remoteAddress of ['192.168.1.50', '100.64.0.12', '::ffff:192.168.1.50']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        remoteAddress,
        headers: LOCAL_OWNER_HEADERS,
        payload: {
          id: 'external-mcp',
          resolver: 'chrome-extension',
        },
      });

      assert.equal(res.statusCode, 403, `remote peer ${remoteAddress} must be rejected`);
      assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects loopback peer MCP writes with non-local Host, non-local Origin, or missing Origin when API_SERVER_HOST=0.0.0.0 (case 3)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');

    const badHeadersList = [
      { ...OWNER_HEADERS, host: 'lan.example.test:3004', origin: 'http://localhost:3003' },
      { ...OWNER_HEADERS, host: 'localhost:3004', origin: 'https://evil.example.test' },
      { ...OWNER_HEADERS, host: 'localhost:3004' },
    ];

    for (const headers of badHeadersList) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        remoteAddress: '127.0.0.1',
        headers,
        payload: {
          id: 'external-mcp',
          resolver: 'chrome-extension',
        },
      });

      assert.equal(res.statusCode, 403, `headers ${JSON.stringify(headers)} must be rejected`);
      assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects loopback peer MCP writes carrying any proxy forwarding header when API_SERVER_HOST=0.0.0.0 (case 4)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');

    const proxyHeaderCases = [
      { 'x-forwarded-for': '203.0.113.10' },
      { forwarded: 'for=203.0.113.10;proto=https' },
      { 'x-forwarded-host': 'hub.example.test' },
      { 'x-forwarded-proto': 'https' },
      { 'x-real-ip': '192.168.1.10' },
      { 'x-client-ip': '192.168.1.10' },
      { 'cf-connecting-ip': '203.0.113.10' },
      { 'true-client-ip': '203.0.113.10' },
    ];

    for (const proxyHeader of proxyHeaderCases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        remoteAddress: '127.0.0.1',
        headers: { ...LOCAL_OWNER_HEADERS, ...proxyHeader },
        payload: {
          id: 'external-mcp',
          resolver: 'chrome-extension',
        },
      });

      assert.equal(res.statusCode, 403, `proxy header ${JSON.stringify(proxyHeader)} must be rejected`);
      assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects missing session or header-only identity even for direct localhost writes when API_SERVER_HOST=0.0.0.0 (case 5)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    for (const headers of [
      { host: 'localhost:3004', origin: 'http://localhost:3003' },
      { ...HEADER_ONLY_OWNER_HEADERS, host: 'localhost:3004', origin: 'http://localhost:3003' },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        remoteAddress: '127.0.0.1',
        headers,
        payload: {
          id: 'external-mcp',
          resolver: 'chrome-extension',
        },
      });

      assert.equal(res.statusCode, 401);
      assert.match(JSON.parse(res.payload).error, /session/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('preserves owner checks, secret redaction, and audit logging under API_SERVER_HOST=0.0.0.0 (case 6)', async () => {
    setEnv('API_SERVER_HOST', '0.0.0.0');
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    const nonOwnerRes = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_NON_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        command: 'node',
        args: ['server.js'],
        env: { API_TOKEN: 'super-secret-value' },
      },
    });
    assert.equal(nonOwnerRes.statusCode, 403);
    assert.match(JSON.parse(nonOwnerRes.payload).error, /owner/);

    const ownerRes = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        command: 'node',
        args: ['server.js'],
        env: { API_TOKEN: 'super-secret-value' },
      },
    });
    assert.equal(ownerRes.statusCode, 200, ownerRes.payload);
    assert.ok(!ownerRes.payload.includes('super-secret-value'), 'response must redact secret env values');

    const auditEntries = await readAuditLog(projectRoot, 20);
    const serializedAudit = JSON.stringify(auditEntries);
    assert.ok(auditEntries.length > 0, 'capability write must emit an audit entry');
    assert.ok(!serializedAudit.includes('super-secret-value'), 'audit log must redact secret env values');
    assert.ok(serializedAudit.includes('API_TOKEN'), 'audit log should retain redacted key name');
  });

  it('keeps the existing bind-host gate on isLocalCapabilityReadRequest while allowing direct localhost writes under API_SERVER_HOST=0.0.0.0', () => {
    const directLoopbackReq = {
      ip: '127.0.0.1',
      hostname: 'localhost',
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: 'localhost:3004',
        origin: 'http://localhost:3003',
      },
    };

    setEnv('API_SERVER_HOST', '0.0.0.0');
    assert.equal(isLocalCapabilityWriteRequest(directLoopbackReq), true);
    assert.equal(isLocalCapabilityReadRequest(directLoopbackReq), false);
    assert.equal(requireLocalCapabilityReadRequest(directLoopbackReq)?.status, 403);

    setEnv('API_SERVER_HOST', '127.0.0.1');
    assert.equal(isLocalCapabilityWriteRequest(directLoopbackReq), true);
    assert.equal(isLocalCapabilityReadRequest(directLoopbackReq), true);
    assert.equal(requireLocalCapabilityReadRequest(directLoopbackReq), null);
  });

  it('rejects header-only identity for every MCP write route', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: { command: 'node', args: ['server.js'], env: { API_KEY: 'old-secret' } },
        },
      ],
    });

    const cases = [
      {
        method: 'POST',
        url: '/api/capabilities/mcp/preview',
        payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
      },
      {
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
      },
      {
        method: 'DELETE',
        url: '/api/capabilities/mcp/secret-mcp',
      },
      {
        method: 'PATCH',
        url: '/api/capabilities/mcp/secret-mcp/env',
        payload: { env: { API_KEY: 'new-secret' } },
      },
    ];

    for (const testCase of cases) {
      const res = await app.inject({
        method: testCase.method,
        url: testCase.url,
        headers: HEADER_ONLY_OWNER_HEADERS,
        payload: testCase.payload,
      });
      assert.equal(res.statusCode, 401, `${testCase.method} ${testCase.url} should reject header-only identity`);
      assert.match(JSON.parse(res.payload).error, /session/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.equal(config?.capabilities.find((entry) => entry.id === 'secret-mcp')?.enabled, true);
    assert.ok(!config?.capabilities.some((entry) => entry.id === 'new-mcp'));
  });

  it('allows local MCP preview/install/delete when DEFAULT_OWNER_USER_ID is not configured', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: { command: 'node', args: ['server.js'] },
        },
      ],
    });

    const preview = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/preview',
      headers: LOCAL_OWNER_HEADERS,
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });
    assert.equal(preview.statusCode, 200, preview.payload);

    const install = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });
    assert.equal(install.statusCode, 200, install.payload);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: '/api/capabilities/mcp/secret-mcp?hard=true',
      headers: LOCAL_OWNER_HEADERS,
    });
    assert.equal(deleteRes.statusCode, 200, deleteRes.payload);

    const config = await readCapabilitiesConfig(projectRoot);
    assert.ok(config?.capabilities.some((entry) => entry.id === 'new-mcp'));
    assert.ok(!config?.capabilities.some((entry) => entry.id === 'secret-mcp'));
  });

  it('rejects non-local non-secret MCP install when DEFAULT_OWNER_USER_ID is not configured', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: { ...OWNER_HEADERS, host: 'staging.example.test' },
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });

    assert.equal(res.statusCode, 403, res.payload);
    assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects ownerless MCP installs when loopback transport lacks local browser origin proof', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: { ...OWNER_HEADERS, host: 'localhost:3004' },
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });

    assert.equal(res.statusCode, 403, res.payload);
    assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects spoofed local Host headers on remote ownerless MCP installs', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: {
        ...OWNER_HEADERS,
        host: 'localhost:3004',
        'x-forwarded-host': 'localhost:3004',
      },
      remoteAddress: '203.0.113.10',
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });

    assert.equal(res.statusCode, 403, res.payload);
    assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects forwarded ownerless MCP installs even when the proxy peer is loopback', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: {
        ...OWNER_HEADERS,
        host: 'localhost:3004',
        'x-forwarded-for': '203.0.113.10',
        'x-forwarded-host': 'localhost:3004',
        'x-forwarded-proto': 'https',
      },
      payload: { id: 'new-mcp', command: 'node', args: ['server.js'] },
    });

    assert.equal(res.statusCode, 403, res.payload);
    assert.match(JSON.parse(res.payload).error, /direct localhost/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('allows local secret-bearing MCP install when DEFAULT_OWNER_USER_ID is not configured', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        transport: 'streamableHttp',
        url: 'https://mcp.example.test',
        env: { API_KEY: 'new-secret' },
        headers: { Authorization: 'Bearer new-secret' },
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(res.json().capability.mcpServer.env.API_KEY, REDACTED_SECRET);
    assert.equal(res.json().capability.mcpServer.headers.Authorization, REDACTED_SECRET);
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.equal(cap?.mcpServer?.env?.API_KEY, 'new-secret');
    assert.equal(cap?.mcpServer?.headers?.Authorization, 'Bearer new-secret');
  });

  it('allows local updates to MCPs that already store secrets without requiring DEFAULT_OWNER_USER_ID', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            command: 'node',
            args: ['old.js'],
            env: { API_KEY: 'real-secret' },
            headers: { Authorization: 'Bearer real-secret' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        command: 'node',
        args: ['new.js'],
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.deepEqual(cap?.mcpServer?.args, ['new.js']);
    assert.deepEqual(cap?.mcpServer?.env, { API_KEY: 'real-secret' });
    assert.deepEqual(cap?.mcpServer?.headers, { Authorization: 'Bearer real-secret' });
  });

  it('rejects non-owner MCP deletes when DEFAULT_OWNER_USER_ID is configured', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'external-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: { resolver: 'chrome-extension' },
        },
      ],
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/capabilities/mcp/external-mcp?hard=true',
      headers: LOCAL_NON_OWNER_HEADERS,
    });

    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.payload).error, /owner/);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.equal(config?.capabilities[0]?.enabled, true);
  });

  it('rejects redacted placeholder values before writing MCP secrets', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        resolver: 'chrome-extension',
        env: { API_KEY: '••••••' },
      },
    });

    assert.equal(res.statusCode, 400);
    assert.match(JSON.parse(res.payload).error, /redacted/i);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('rejects redacted placeholder values in non-env install fields', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    const cases = [
      {
        id: 'redacted-command',
        command: `node-${'••••••'}`,
        args: ['server.js'],
      },
      {
        id: 'redacted-header',
        transport: 'streamableHttp',
        url: 'https://mcp.example.test',
        headers: { Authorization: 'Bearer ••••••' },
      },
    ];

    for (const payload of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/install',
        headers: LOCAL_OWNER_HEADERS,
        payload,
      });
      assert.equal(res.statusCode, 400);
      assert.match(JSON.parse(res.payload).error, /redacted/i);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('preserves existing env and headers when updating an external MCP with omitted secret fields', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            command: 'node',
            args: ['old.js'],
            env: { API_KEY: 'real-secret', KEEP: 'yes' },
            headers: { Authorization: 'Bearer real-secret' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'secret-mcp',
        command: 'node',
        args: ['new.js'],
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.deepEqual(cap?.mcpServer?.env, { API_KEY: 'real-secret', KEEP: 'yes' });
    assert.deepEqual(cap?.mcpServer?.headers, { Authorization: 'Bearer real-secret' });
    assert.deepEqual(cap?.mcpServer?.args, ['new.js']);

    const audit = await readAuditLog(projectRoot);
    assert.equal(audit[0]?.action, 'update');
    assert.deepEqual(audit[0]?.after?.mcpServer?.env, { API_KEY: REDACTED_SECRET, KEEP: REDACTED_SECRET });
    assert.deepEqual(audit[0]?.after?.mcpServer?.headers, { Authorization: REDACTED_SECRET });
    const rawAudit = await readFile(join(projectRoot, '.cat-cafe', 'audit.jsonl'), 'utf-8');
    assert.doesNotMatch(rawAudit, /real-secret|Bearer real-secret/);
  });

  it('preserves and redacts project override secrets when edit payload omits secret fields', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'project-secret-mcp',
          type: 'mcp',
          enabled: true,
          globalEnabled: true,
          source: 'external',
          mcpServer: {
            command: 'node',
            args: ['global.js'],
            env: { API_KEY: 'global-secret' },
          },
          mcpServerOverride: {
            command: 'node',
            args: ['override-old.js'],
            env: { API_KEY: 'override-secret', KEEP: 'yes' },
            headers: { Authorization: 'Bearer override-secret' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        projectPath: projectRoot,
        id: 'project-secret-mcp',
        command: 'node',
        args: ['override-new.js'],
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    assert.doesNotMatch(res.payload, /override-secret|Bearer override-secret/);
    const responseCapability = JSON.parse(res.payload).capability;
    assert.deepEqual(responseCapability.mcpServerOverride.env, {
      API_KEY: REDACTED_SECRET,
      KEEP: REDACTED_SECRET,
    });
    assert.deepEqual(responseCapability.mcpServerOverride.headers, { Authorization: REDACTED_SECRET });

    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'project-secret-mcp');
    assert.deepEqual(cap?.mcpServer?.env, { API_KEY: 'global-secret' }, 'global server config is preserved');
    assert.deepEqual(cap?.mcpServerOverride?.args, ['override-new.js']);
    assert.deepEqual(cap?.mcpServerOverride?.env, { API_KEY: 'override-secret', KEEP: 'yes' });
    assert.deepEqual(cap?.mcpServerOverride?.headers, { Authorization: 'Bearer override-secret' });

    const audit = await readAuditLog(projectRoot);
    assert.equal(audit[0]?.action, 'update');
    assert.deepEqual(audit[0]?.before?.mcpServerOverride?.env, {
      API_KEY: REDACTED_SECRET,
      KEEP: REDACTED_SECRET,
    });
    assert.deepEqual(audit[0]?.after?.mcpServerOverride?.headers, { Authorization: REDACTED_SECRET });
    const rawAudit = await readFile(join(projectRoot, '.cat-cafe', 'audit.jsonl'), 'utf-8');
    assert.doesNotMatch(rawAudit, /override-secret|Bearer override-secret/);
  });

  it('preserves existing stdio launch fields when updating an external MCP with omitted command and args', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'stdio-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            transport: 'stdio',
            command: 'npx',
            args: ['stdio-server', '--flag'],
            env: { API_KEY: 'real-secret' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload: {
        id: 'stdio-mcp',
      },
    });

    assert.equal(res.statusCode, 200, res.payload);
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'stdio-mcp');
    assert.equal(cap?.mcpServer?.command, 'npx');
    assert.deepEqual(cap?.mcpServer?.args, ['stdio-server', '--flag']);
    assert.deepEqual(cap?.mcpServer?.env, { API_KEY: 'real-secret' });
    assert.equal(res.json().capability.mcpServer.command, 'npx');
    assert.deepEqual(res.json().capability.mcpServer.args, ['stdio-server', '--flag']);
  });

  it('redacts MCP preview and install response secrets without changing persisted config', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    const payload = {
      id: 'secret-mcp',
      transport: 'streamableHttp',
      url: 'https://mcp.example.test',
      headers: { Authorization: 'Bearer install-secret' },
      env: { API_KEY: 'install-secret' },
    };

    const preview = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/preview',
      headers: LOCAL_OWNER_HEADERS,
      payload,
    });
    assert.equal(preview.statusCode, 200, preview.payload);
    assert.equal(preview.json().entry.mcpServer.headers.Authorization, REDACTED_SECRET);
    assert.equal(preview.json().entry.mcpServer.env.API_KEY, REDACTED_SECRET);

    const install = await app.inject({
      method: 'POST',
      url: '/api/capabilities/mcp/install',
      headers: LOCAL_OWNER_HEADERS,
      payload,
    });
    assert.equal(install.statusCode, 200, install.payload);
    assert.equal(install.json().capability.mcpServer.headers.Authorization, REDACTED_SECRET);
    assert.equal(install.json().capability.mcpServer.env.API_KEY, REDACTED_SECRET);

    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.equal(cap?.mcpServer?.headers?.Authorization, 'Bearer install-secret');
    assert.equal(cap?.mcpServer?.env?.API_KEY, 'install-secret');
  });

  it('allows local env patch when DEFAULT_OWNER_USER_ID is not configured', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            command: 'node',
            args: ['server.js'],
            env: { API_KEY: 'old-secret', KEEP: 'yes' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/secret-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { API_KEY: 'new-secret' } },
    });

    assert.equal(res.statusCode, 200, res.payload);
    assert.doesNotMatch(res.payload, /new-secret/);
    assert.equal(res.json().capability.mcpServer.env.API_KEY, REDACTED_SECRET);
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.deepEqual(cap?.mcpServer?.env, { API_KEY: 'new-secret', KEEP: 'yes' });
  });

  it('rejects malformed env patch payloads before touching config', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    for (const payload of [{}, { env: ['API_KEY=value'] }]) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/capabilities/mcp/secret-mcp/env',
        headers: LOCAL_OWNER_HEADERS,
        payload,
      });
      assert.equal(res.statusCode, 400);
      assert.match(JSON.parse(res.payload).error, /Required: env/);
    }

    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities, []);
  });

  it('returns 404 when patching env for an unknown MCP id', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/missing-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { API_KEY: 'new-secret' } },
    });

    assert.equal(res.statusCode, 404);
    assert.match(JSON.parse(res.payload).error, /missing-mcp/);
  });

  it('rejects env patch for managed MCP entries', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'managed-mcp',
          type: 'mcp',
          enabled: true,
          source: 'cat-cafe',
          mcpServer: {
            command: 'node',
            args: ['managed-server.js'],
            env: { API_KEY: 'managed-secret' },
          },
        },
      ],
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/managed-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { API_KEY: 'new-secret' } },
    });

    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.payload).error, /managed MCP/);
    const config = await readCapabilitiesConfig(projectRoot);
    assert.deepEqual(config?.capabilities[0]?.mcpServer?.env, { API_KEY: 'managed-secret' });
  });

  it('lets only the configured owner patch MCP env and records an update audit', async () => {
    setEnv('DEFAULT_OWNER_USER_ID', 'you');
    await writeCapabilitiesConfig(projectRoot, {
      version: 1,
      capabilities: [
        {
          id: 'secret-mcp',
          type: 'mcp',
          enabled: true,
          source: 'external',
          mcpServer: {
            command: 'node',
            args: ['server.js'],
            env: { API_KEY: 'old-secret', KEEP: 'yes' },
          },
        },
      ],
    });

    const nonOwner = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/secret-mcp/env',
      headers: LOCAL_NON_OWNER_HEADERS,
      payload: { env: { API_KEY: 'attacker-secret' } },
    });
    assert.equal(nonOwner.statusCode, 403);

    const invalid = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/secret-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { 'BAD-KEY': 'value' } },
    });
    assert.equal(invalid.statusCode, 400);
    assert.match(JSON.parse(invalid.payload).error, /Invalid env key/);

    const redacted = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/secret-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { API_KEY: '••••••' } },
    });
    assert.equal(redacted.statusCode, 400);
    assert.match(JSON.parse(redacted.payload).error, /redacted/i);

    const owner = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/secret-mcp/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { API_KEY: 'new-secret', NEW_TOKEN: 'token' } },
    });
    assert.equal(owner.statusCode, 200, owner.payload);

    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config?.capabilities.find((entry) => entry.id === 'secret-mcp');
    assert.deepEqual(cap?.mcpServer?.env, {
      API_KEY: 'new-secret',
      KEEP: 'yes',
      NEW_TOKEN: 'token',
    });

    const audit = await readAuditLog(projectRoot);
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.action, 'update');
    assert.equal(audit[0]?.capabilityId, 'secret-mcp');
    assert.deepEqual(audit[0]?.before?.mcpServer?.env, { API_KEY: REDACTED_SECRET, KEEP: REDACTED_SECRET });
    assert.deepEqual(audit[0]?.after?.mcpServer?.env, {
      API_KEY: REDACTED_SECRET,
      KEEP: REDACTED_SECRET,
      NEW_TOKEN: REDACTED_SECRET,
    });
    assert.doesNotMatch(JSON.stringify(audit), /old-secret|new-secret|token/);
    const rawAudit = await readFile(join(projectRoot, '.cat-cafe', 'audit.jsonl'), 'utf-8');
    assert.doesNotMatch(rawAudit, /old-secret|new-secret|token/);
  });

  it('discover persists a variant change on an existing entry', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'shared',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'codex',
          mcpServer: { command: 'npx', args: ['old'] },
        },
      ],
    });
    const home = join(projectRoot, 'home');
    await mkdir(join(home, '.codex'), { recursive: true });
    await mkdir(join(projectRoot, '.codex'), { recursive: true });
    await writeFile(
      join(projectRoot, '.codex', 'config.toml'),
      '[mcp_servers.shared]\ncommand = "npx"\nargs = ["project"]\n',
    );

    const local = await buildApp(projectRoot, home);
    try {
      const res = await local.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/discover',
        headers: LOCAL_OWNER_HEADERS,
      });
      assert.equal(res.statusCode, 200, res.payload);
      const body = JSON.parse(res.payload);
      assert.ok(body.updated.includes('shared'), 'the changed existing entry must be reported');
      assert.ok(body.count > 0, 'a changed existing entry counts as work');

      const config = await readCapabilitiesConfig(projectRoot);
      const cap = config.capabilities.find((entry) => entry.id === 'shared');
      assert.deepEqual(
        cap.sourceVariants.find((variant) => variant.discoveredFrom === 'codex')?.mcpServer.args,
        ['project'],
        'the discovered variant must be saved',
      );
      assert.deepEqual(resolveServersForCat(config, 'codex').find((server) => server.name === 'shared')?.args, [
        'project',
      ]);
    } finally {
      await local.close();
    }
  });

  it('project declaration wins over user declaration for the same source', async () => {
    await writeCapabilitiesConfig(projectRoot, { version: 2, capabilities: [] });
    const home = join(projectRoot, 'home');
    await mkdir(join(home, '.codex'), { recursive: true });
    await mkdir(join(home, '.claude'), { recursive: true });
    await mkdir(join(projectRoot, '.codex'), { recursive: true });
    await writeFile(
      join(home, '.claude', 'mcp.json'),
      JSON.stringify({ mcpServers: { split: { command: 'node', args: ['claude.js'] } } }),
    );
    await writeFile(
      join(home, '.codex', 'config.toml'),
      '[mcp_servers.shared]\ncommand = "npx"\nargs = ["user"]\nenabled = false\n\n[mcp_servers.user_only]\ncommand = "npx"\nargs = ["user-only"]\n',
    );
    await writeFile(
      join(projectRoot, '.codex', 'config.toml'),
      '[mcp_servers.shared]\ncommand = "npx"\nargs = ["project"]\n' +
        '[mcp_servers.split]\ncommand = "node"\nargs = ["codex.js"]\nenabled = false\n',
    );

    const local = await buildApp(projectRoot, home);
    try {
      const res = await local.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/discover',
        headers: LOCAL_OWNER_HEADERS,
      });
      assert.equal(res.statusCode, 200, res.payload);
      const body = JSON.parse(res.payload);
      assert.ok(body.added.includes('shared'), 'a new entry is added, not also updated');
      assert.deepEqual(body.updated, [], 'no net update on the creating pass');
      assert.ok(body.count >= 1);

      const again = await local.inject({
        method: 'POST',
        url: '/api/capabilities/mcp/discover',
        headers: LOCAL_OWNER_HEADERS,
      });
      const second = JSON.parse(again.payload);
      assert.equal(again.statusCode, 200, again.payload);
      assert.deepEqual(second.added, [], 'an unchanged refresh adds nothing');
      assert.deepEqual(second.updated, [], 'an unchanged refresh reports no update');
      assert.equal(second.count, 0);

      const config = await readCapabilitiesConfig(projectRoot);
      assert.ok(
        config.capabilities.some((entry) => entry.id === 'user_only'),
        'the injected user home is actually read',
      );
      const cap = config.capabilities.find((entry) => entry.id === 'shared');
      assert.deepEqual(cap.mcpServer.args, ['project'], 'the base entry is project-scoped');
      assert.equal(cap.sourceVariants.find((variant) => variant.discoveredFrom === 'codex')?.enabled, true);
      assert.deepEqual(
        cap.sourceVariants.find((variant) => variant.discoveredFrom === 'codex')?.mcpServer.args,
        ['project'],
        'the project variant must override the user variant with the same label',
      );
      assert.deepEqual(resolveServersForCat(config, 'codex').find((server) => server.name === 'shared')?.args, [
        'project',
      ]);
      assert.equal(resolveServersForCat(config, 'opus').find(({ name }) => name === 'split')?.enabled, true);
      assert.equal(resolveServersForCat(config, 'codex').find(({ name }) => name === 'split')?.enabled, false);
    } finally {
      await local.close();
    }
  });

  it('staged discovery keeps a source-disabled MCP independent from the master switch', async (t) => {
    setEnv('KIMI_CODE_HOME', undefined);
    const home = join(projectRoot, 'home');
    await mkdir(join(home, '.claude'), { recursive: true });
    await mkdir(join(projectRoot, '.codex'), { recursive: true });
    await writeFile(
      join(projectRoot, '.codex', 'config.toml'),
      ['shared', 'owner_off']
        .map((id) => `[mcp_servers.${id}]\ncommand = "node"\nargs = ["codex.js"]\nenabled = false\n`)
        .join('\n'),
    );
    const local = await buildApp(projectRoot, home);
    t.after(() => local.close());
    const discover = () =>
      local.inject({ method: 'POST', url: '/api/capabilities/mcp/discover', headers: LOCAL_OWNER_HEADERS });
    const first = await discover();
    assert.equal(first.statusCode, 200, first.payload);
    assert.deepEqual(first.json().added.sort(), ['owner_off', 'shared']);
    const initial = await readCapabilitiesConfig(projectRoot);
    assert.equal(resolveServersForCat(initial, 'codex').find(({ name }) => name === 'shared')?.enabled, false);

    const disabled = await local.inject({
      method: 'DELETE',
      url: '/api/capabilities/mcp/owner_off',
      headers: LOCAL_OWNER_HEADERS,
    });
    assert.equal(disabled.statusCode, 200, disabled.payload);

    await writeFile(
      join(home, '.claude', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'node', args: ['claude.js'] },
          owner_off: { command: 'node', args: ['claude.js'] },
        },
      }),
    );
    const next = await discover();
    assert.equal(next.statusCode, 200, next.payload);
    assert.deepEqual(next.json().updated.sort(), ['owner_off', 'shared']);

    const config = await readCapabilitiesConfig(projectRoot);
    const ownerOff = config.capabilities.find(({ id }) => id === 'owner_off');
    assert.equal(ownerOff?.globalEnabled, false);
    assert.equal(ownerOff?.sourceVariants.find(({ discoveredFrom }) => discoveredFrom === 'claude')?.enabled, true);
    for (const accessScope of ['global', 'project']) {
      const claude = resolveServersForCat(config, 'opus', { accessScope });
      assert.equal(claude.find(({ name }) => name === 'shared')?.enabled, true, accessScope);
      assert.deepEqual(claude.find(({ name }) => name === 'shared')?.args, ['claude.js']);
      assert.equal(claude.find(({ name }) => name === 'owner_off')?.enabled, false, accessScope);
      const codex = resolveServersForCat(config, 'codex', { accessScope });
      assert.equal(codex.find(({ name }) => name === 'shared')?.enabled, false, accessScope);
    }
  });

  it('env rotation updates the source variant used by launch resolution', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      discoveryVersion: 1,
      capabilities: [
        {
          id: 'demo',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'codex',
          mcpServer: { command: 'node', args: ['demo.js'], env: { TOKEN: 'old-base' } },
          sourceVariants: [
            {
              discoveredFrom: 'codex',
              enabled: true,
              mcpServer: { command: 'node', args: ['demo.js'], env: { TOKEN: 'old-variant' } },
            },
          ],
        },
      ],
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { TOKEN: 'rotated' } },
    });
    assert.equal(res.statusCode, 200, res.payload);

    // Update → fresh read → launch resolution must agree.
    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(cap.mcpServer.env.TOKEN, 'rotated');
    assert.equal(cap.sourceVariants[0].mcpServer.env.TOKEN, 'rotated');
    const launch = resolveServersForCat(config, 'codex').find((server) => server.name === 'demo');
    assert.equal(launch?.env?.TOKEN, 'rotated');

    await mkdir(join(projectRoot, '.codex'), { recursive: true });
    await writeFile(
      join(projectRoot, '.codex', 'config.toml'),
      '[mcp_servers.demo]\ncommand = "node"\nargs = ["archive.js"]\nenv = { TOKEN = "old-cli-token" }\n',
    );
    await migrateStartupCodexMcpConfig(projectRoot, { CAT_CAFE_CONFIG_ROOT: projectRoot });
    const migrated = await readCapabilitiesConfig(projectRoot);
    assert.equal(migrated.discoveryVersion, 2);
    const afterStartup = resolveServersForCat(migrated, 'codex').find((server) => server.name === 'demo');
    assert.equal(afterStartup?.env?.TOKEN, 'rotated');
    assert.deepEqual(afterStartup?.args, ['demo.js']);

    const rawAudit = await readFile(join(projectRoot, '.cat-cafe', 'audit.jsonl'), 'utf-8');
    assert.doesNotMatch(rawAudit, /old-base|old-variant|rotated/);
  });

  it('env patch keeps other sources credentials and honors an explicit source', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'demo',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'claude',
          mcpServer: { command: 'npx', args: ['demo'], env: { TOKEN: 'base-claude' } },
          sourceVariants: [
            {
              discoveredFrom: 'claude',
              enabled: true,
              mcpServer: { command: 'npx', args: ['claude.js'], env: { TOKEN: 'claude-old' } },
            },
            {
              discoveredFrom: 'codex',
              enabled: true,
              mcpServer: { command: 'npx', args: ['codex.js'], env: { TOKEN: 'codex-old' } },
            },
          ],
        },
      ],
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { TOKEN: 'claude-new' } },
    });
    assert.equal(res.statusCode, 200, res.payload);

    let config = await readCapabilitiesConfig(projectRoot);
    let cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(cap.mcpServer.env.TOKEN, 'claude-new');
    assert.equal(
      cap.sourceVariants.find((variant) => variant.discoveredFrom === 'claude').mcpServer.env.TOKEN,
      'claude-new',
    );
    assert.equal(
      cap.sourceVariants.find((variant) => variant.discoveredFrom === 'codex').mcpServer.env.TOKEN,
      'codex-old',
      'the other source keeps its credentials',
    );
    assert.equal(
      resolveServersForCat(config, 'opus').find((server) => server.name === 'demo')?.env?.TOKEN,
      'claude-new',
    );
    assert.equal(
      resolveServersForCat(config, 'codex').find((server) => server.name === 'demo')?.env?.TOKEN,
      'codex-old',
    );

    const explicit = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { source: 'codex', env: { TOKEN: 'codex-new' } },
    });
    assert.equal(explicit.statusCode, 200, explicit.payload);

    config = await readCapabilitiesConfig(projectRoot);
    cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(
      cap.sourceVariants.find((variant) => variant.discoveredFrom === 'codex').mcpServer.env.TOKEN,
      'codex-new',
    );
    assert.equal(
      cap.sourceVariants.find((variant) => variant.discoveredFrom === 'claude').mcpServer.env.TOKEN,
      'claude-new',
      'selecting codex must not rewrite the claude source',
    );
    assert.equal(
      resolveServersForCat(config, 'codex').find((server) => server.name === 'demo')?.env?.TOKEN,
      'codex-new',
    );

    const unknown = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { source: 'gemini', env: { TOKEN: 'nope' } },
    });
    assert.equal(unknown.statusCode, 400, unknown.payload);
  });

  it('env patch refreshes the project override actually used by the launcher', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'demo',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'codex',
          mcpServer: { command: 'node', args: ['base.js'], env: { TOKEN: 'base-old' } },
          mcpServerOverride: { command: 'node', args: ['override.js'], env: { TOKEN: 'override-old' } },
          sourceVariants: [
            {
              discoveredFrom: 'codex',
              enabled: true,
              mcpServer: { command: 'node', args: ['codex.js'], env: { TOKEN: 'variant-old' } },
            },
          ],
        },
      ],
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { TOKEN: 'override-new' } },
    });
    assert.equal(res.statusCode, 200, res.payload);

    const config = await readCapabilitiesConfig(projectRoot);
    const cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(cap.mcpServerOverride.env.TOKEN, 'override-new');
    const launch = resolveServersForCat(config, 'codex').find((server) => server.name === 'demo');
    assert.deepEqual(launch?.args, ['override.js'], 'the launcher still selects the override');
    assert.equal(launch?.env?.TOKEN, 'override-new', 'the override credential must be the rotated one');
  });

  it('an explicit source and the project override can never be mutated by one request', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'demo',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'codex',
          mcpServer: { command: 'node', args: ['base.js'], env: { TOKEN: 'base-old' } },
          mcpServerOverride: { command: 'node', args: ['override.js'], env: { TOKEN: 'override-old' } },
          sourceVariants: [
            {
              discoveredFrom: 'codex',
              enabled: true,
              mcpServer: { command: 'node', args: ['codex.js'], env: { TOKEN: 'variant-old' } },
            },
          ],
        },
      ],
    });

    const sourcePatch = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { source: 'codex', env: { TOKEN: 'variant-new' } },
    });
    assert.equal(sourcePatch.statusCode, 200, sourcePatch.payload);

    let config = await readCapabilitiesConfig(projectRoot);
    let cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(cap.sourceVariants[0].mcpServer.env.TOKEN, 'variant-new');
    assert.equal(cap.mcpServerOverride.env.TOKEN, 'override-old', 'the override must not be touched');
    assert.equal(cap.mcpServer.env.TOKEN, 'base-old', 'the base config must not be touched');
    let launch = resolveServersForCat(config, 'codex').find((server) => server.name === 'demo');
    assert.deepEqual(launch?.args, ['override.js']);
    assert.equal(launch?.env?.TOKEN, 'override-old');

    // Without a source selector the effective override is the single target.
    const overridePatch = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { env: { TOKEN: 'override-new' } },
    });
    assert.equal(overridePatch.statusCode, 200, overridePatch.payload);

    config = await readCapabilitiesConfig(projectRoot);
    cap = config.capabilities.find((entry) => entry.id === 'demo');
    assert.equal(cap.mcpServerOverride.env.TOKEN, 'override-new');
    assert.equal(cap.sourceVariants[0].mcpServer.env.TOKEN, 'variant-new', 'the variant must not be touched');
    launch = resolveServersForCat(config, 'codex').find((server) => server.name === 'demo');
    assert.equal(launch?.env?.TOKEN, 'override-new');
  });

  it('rejects a non-string source with 400 instead of 500', async () => {
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'demo',
          type: 'mcp',
          source: 'external',
          enabled: true,
          discoveredFrom: 'codex',
          mcpServer: { command: 'node', args: ['demo.js'], env: { TOKEN: 'old' } },
        },
      ],
    });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/capabilities/mcp/demo/env',
      headers: LOCAL_OWNER_HEADERS,
      payload: { source: 42, env: { TOKEN: 'x' } },
    });
    assert.equal(res.statusCode, 400, res.payload);
  });
});
