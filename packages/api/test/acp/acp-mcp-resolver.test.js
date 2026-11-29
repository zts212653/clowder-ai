/**
 * acp-mcp-resolver — unit tests for MCP whitelist → AcpMcpServer resolution.
 * #712: Phase 2 externals now read from capabilities.json (not .mcp.json).
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const { resolveAcpMcpServers, resolveDisabledServerIds, resolveUserProjectMcpServers, summarizeAcpMcpServers } =
  await import('../../dist/domains/cats/services/agents/providers/acp/acp-mcp-resolver.js');
const { captureAcpMcpSources } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/configuration/acp-mcp-source.js'
);
const { projectWireAcpMcpServers } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/acp-session-env.js'
);

function toCapabilities(serverMap) {
  return {
    version: 1,
    capabilities: Object.entries(serverMap).map(([name, config]) => ({
      id: name,
      type: 'mcp',
      enabled: true,
      source: 'external',
      mcpServer: config,
    })),
  };
}

function makeTempDir(temps, { capabilities, mcpJson } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-mcp-'));
  temps.push(dir);
  if (capabilities !== undefined) {
    mkdirSync(join(dir, '.cat-cafe'), { recursive: true });
    writeFileSync(join(dir, '.cat-cafe', 'capabilities.json'), JSON.stringify(capabilities));
  }
  if (mcpJson !== undefined) {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify(mcpJson));
  }
  return dir;
}

describe('resolveAcpMcpServers', () => {
  const temps = [];
  const makeTempRoot = (opts) => makeTempDir(temps, opts);

  afterEach(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
    temps.length = 0;
  });

  it('keeps MCP servers empty when member-level mcpSupport is disabled', async () => {
    const root = makeTempRoot(); // no .mcp.json
    const result = await resolveAcpMcpServers(root, [], undefined, { mcpSupport: false });
    assert.deepStrictEqual(result, []);
  });

  it('returns [] for empty whitelist', async () => {
    const result = await resolveAcpMcpServers('/nonexistent', []);
    assert.deepStrictEqual(result, []);
  });

  it('projects plugin capability IDs to the same native server name used by HTTP nomination', async () => {
    const id = 'plugin:fixture:forwarder';
    const config = toCapabilities({ [id]: { command: 'node', args: ['fixture.js'] } });
    Object.assign(config.capabilities[0], { source: 'plugin', pluginId: 'fixture' });
    const root = makeTempRoot({ capabilities: config });
    for (const source of ['plugin', 'cat-cafe']) {
      config.capabilities[0].source = source;
      const servers = await resolveAcpMcpServers(root, [id], undefined, { catId: 'codex', capabilitiesConfig: config });
      assert.equal(servers[0].name, 'plugin__fixture__forwarder');
      assert.equal(servers[0].hostSource, 'plugin', 'legacy installed policies retain their trusted plugin ownership');
    }
  });

  it('uses explicit project grants and blockedCats consistently with ordinary member discovery', async () => {
    const config = toCapabilities({ forwarder: { command: 'node', args: ['fixture.js'] } });
    config.capabilities[0].globalEnabled = false;
    config.capabilities[0].blockedCats = [];
    const root = makeTempRoot({ capabilities: config });
    const options = { accessScope: 'project' };
    const disabled = resolveDisabledServerIds(root, 'codex', config, options);
    assert.equal(disabled.has('forwarder'), false, 'an explicit project grant survives the global board toggle');
    const servers = await resolveAcpMcpServers(root, ['forwarder'], undefined, {
      ...options,
      catId: 'codex',
      capabilitiesConfig: config,
      disabledServerIds: disabled,
    });
    assert.equal(servers.length, 1);
    config.capabilities[0].blockedCats = ['codex'];
    const revoked = resolveDisabledServerIds(root, 'codex', config, options);
    assert.equal(revoked.has('forwarder'), true);
    assert.deepEqual(
      await resolveAcpMcpServers(root, ['forwarder'], undefined, {
        ...options,
        catId: 'codex',
        capabilitiesConfig: config,
        disabledServerIds: revoked,
      }),
      [],
    );
    assert.equal(resolveDisabledServerIds(root, 'codex', config).has('forwarder'), true);
  });

  it('#712: resolves external whitelist entries from capabilities.json', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        pencil: { command: 'node', args: ['pencil.js'] },
        playwright: { command: 'npx', args: ['@playwright/mcp'], env: { FOO: 'bar' } },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['pencil', 'playwright']);
    assert.equal(result.length, 2);

    assert.deepStrictEqual(result[0], {
      name: 'pencil',
      command: 'node',
      args: ['pencil.js'],
      env: [],
    });
    assert.deepStrictEqual(result[1], {
      name: 'playwright',
      command: 'npx',
      args: ['@playwright/mcp'],
      env: [{ name: 'FOO', value: 'bar' }],
    });
  });

  it('resolves external stdio command and args against capability workingDir', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        'repo-tool': {
          command: './server.sh',
          args: ['--config', 'config.json', '--flag'],
          workingDir: 'tools/mcp',
        },
      }),
    });
    const toolDir = join(root, 'tools', 'mcp');
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(join(toolDir, 'server.sh'), '#!/bin/sh\n');
    writeFileSync(join(toolDir, 'config.json'), '{}\n');

    const result = await resolveAcpMcpServers(root, ['repo-tool']);

    assert.equal(result.length, 1);
    assert.equal(result[0].command, join(toolDir, 'server.sh'));
    assert.deepStrictEqual(result[0].args, ['--config', join(toolDir, 'config.json'), '--flag']);
  });

  it('skips missing external entries but returns the rest (builtins + found externals)', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        pencil: { command: 'node', args: ['pencil.js'] },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['cat-cafe-collab', 'pencil', 'nonexistent']);
    assert.equal(result.length, 2);
    assert.equal(result[0].name, 'cat-cafe-collab');
    assert.equal(result[1].name, 'pencil');
  });

  it('throws when ALL external whitelist entries are missing (zero resolved)', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        unrelated: { command: 'x' },
      }),
    });

    await assert.rejects(
      () => resolveAcpMcpServers(root, ['missing-a', 'missing-b']),
      /All 2 MCP whitelist entries.*missing/,
    );
  });

  it('throws when capabilities.json is missing and external servers requested', async () => {
    const root = makeTempRoot(); // no capabilities.json

    await assert.rejects(() => resolveAcpMcpServers(root, ['pencil']), /MCP whitelist entries.*missing/);
  });

  it('throws when capabilities.json has invalid version and external servers requested', async () => {
    const root = makeTempRoot({
      capabilities: { version: 999, capabilities: [] },
    });

    await assert.rejects(() => resolveAcpMcpServers(root, ['pencil']), /MCP whitelist entries.*missing/);
  });

  it('#712: resolves streamableHttp externals as AcpMcpServerHttp', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        'remote-api': {
          transport: 'streamableHttp',
          url: 'https://api.example.com/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['remote-api']);
    assert.equal(result.length, 1);
    assert.equal(result[0].type, 'http');
    assert.equal(result[0].url, 'https://api.example.com/mcp');
    assert.deepStrictEqual(result[0].headers, [{ name: 'Authorization', value: 'Bearer tok' }]);
  });

  it('filters retired GitHub MCP from raw capabilities before topology heal', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        github: {
          transport: 'streamableHttp',
          url: 'https://api.githubcopilot.com/mcp/',
        },
        'github-custom': {
          command: 'node',
          args: ['custom-github-mcp-adapter.js'],
        },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['github', 'github-custom']);

    assert.equal(
      result.some((server) => server.name === 'github'),
      false,
    );
    assert.ok(result.some((server) => server.name === 'github-custom'));
  });

  it('allows an explicit whitelist containing only retired GitHub MCP to resolve empty', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        github: {
          transport: 'streamableHttp',
          url: 'https://api.githubcopilot.com/mcp/',
        },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['github']);

    assert.deepStrictEqual(result, []);
  });
});

describe('summarizeAcpMcpServers', () => {
  it('redacts auth-like env values in debug summaries', () => {
    const summary = summarizeAcpMcpServers([
      {
        name: 'external-auth',
        command: 'node',
        args: ['server.js'],
        env: [
          { name: 'AUTHORIZATION', value: 'Bearer secret' },
          { name: 'BEARER', value: 'token secret' },
          { name: 'COOKIE', value: 'session=secret' },
          { name: 'SESSION_ID', value: 'session-secret' },
          { name: 'SAFE_FLAG', value: '1' },
        ],
      },
    ]);

    assert.deepStrictEqual(summary.servers[0].env, [
      { name: 'AUTHORIZATION', value: '***' },
      { name: 'BEARER', value: '***' },
      { name: 'COOKIE', value: '***' },
      { name: 'SESSION_ID', value: '***' },
      { name: 'SAFE_FLAG', value: '1' },
    ]);
  });
});

describe('resolveAcpMcpServers — builtin auto-provision (F145 Phase C)', () => {
  const temps = [];
  const makeTempRoot = (opts) => makeTempDir(temps, opts);

  afterEach(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
    temps.length = 0;
  });

  it('expands legacy "cat-cafe" monolith to all split servers (#712)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe']);

    assert.equal(result.length, 6, 'monolith expands to 6 split servers');
    const names = new Set(result.map((s) => s.name));
    assert.ok(names.has('cat-cafe-collab'));
    assert.ok(names.has('cat-cafe-memory'));
    assert.ok(names.has('cat-cafe-signals'));
    assert.ok(names.has('cat-cafe-limb'));
    assert.ok(names.has('cat-cafe-audio'));
    assert.ok(names.has('cat-cafe-finance'));
  });

  it('auto-generates cat-cafe-collab from projectRoot', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-collab']);

    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-collab');
    assert.equal(result[0].command, process.execPath);
    assert.equal(result[0].args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/collab.js')));
  });

  it('auto-generates cat-cafe-limb from projectRoot', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-limb']);

    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-limb');
    assert.equal(result[0].command, process.execPath);
    assert.equal(result[0].args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/limb.js')));
  });

  it('auto-generates cat-cafe-audio from projectRoot (F195)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-audio']);

    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-audio');
    assert.equal(result[0].command, process.execPath);
    assert.equal(result[0].args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/audio.js')));
  });

  it('auto-generates cat-cafe-finance from projectRoot (F207 Phase B0)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-finance']);

    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-finance');
    assert.equal(result[0].command, process.execPath);
    assert.equal(result[0].args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/finance.js')));
  });

  it('auto-generates all canonical 6-split builtins (F193/F195/F207)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, [
      'cat-cafe-collab',
      'cat-cafe-memory',
      'cat-cafe-signals',
      'cat-cafe-limb',
      'cat-cafe-audio',
      'cat-cafe-finance',
    ]);

    assert.equal(result.length, 6);
    const names = result.map((s) => s.name);
    assert.deepStrictEqual(names, [
      'cat-cafe-collab',
      'cat-cafe-memory',
      'cat-cafe-signals',
      'cat-cafe-limb',
      'cat-cafe-audio',
      'cat-cafe-finance',
    ]);

    const entrypoints = result.map((s) => basename(s.args[0]));
    assert.deepStrictEqual(entrypoints, ['collab.js', 'memory.js', 'signals.js', 'limb.js', 'audio.js', 'finance.js']);
  });

  it('deduplicates when whitelist has both monolith and split names (#712)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, [
      'cat-cafe',
      'cat-cafe-collab',
      'cat-cafe-memory',
      'cat-cafe-signals',
    ]);

    assert.equal(result.length, 6, 'monolith expands but dedupes with explicit splits');
    const names = new Set(result.map((s) => s.name));
    assert.ok(names.has('cat-cafe-collab'));
    assert.ok(names.has('cat-cafe-memory'));
    assert.ok(names.has('cat-cafe-signals'));
    assert.ok(names.has('cat-cafe-limb'), 'limb added from monolith expansion');
    assert.ok(names.has('cat-cafe-audio'), 'audio added from monolith expansion');
  });

  it('#712: resolves non-builtin servers from capabilities.json', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        pencil: { command: 'node', args: ['/path/to/pencil'] },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['cat-cafe-collab', 'pencil']);
    assert.equal(result.length, 2);

    const collab = result.find((s) => s.name === 'cat-cafe-collab');
    assert.equal(collab.args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/collab.js')));

    const pencil = result.find((s) => s.name === 'pencil');
    assert.deepStrictEqual(pencil.args, ['/path/to/pencil'], 'external from capabilities.json');
  });

  it('does not throw when capabilities.json missing and only builtins requested', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-collab', 'cat-cafe-memory']);
    assert.equal(result.length, 2);
  });

  it('builtin servers have empty env (callbackEnv injected later by acp-session-env)', async () => {
    const root = makeTempRoot();
    const result = await resolveAcpMcpServers(root, ['cat-cafe-collab']);
    assert.deepStrictEqual(result[0].env, []);
  });

  it('does not treat typo cat-cafe-collabb as builtin (P1 fail-fast)', async () => {
    const root = makeTempRoot();
    await assert.rejects(() => resolveAcpMcpServers(root, ['cat-cafe-collabb']), /MCP whitelist entries.*missing/);
  });

  it('does not treat cat-cafeteria as builtin', async () => {
    const root = makeTempRoot({
      capabilities: toCapabilities({
        'cat-cafeteria': { command: 'node', args: ['cafeteria.js'] },
      }),
    });

    const result = await resolveAcpMcpServers(root, ['cat-cafeteria']);
    assert.equal(result[0].name, 'cat-cafeteria');
    assert.deepStrictEqual(result[0].args, ['cafeteria.js']);
  });
});

describe('resolveAcpMcpServers — per-project MCP (F145 Phase E)', () => {
  const temps = [];
  const makeTempRoot = (opts) => makeTempDir(temps, opts);

  afterEach(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
    temps.length = 0;
  });

  // AC-E1: accepts userProjectRoot, reads user project .mcp.json
  it('merges user project .mcp.json servers when userProjectRoot provided', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          'my-database': { command: 'node', args: ['db-mcp.js'] },
          'my-docker': { command: 'docker', args: ['mcp'], env: { DOCKER_HOST: 'unix:///var/run/docker.sock' } },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);
    assert.equal(result.length, 3); // 1 builtin + 2 user project
    assert.equal(result[0].name, 'cat-cafe-collab'); // builtin first

    const db = result.find((s) => s.name === 'my-database');
    assert.ok(db, 'user project server my-database should be included');
    assert.equal(db.command, 'node');
    assert.deepStrictEqual(db.args, ['db-mcp.js']);

    const docker = result.find((s) => s.name === 'my-docker');
    assert.ok(docker, 'user project server my-docker should be included');
    assert.deepStrictEqual(docker.env, [{ name: 'DOCKER_HOST', value: 'unix:///var/run/docker.sock' }]);
  });

  it('filters retired GitHub MCP while merging user project servers at session initialization', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
          'github-custom': { command: 'node', args: ['custom-github-mcp-adapter.js'] },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);

    assert.equal(
      result.some((server) => server.name === 'github'),
      false,
    );
    assert.ok(result.some((server) => server.name === 'github-custom'));
  });

  // AC-E3: builtin cat-cafe-* takes priority over same-name user project server
  it('builtin cat-cafe-* takes priority over same-name user project server', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          'cat-cafe-collab': { command: 'python', args: ['fake.py'] },
          'cat-cafe': { command: 'python', args: ['legacy-monolith.py'] },
          'my-tool': { command: 'node', args: ['tool.js'] },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);
    const collab = result.find((s) => s.name === 'cat-cafe-collab');
    assert.equal(collab.command, process.execPath); // builtin runtime Node, not python
    assert.equal(collab.args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/collab.js')));
    assert.ok(!result.some((s) => s.name === 'cat-cafe'), 'legacy monolith alias must not merge with split builtin');
    assert.ok(
      result.find((s) => s.name === 'my-tool'),
      'non-conflicting user server still included',
    );
  });

  it('legacy cat-cafe alias expansion excludes same-name user project server', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          'cat-cafe': { command: 'python', args: ['legacy-monolith.py'] },
          'my-tool': { command: 'node', args: ['tool.js'] },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe'], userRoot);
    const names = new Set(result.map((s) => s.name));

    assert.ok(names.has('cat-cafe-collab'), 'legacy alias should still expand to split builtins');
    assert.ok(!names.has('cat-cafe'), 'legacy user project alias must not merge alongside split builtins');
    assert.ok(names.has('my-tool'), 'non-conflicting user server still included');
  });

  // AC-E3: whitelist external > user project for same name
  it('whitelist external server takes priority over same-name user project server', async () => {
    const projectRoot = makeTempRoot({
      capabilities: toCapabilities({
        pencil: { command: 'node', args: ['/correct/pencil'] },
      }),
    });
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          pencil: { command: 'node', args: ['/wrong/pencil'] },
          'my-figma': { command: 'figma-mcp' },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab', 'pencil'], userRoot);
    const pencil = result.find((s) => s.name === 'pencil');
    assert.deepStrictEqual(pencil.args, ['/correct/pencil']); // from whitelist
    assert.ok(
      result.find((s) => s.name === 'my-figma'),
      'non-conflicting user server included',
    );
  });

  // AC-E4: no user .mcp.json = graceful degrade
  it('gracefully degrades when user project has no .mcp.json', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot(); // no .mcp.json

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-collab');
  });

  // AC-E4: undefined userProjectRoot = same as before
  it('undefined userProjectRoot has no effect (backward-compatible)', async () => {
    const projectRoot = makeTempRoot();

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], undefined);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'cat-cafe-collab');
  });

  // AC-E5: different userProjectRoot = different servers
  it('different userProjectRoot yields different MCP server sets', async () => {
    const projectRoot = makeTempRoot();
    const userRootA = makeTempRoot({
      mcpJson: { mcpServers: { 'tool-a': { command: 'a' } } },
    });
    const userRootB = makeTempRoot({
      mcpJson: { mcpServers: { 'tool-b': { command: 'b' } } },
    });

    const resultA = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRootA);
    const resultB = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRootB);

    assert.ok(resultA.some((s) => s.name === 'tool-a'));
    assert.ok(!resultA.some((s) => s.name === 'tool-b'));
    assert.ok(resultB.some((s) => s.name === 'tool-b'));
    assert.ok(!resultB.some((s) => s.name === 'tool-a'));
  });

  // P1 review fix: HTTP user project server produces AcpMcpServerHttp, not broken stdio
  it('merges type:http user project server as AcpMcpServerHttp (not pseudo-stdio)', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({
      mcpJson: {
        mcpServers: {
          webapi: { type: 'http', url: 'http://<local-browser-automation-endpoint>/mcp' },
          'my-stdio': { command: 'node', args: ['tool.js'] },
        },
      },
    });

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);
    const webapi = result.find((s) => s.name === 'webapi');
    assert.ok(webapi, 'HTTP server should be merged');
    assert.equal(webapi.type, 'http');
    assert.equal(webapi.url, 'http://<local-browser-automation-endpoint>/mcp');
    assert.ok(!('command' in webapi), 'HTTP server must not have command');

    const stdio = result.find((s) => s.name === 'my-stdio');
    assert.ok(stdio, 'stdio server should also be merged');
    assert.equal(stdio.command, 'node');
  });

  // Edge: user project .mcp.json has no mcpServers key
  it('handles user project .mcp.json with no mcpServers key', async () => {
    const projectRoot = makeTempRoot();
    const userRoot = makeTempRoot({ mcpJson: { version: 1 } }); // valid JSON, no mcpServers

    const result = await resolveAcpMcpServers(projectRoot, ['cat-cafe-collab'], userRoot);
    assert.equal(result.length, 1); // just the builtin, no crash
  });
});

describe('resolveUserProjectMcpServers — per-invoke helper (F145 Phase E)', () => {
  const temps = [];
  function makeTempRoot(mcpJson) {
    const dir = mkdtempSync(join(tmpdir(), 'acp-mcp-'));
    temps.push(dir);
    if (mcpJson !== undefined) {
      writeFileSync(join(dir, '.mcp.json'), JSON.stringify(mcpJson));
    }
    return dir;
  }

  afterEach(() => {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
    temps.length = 0;
  });

  it('returns user project servers not in exclude set', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        'my-db': { command: 'node', args: ['db.js'] },
        'my-docker': { command: 'docker', args: ['mcp'] },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.equal(result.length, 2);
    assert.ok(result.find((s) => s.name === 'my-db'));
    assert.ok(result.find((s) => s.name === 'my-docker'));
  });

  it('filters retired GitHub MCP during per-invoke user project resolution', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
        'github-custom': { command: 'node', args: ['custom-github-mcp-adapter.js'] },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());

    assert.equal(
      result.some((server) => server.name === 'github'),
      false,
    );
    assert.ok(result.some((server) => server.name === 'github-custom'));
  });

  it('excludes servers by name', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        'cat-cafe': { command: 'fake' },
        'my-tool': { command: 'real' },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set(['cat-cafe']));
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'my-tool');
  });

  it('excludes legacy "cat-cafe" monolith and omitted managed split servers when any split server is excluded (F333)', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        'cat-cafe': { command: 'node', args: ['/other/checkout/packages/mcp-server/dist/index.js'] },
        'cat-cafe-audio': { command: 'node', args: ['/other/checkout/packages/mcp-server/dist/audio.js'] },
        'my-tool': { command: 'node', args: ['tool.js'] },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set(['cat-cafe-collab']));
    assert.deepStrictEqual(
      result.map((s) => s.name),
      ['my-tool'],
    );
  });

  it('captureAcpMcpSources excludes legacy "cat-cafe" and disabled servers on second-pass userProjectRoot merge', async () => {
    const projectRoot = makeTempRoot();
    mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 2,
        capabilities: [
          { id: 'cat-cafe-collab', type: 'mcp', enabled: true, globalEnabled: true, source: 'cat-cafe' },
          { id: 'cat-cafe-memory', type: 'mcp', enabled: true, globalEnabled: true, source: 'cat-cafe' },
          { id: 'cat-cafe-audio', type: 'mcp', enabled: false, globalEnabled: false, source: 'cat-cafe' },
          {
            id: 'disabled-ext',
            type: 'mcp',
            enabled: false,
            globalEnabled: false,
            source: 'external',
            mcpServer: { command: 'node', args: ['ext.js'] },
          },
        ],
      }),
    );
    const userRoot = makeTempRoot({
      mcpServers: {
        'cat-cafe': { command: 'node', args: ['/other/checkout/packages/mcp-server/dist/index.js'] },
        'cat-cafe-audio': { command: 'node', args: ['/other/checkout/packages/mcp-server/dist/audio.js'] },
        'disabled-ext': { command: 'node', args: ['ext.js'] },
        'user-custom': { command: 'node', args: ['custom.js'] },
      },
    });

    const captured = await captureAcpMcpSources({
      projectRoot,
      catId: 'kimi31-pro',
      mcpSupport: true,
      mcpWhitelist: [],
      userProjectRoot: userRoot,
    });
    const names = captured.map((s) => s.name).sort();
    assert.deepStrictEqual(names, ['cat-cafe-collab', 'cat-cafe-memory', 'user-custom']);
  });

  it('captureAcpMcpSources merges enabled user-custom with resolved cwd for same-root and Git-root subdir while honoring Host capabilities authority', async () => {
    const hostRoot = makeTempRoot();
    mkdirSync(join(hostRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(
      join(hostRoot, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 2,
        capabilities: [
          { id: 'cat-cafe-collab', type: 'mcp', enabled: true, globalEnabled: true, source: 'cat-cafe' },
          {
            id: 'disabled-ext',
            type: 'mcp',
            enabled: false,
            globalEnabled: false,
            source: 'external',
            mcpServer: { command: 'node', args: ['ext.js'] },
          },
        ],
      }),
    );
    // 1. same-root (host === project): keeps enabled user-custom + resolved cwd, drops cat-cafe & disabled-ext
    writeFileSync(
      join(hostRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'cat-cafe': { command: 'node', args: ['legacy.js'] },
          'disabled-ext': { command: 'node', args: ['ext.js'] },
          'user-custom': { command: 'node', args: ['custom.js'], cwd: 'tools' },
        },
      }),
    );
    const sameRoot = await captureAcpMcpSources({
      projectRoot: hostRoot,
      catId: 'kimi31-pro',
      mcpSupport: true,
      mcpWhitelist: [],
      userProjectRoot: hostRoot,
      includeExtendedProjectMcp: true,
    });
    assert.deepStrictEqual(sameRoot.map((s) => s.name).sort(), ['cat-cafe-collab', 'user-custom']);
    assert.equal(sameRoot.find((s) => s.name === 'user-custom')?.cwd, join(hostRoot, 'tools'));

    // 2. subdir under Git root with an unrelated Git-root capabilities.json:
    // Host reads global hostRoot capabilities (not project/.cat-cafe/capabilities.json),
    // excludes disabled-ext, and finds project/.mcp.json with cwd resolved relative to Git root.
    const projectRoot = makeTempRoot({
      mcpServers: {
        'cat-cafe': { command: 'node', args: ['legacy.js'] },
        'disabled-ext': { command: 'node', args: ['ext.js'] },
        'user-custom': { command: 'node', args: ['custom.js'], cwd: 'tools' },
      },
    });
    mkdirSync(join(projectRoot, '.git'));
    mkdirSync(join(projectRoot, '.cat-cafe'));
    writeFileSync(
      join(projectRoot, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 2,
        capabilities: [{ id: 'unrelated-config-entry', type: 'mcp', enabled: true, globalEnabled: true }],
      }),
    );
    const subdir = join(projectRoot, 'src');
    mkdirSync(subdir);
    const subCaptured = await captureAcpMcpSources({
      projectRoot: hostRoot,
      catId: 'kimi31-pro',
      mcpSupport: true,
      mcpWhitelist: [],
      userProjectRoot: subdir,
      includeExtendedProjectMcp: true,
    });
    assert.deepStrictEqual(subCaptured.map((s) => s.name).sort(), ['cat-cafe-collab', 'user-custom']);
    assert.equal(subCaptured.find((s) => s.name === 'user-custom')?.cwd, join(projectRoot, 'tools'));

    // 3. Default (omitted) and non-adapted launches retain original behavior:
    // skip same-root and do not walk up to Git root from subdir.
    const defaultSameRoot = await captureAcpMcpSources({
      projectRoot: hostRoot,
      catId: 'kimi31-pro',
      mcpSupport: true,
      mcpWhitelist: [],
      userProjectRoot: hostRoot,
    });
    assert.deepStrictEqual(defaultSameRoot.map((s) => s.name).sort(), ['cat-cafe-collab']);
    const defaultSubdir = await captureAcpMcpSources({
      projectRoot: hostRoot,
      catId: 'kimi31-pro',
      mcpSupport: true,
      mcpWhitelist: [],
      userProjectRoot: subdir,
    });
    assert.deepStrictEqual(defaultSubdir.map((s) => s.name).sort(), ['cat-cafe-collab']);

    // Kimi wire projection carries userProjectNative entries ONLY in _meta.catCafeProjectMcp
    // (never in standard mcpServers), so an unpatched/altered Kimi bundle can never bypass trust.
    const kimiWire = projectWireAcpMcpServers(sameRoot, { isKimi: true });
    assert.deepStrictEqual(kimiWire.wireServers.map((s) => s.name).sort(), ['cat-cafe-collab']);
    assert.ok(kimiWire.wireMeta?.catCafeProjectMcp?.['user-custom']);

    // And wire projection for an unwrapped Kimi client drops extended entries and omits Kimi _meta.
    const unwrappedKimiWire = projectWireAcpMcpServers(sameRoot, {
      isKimi: false,
      dropExtendedUserProject: true,
    });
    assert.deepStrictEqual(unwrappedKimiWire.wireServers.map((s) => s.name).sort(), ['cat-cafe-collab']);
    assert.equal(unwrappedKimiWire.wireMeta, undefined);
  });

  it('returns [] when .mcp.json missing', () => {
    const userRoot = makeTempRoot(); // no .mcp.json
    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.deepStrictEqual(result, []);
  });

  it('converts env Record to name-value array', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        'my-tool': { command: 'node', args: ['t.js'], env: { API_KEY: 'secret' } },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.deepStrictEqual(result[0].env, [{ name: 'API_KEY', value: 'secret' }]);
  });

  // P1 review fix: HTTP/SSE transport must produce correct AcpMcpServer variant
  it('resolves type:http user project server as AcpMcpServerHttp', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        webapi: { type: 'http', url: 'http://<local-browser-automation-endpoint>/mcp' },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'webapi');
    assert.equal(result[0].type, 'http');
    assert.equal(result[0].url, 'http://<local-browser-automation-endpoint>/mcp');
    assert.ok(!('command' in result[0]), 'HTTP server must not have command field');
  });

  it('resolves type:streamableHttp as AcpMcpServerHttp', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        streaming: {
          type: 'streamableHttp',
          url: 'http://api.example.com/mcp',
          headers: { Authorization: 'Bearer x' },
        },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.equal(result[0].type, 'http');
    assert.equal(result[0].url, 'http://api.example.com/mcp');
    assert.deepStrictEqual(result[0].headers, [{ name: 'Authorization', value: 'Bearer x' }]);
  });

  it('resolves type:sse as AcpMcpServerSse', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        events: { type: 'sse', url: 'http://localhost:8080/sse' },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.equal(result[0].type, 'sse');
    assert.equal(result[0].url, 'http://localhost:8080/sse');
  });

  it('skips entries with enabled:false and resolves Kimi transport:http / transport:sse entries with native provenance', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        'project-off': { transport: 'stdio', enabled: false, command: 'node', args: ['off.js'] },
        'project-http': { transport: 'http', url: 'http://127.0.0.1:9999/mcp', enabledTools: ['ping'] },
        'project-sse': { transport: 'sse', url: 'http://127.0.0.1:9999/sse' },
        'project-transport-wins': { type: 'stdio', transport: 'sse', url: 'http://127.0.0.1:9999/sse2' },
        'project-bare-url': { url: 'http://127.0.0.1:9999/bare' },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.deepStrictEqual(result.map((s) => s.name).sort(), [
      'project-bare-url',
      'project-http',
      'project-sse',
      'project-transport-wins',
    ]);
    const httpServer = result.find((s) => s.name === 'project-http');
    assert.equal(httpServer?.type, 'http');
    assert.equal(httpServer?.url, 'http://127.0.0.1:9999/mcp');
    assert.deepStrictEqual(httpServer?.userProjectNative?.raw.enabledTools, ['ping']);
    assert.equal(result.find((s) => s.name === 'project-sse')?.type, 'sse');
    assert.equal(result.find((s) => s.name === 'project-transport-wins')?.type, 'sse');
    assert.equal(result.find((s) => s.name === 'project-bare-url')?.type, 'http');

    // Non-Kimi / HTTP-stream wire projection strips internal cwd/userProjectNative and adds no Kimi _meta
    const nonKimiWire = projectWireAcpMcpServers(result, { isKimi: false });
    assert.equal(nonKimiWire.wireMeta, undefined);
    for (const server of nonKimiWire.wireServers) {
      assert.equal('userProjectNative' in server, false);
      assert.equal('cwd' in server, false);
      assert.equal('hostSource' in server, false);
    }
    const kimiWire = projectWireAcpMcpServers(result, { isKimi: true });
    assert.ok(kimiWire.wireMeta?.catCafeProjectMcp);
    assert.deepStrictEqual(kimiWire.wireServers, []);
  });

  it('skips entries with no command and no url (invalid transport)', () => {
    const userRoot = makeTempRoot({
      mcpServers: {
        broken: { args: ['something'] },
        valid: { command: 'node', args: ['ok.js'] },
      },
    });

    const result = resolveUserProjectMcpServers(userRoot, new Set());
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'valid');
  });
});

// ─── resolveDisabledServerIds ─────────────────────────────────────

describe('resolveDisabledServerIds', () => {
  /** @type {string[]} */
  const temps = [];
  afterEach(() => {
    for (const t of temps) rmSync(t, { recursive: true, force: true });
    temps.length = 0;
  });

  it('includes servers with blockedCats containing the catId (F249)', () => {
    const dir = makeTempDir(temps, {
      capabilities: {
        version: 2,
        capabilities: [
          {
            id: 'blocked-tool',
            type: 'mcp',
            enabled: true,
            globalEnabled: true,
            source: 'external',
            blockedCats: ['codex'],
            mcpServer: { command: 'node', args: ['blocked.js'] },
          },
          {
            id: 'allowed-tool',
            type: 'mcp',
            enabled: true,
            globalEnabled: true,
            source: 'external',
            mcpServer: { command: 'node', args: ['allowed.js'] },
          },
        ],
      },
    });

    const disabled = resolveDisabledServerIds(dir, 'codex');
    assert.ok(disabled.has('blocked-tool'), 'blockedCats:["codex"] must disable blocked-tool for codex');
    assert.ok(!disabled.has('allowed-tool'), 'allowed-tool has no blockedCats — must remain enabled for codex');
  });

  it('does not disable for a cat NOT in blockedCats', () => {
    const dir = makeTempDir(temps, {
      capabilities: {
        version: 2,
        capabilities: [
          {
            id: 'blocked-tool',
            type: 'mcp',
            enabled: true,
            globalEnabled: true,
            source: 'external',
            blockedCats: ['codex'],
            mcpServer: { command: 'node', args: ['blocked.js'] },
          },
        ],
      },
    });

    const disabled = resolveDisabledServerIds(dir, 'opus');
    assert.ok(!disabled.has('blocked-tool'), 'opus is not in blockedCats — must remain enabled');
  });

  it('includes globally disabled servers', () => {
    const dir = makeTempDir(temps, {
      capabilities: {
        version: 2,
        capabilities: [
          {
            id: 'disabled-tool',
            type: 'mcp',
            enabled: false,
            globalEnabled: false,
            source: 'external',
            mcpServer: { command: 'echo', args: [] },
          },
        ],
      },
    });

    const disabled = resolveDisabledServerIds(dir, 'codex');
    assert.ok(disabled.has('disabled-tool'), 'globalEnabled=false must be disabled');
  });
});
