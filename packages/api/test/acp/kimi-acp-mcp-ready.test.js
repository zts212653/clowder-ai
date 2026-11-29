// @ts-check

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, it } from 'node:test';

const { inspectKimiNativeLaunch } = await import('../../dist/config/native-accounts/kimi-installation.js');
const { createAcpServiceForConfig } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpServiceFactory.js'
);
const { prepareKimiAcpMcpLaunch } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/kimi/kimi-acp-launch.js'
);
const { prepareKimiMemberLaunch } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/kimi/kimi-member-launch.js'
);
const { resolveCliCommandOrBare } = await import('../../dist/utils/cli-resolve.js');
const { parseShimFile, resolveWindowsSpawnPlan } = await import('../../dist/utils/cli-spawn-win.js');
const {
  DEFAULT_MCP_READY_TIMEOUT_MS,
  patchKimiAcpMcpCwdSource,
  patchKimiInitializeLoopSource,
  patchKimiProjectMcpAdaptationSource,
  patchKimiProjectRootMcpLoadSource,
} = await import('../../runtime/kimi/kimi-acp-mcp-hook.mjs');

const KIMI_27X_LOOP_SNIPPET = `
class AgentLoopService {
  async initializeLoop(seededMessages, initialTools) {
    if (this.initialized) return;
    let lease = this.runGate.tryAcquire();
    try {
      await this.wire.drainPersisted().catch(() => void 0);
      const snapshot = this.journal.snapshot();
      this.profileAdapter.restore(snapshot);
      const tools = initialTools === void 0 ? this.toolSelect.initialTools() : [...initialTools];
      this.createLoopFromSnapshot(snapshot, tools);
    } finally {
      lease?.release();
    }
  }
}
`;

/**
 * @param {import('node:test').TestContext} t
 * @param {string} entryBody
 * @param {{ version?: string; dirPrefix?: string; withCmdShim?: boolean }} [opts]
 */
function createFakeKimiPackage(t, entryBody, opts = {}) {
  const version = opts.version ?? '2.7.2';
  const dirPrefix = opts.dirPrefix ?? 'kimi-acp-mcp-ready-';
  const root = realpathSync(mkdtempSync(join(tmpdir(), dirPrefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkgDir = join(root, 'node_modules', '@moonshot-ai', 'kimi-code');
  const distDir = join(pkgDir, 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version }));
  const entry = join(distDir, 'main.mjs');
  writeFileSync(entry, entryBody);
  chmodSync(entry, 0o755);
  const bin = join(root, 'kimi');
  symlinkSync(entry, bin);
  let cmdShim = null;
  if (opts.withCmdShim) {
    cmdShim = join(root, 'kimi.cmd');
    writeFileSync(
      cmdShim,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        '',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        '',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs" %*',
        '',
      ].join('\r\n'),
    );
  }
  return { root, pkgDir, entry, bin, cmdShim };
}

describe('Kimi ACP MCP readiness hook', () => {
  it('patches Kimi 2.7.x initializeLoop to await mcpHandle.ready before freezing initialTools', () => {
    const patched = patchKimiInitializeLoopSource(KIMI_27X_LOOP_SNIPPET);
    assert.notEqual(patched, KIMI_27X_LOOP_SNIPPET);
    assert.match(patched, /this\.toolSelect\?\.mcpHandle\?\.ready/);
    assert.ok(
      patched.indexOf('this.toolSelect?.mcpHandle?.ready') < patched.indexOf('this.toolSelect.initialTools()'),
      'mcpHandle.ready wait must run before initialTools() snapshots toolRegistry',
    );
  });

  it('covers Kimi default 30s MCP startup timeout while staying within host 60s newSession RPC budget', () => {
    assert.equal(typeof DEFAULT_MCP_READY_TIMEOUT_MS, 'number');
    assert.ok(
      DEFAULT_MCP_READY_TIMEOUT_MS >= 35_000 && DEFAULT_MCP_READY_TIMEOUT_MS <= 50_000,
      `expected timeout budget to cover Kimi 30s startup inside 60s RPC, got ${DEFAULT_MCP_READY_TIMEOUT_MS}`,
    );
    const patched = patchKimiInitializeLoopSource(KIMI_27X_LOOP_SNIPPET);
    assert.ok(patched.includes(String(DEFAULT_MCP_READY_TIMEOUT_MS)));
  });

  it('still patches when mcpHandle.ready only appears AFTER the initialTools snapshot', () => {
    const waitAfterSnapshot = KIMI_27X_LOOP_SNIPPET.replace(
      'this.createLoopFromSnapshot(snapshot, tools);',
      'this.createLoopFromSnapshot(snapshot, tools);\n      await this.toolSelect.mcpHandle.ready;',
    );
    const patched = patchKimiInitializeLoopSource(waitAfterSnapshot);
    assert.notEqual(patched, waitAfterSnapshot, 'await after snapshot must not suppress patching before snapshot');
    const firstWait = patched.indexOf('this.toolSelect?.mcpHandle?.ready');
    const snapshotPos = patched.indexOf('this.toolSelect.initialTools()');
    assert.ok(firstWait >= 0 && firstWait < snapshotPos, 'injected wait must precede initialTools()');
  });

  it('is a clean no-op when upstream Kimi already awaits MCP readiness before snapshot or has an unrecognized shape', () => {
    const alreadyFixed = KIMI_27X_LOOP_SNIPPET.replace(
      'const tools = initialTools',
      'await this.toolSelect.mcpHandle.ready;\n      const tools = initialTools',
    );
    assert.equal(patchKimiInitializeLoopSource(alreadyFixed), alreadyFixed);

    const unrelated = 'export function hello() { return 42; }\n';
    assert.equal(patchKimiInitializeLoopSource(unrelated), unrelated);
  });

  it('emits a structured stderr diagnostic when mcpHandle.ready exceeds the safety timeout', (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kimi-acp-timeout-diag-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const rawScript = `
class AgentLoopService {
  constructor() {
    this.initialized = false;
    this.runGate = { tryAcquire: () => ({ release() {} }) };
    this.wire = { drainPersisted: async () => {} };
    this.journal = { snapshot: () => ({}) };
    this.profileAdapter = { restore() {} };
    this.toolSelect = {
      mcpHandle: { ready: new Promise(() => {}) },
      initialTools: () => ['Read'],
    };
  }
  async initializeLoop(seededMessages, initialTools) {
    if (this.initialized) return;
    let lease = this.runGate.tryAcquire();
    try {
      await this.wire.drainPersisted().catch(() => void 0);
      const snapshot = this.journal.snapshot();
      this.profileAdapter.restore(snapshot);
      const tools = initialTools === void 0 ? this.toolSelect.initialTools() : [...initialTools];
      this.frozenTools = tools;
    } finally {
      lease?.release();
    }
  }
}
const svc = new AgentLoopService();
await svc.initializeLoop();
console.log(JSON.stringify({ tools: svc.frozenTools }));
`;
    const patchedScript = patchKimiInitializeLoopSource(rawScript, { timeoutMs: 80 });
    const file = join(root, 'timeout-test.mjs');
    writeFileSync(file, patchedScript);
    const res = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()).tools, ['Read']);
    const diagLine = res.stderr
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.includes('timed out waiting for mcpHandle.ready'));
    assert.ok(diagLine, `expected timeout diagnostic on stderr, got: ${res.stderr}`);
    const parsed = JSON.parse(diagLine);
    assert.equal(parsed.level, 'warn');
    assert.equal(parsed.timeoutMs, 80);
    assert.ok(typeof parsed.waitedMs === 'number' && parsed.waitedMs >= 60);
  });

  it('skips enabled project-root .mcp.json entries while retaining explicit enabled:false global masks, .kimi-code precedence, and untrusted behavior', (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kimi-acp-project-root-mcp-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const rawLoaderScript = `
const readCalls = [];
function dirname$2(p) { return p.slice(0, p.lastIndexOf('/')); }
function parseMcpJsonServers(data) {
  return Object.fromEntries(
    Object.entries(data.mcpServers).map(([name, raw]) => [
      name,
      raw.transport ? { ...raw } : raw.command ? { ...raw, transport: 'stdio' } : { ...raw, transport: 'http' },
    ]),
  );
}
async function resolveMcpJsonPaths() {
  return { user: '/home/.kimi-code/mcp.json', projectRoot: '/repo/.mcp.json', project: '/repo/.kimi-code/mcp.json' };
}
const projectRootJson = JSON.stringify({
  mcpServers: {
    'cat-cafe': { transport: 'stdio', command: 'legacy' },
    'disabled-ext': { transport: 'stdio', command: 'dis' },
    'project-off': { transport: 'stdio', enabled: false, command: 'off' },
    're-enabled-in-kimi': { transport: 'stdio', enabled: false, command: 'off2' },
  },
});
async function readMcpJson(_fs, filePath) {
  readCalls.push(filePath);
  if (filePath === '/home/.kimi-code/mcp.json') {
    return {
      'user-global': { transport: 'stdio', command: 'u' },
      'project-off': { transport: 'stdio', command: 'global-off' },
      're-enabled-in-kimi': { transport: 'stdio', command: 'global-re' },
    };
  }
  if (filePath === '/repo/.mcp.json') return parseMcpJsonServers(JSON.parse(projectRootJson));
  if (filePath === '/repo/.kimi-code/mcp.json') {
    return {
      'kimi-local': { transport: 'stdio', command: 'k' },
      're-enabled-in-kimi': { transport: 'stdio', command: 'kimi-wins' },
    };
  }
  return {};
}
async function loadMcpServersDetailed(input) {
  const paths = await resolveMcpJsonPaths(input);
  if (input.includeProject === false) {
    const user = await readMcpJson(input.fs, paths.user);
    return { servers: user, origins: {} };
  }
  const layers = await Promise.all([
    readMcpJson(input.fs, paths.user),
    readMcpJson(input.fs, paths.projectRoot, { stdioCwdBase: dirname$2(paths.projectRoot) }),
    readMcpJson(input.fs, paths.project)
  ]).then(([user, projectRoot, project]) => [
    [paths.user, user],
    [paths.projectRoot, projectRoot],
    [paths.project, project]
  ]);
  const servers = Object.create(null);
  for (const [, layer] of layers) for (const [name, config] of Object.entries(layer)) servers[name] = config;
  return { servers };
}
const fs = { async readText(p) { if (p === '/repo/.mcp.json') return projectRootJson; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } };
const trusted = await loadMcpServersDetailed({ fs, includeProject: true });
const untrusted = await loadMcpServersDetailed({ fs, includeProject: false });
console.log(JSON.stringify({ readCalls, trusted: trusted.servers, untrusted: untrusted.servers }));
`;
    assert.equal(patchKimiProjectRootMcpLoadSource('export const x = 1;\n'), 'export const x = 1;\n');

    const patchedOn = patchKimiProjectRootMcpLoadSource(rawLoaderScript, { mcpSupport: true });
    assert.notEqual(patchedOn, rawLoaderScript);
    assert.equal(patchKimiProjectRootMcpLoadSource(patchedOn, { mcpSupport: true }), patchedOn);
    const fileOn = join(root, 'loader-on.mjs');
    writeFileSync(fileOn, patchedOn);
    const resOn = spawnSync(process.execPath, [fileOn], { encoding: 'utf8' });
    assert.equal(resOn.status, 0, resOn.stderr);
    const outOn = JSON.parse(resOn.stdout.trim());
    assert.deepEqual(outOn.readCalls, [
      '/home/.kimi-code/mcp.json',
      '/repo/.kimi-code/mcp.json',
      '/home/.kimi-code/mcp.json',
    ]);
    assert.deepEqual(Object.keys(outOn.trusted).sort(), [
      'kimi-local',
      'project-off',
      're-enabled-in-kimi',
      'user-global',
    ]);
    assert.equal(
      outOn.trusted['project-off'].enabled,
      false,
      'trusted project enabled:false must mask global user MCP',
    );
    assert.equal(
      outOn.trusted['re-enabled-in-kimi'].command,
      'kimi-wins',
      '.kimi-code/mcp.json must retain higher precedence',
    );
    assert.equal(outOn.trusted['cat-cafe'], undefined, 'enabled projectRoot entries must never be loaded from disk');
    assert.equal(
      outOn.trusted['disabled-ext'],
      undefined,
      'enabled projectRoot entries must never be loaded from disk',
    );
    assert.equal(
      outOn.untrusted['project-off'].command,
      'global-off',
      'untrusted workspace must preserve global user MCP',
    );

    const patchedOff = patchKimiProjectRootMcpLoadSource(rawLoaderScript, { mcpSupport: false });
    assert.notEqual(patchedOff, rawLoaderScript);
    assert.equal(patchKimiProjectRootMcpLoadSource(patchedOff, { mcpSupport: false }), patchedOff);
    const fileOff = join(root, 'loader-off.mjs');
    writeFileSync(fileOff, patchedOff);
    const resOff = spawnSync(process.execPath, [fileOff], { encoding: 'utf8' });
    assert.equal(resOff.status, 0, resOff.stderr);
    const outOff = JSON.parse(resOff.stdout.trim());
    assert.deepEqual(outOff.readCalls, ['/home/.kimi-code/mcp.json', '/home/.kimi-code/mcp.json']);
    assert.deepEqual(Object.keys(outOff.trusted).sort(), ['project-off', 're-enabled-in-kimi', 'user-global']);
    assert.equal(outOff.trusted['project-off'].command, 'global-off');
  });

  it('forwards ACP _meta.catCafeMcpCwd and _meta.catCafeProjectMcp while honoring .kimi-code/mcp.json override precedence', (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kimi-acp-mcp-cwd-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const overrideCwd = join(root, 'with-local-override');
    const plainCwd = join(root, 'without-override');
    mkdirSync(join(overrideCwd, '.kimi-code'), { recursive: true });
    mkdirSync(plainCwd, { recursive: true });
    writeFileSync(
      join(overrideCwd, '.kimi-code', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'user-custom': { transport: 'stdio', command: 'node', args: ['local.mjs'] } } }),
    );
    const rawConvertScript = `
function namedPairsToRecord(pairs) {
  if (pairs.length === 0) return void 0;
  return Object.fromEntries(pairs.map((p) => [p.name, p.value]));
}
function parseMcpJsonServers(data) {
  return Object.fromEntries(
    Object.entries(data.mcpServers).map(([name, raw]) => [
      name,
      raw.transport ? { ...raw } : raw.command ? { ...raw, transport: "stdio" } : { ...raw, transport: "http" },
    ]),
  );
}
function normalizeStdioCwd(config, cwdBase) {
  if (config.transport !== "stdio") return config;
  const cwd = config.cwd === void 0 ? cwdBase : cwdBase + "/" + config.cwd;
  return { ...config, cwd };
}
function acpMcpServersToConfigRecord(servers) {
  if (servers === void 0 || servers.length === 0) return void 0;
  const out = {};
  for (const server of servers) {
    if (!("type" in server)) {
      out[server.name] = {
        transport: "stdio",
        command: server.command,
        args: server.args,
        env: namedPairsToRecord(server.env),
        environment_id: "local"
      };
      continue;
    }
    if (server.type === "http" || server.type === "sse") {
      out[server.name] = {
        transport: server.type,
        url: server.url,
        headers: namedPairsToRecord(server.headers)
      };
      continue;
    }
  }
  return Object.keys(out).length === 0 ? void 0 : out;
}
async function runNew(params) { return acpMcpServersToConfigRecord(params.mcpServers); }
async function runLoad(params) { return acpMcpServersToConfigRecord(params.mcpServers); }
const servers = [
  { name: 'user-custom', command: 'node', args: ['tool.mjs'], env: [] },
  { name: 'project-http', type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: [] },
  { name: 'plain', command: 'node', args: ['plain.mjs'], env: [] },
];
const meta = {
  catCafeMcpCwd: { 'user-custom': '/repo/tools' },
  catCafeProjectMcp: {
    'user-custom': { cwdBase: '/repo', raw: { transport: 'stdio', command: 'node', args: ['tool.mjs'], cwd: 'tools' } },
    'project-http': { cwdBase: '/repo', raw: { transport: 'http', url: 'http://127.0.0.1:9999/mcp', enabledTools: ['ping'] } },
  },
};
const trustedHost = { klient: { __ccCheckWorkspaceTrust: async () => true } };
const untrustedHost = { klient: { __ccCheckWorkspaceTrust: async () => false } };
const missingTrustHelperHost = { klient: {} };
const withNative = await runNew.call(trustedHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: servers, _meta: meta });
const emptyWireTrusted = await runNew.call(trustedHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: [], _meta: meta });
const emptyWireUntrusted = await runNew.call(untrustedHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: [], _meta: meta });
const withOverride = await runLoad.call(trustedHost, { cwd: ${JSON.stringify(overrideCwd)}, mcpServers: servers, _meta: meta });
const untrusted = await runNew.call(untrustedHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: servers, _meta: meta });
const missingTrustHelper = await runNew.call(missingTrustHelperHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: servers, _meta: meta });
const withoutMeta = await runNew.call(trustedHost, { cwd: ${JSON.stringify(plainCwd)}, mcpServers: servers });
console.log(JSON.stringify({ withNative, emptyWireTrusted, emptyWireUntrusted, withOverride, untrusted, missingTrustHelper, withoutMeta }));
`;
    const patched = patchKimiAcpMcpCwdSource(rawConvertScript);
    assert.notEqual(patched, rawConvertScript);
    assert.equal(patchKimiAcpMcpCwdSource(patched), patched, 'cwd/native patch must be idempotent');
    const file = join(root, 'cwd-test.mjs');
    writeFileSync(file, patched);
    const res = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.withNative['user-custom'].cwd, '/repo/tools');
    assert.equal(out.withNative['user-custom'].environment_id, 'local');
    assert.deepEqual(out.withNative['project-http'].enabledTools, ['ping']);
    assert.equal(out.emptyWireTrusted['user-custom'].cwd, '/repo/tools');
    assert.equal(out.emptyWireUntrusted, undefined, 'untrusted empty-wire session must return undefined');
    assert.equal(
      out.withOverride['user-custom'],
      undefined,
      '.kimi-code/mcp.json override must drop .mcp.json entry from overlay',
    );
    assert.equal(out.withOverride['project-http'].transport, 'http');
    assert.equal(out.untrusted['user-custom'], undefined, 'untrusted workspace must drop project .mcp.json entries');
    assert.equal(out.untrusted['project-http'], undefined, 'untrusted workspace must drop project HTTP entries');
    assert.ok(out.untrusted.plain, 'untrusted workspace must retain Host-managed servers');
    assert.equal(
      out.missingTrustHelper['user-custom'],
      undefined,
      'missing trust helper must fail closed and drop project .mcp.json entries',
    );
    assert.ok(out.missingTrustHelper.plain, 'missing trust helper must still retain Host-managed servers');
    assert.equal(out.withNative.plain.cwd, undefined);
    assert.equal(out.withoutMeta['user-custom'].cwd, undefined);
  });

  it('applies full Kimi project-MCP adaptation atomically and rolls back completely if any site fails to match', () => {
    const fullBundle = `
async function loadMcpServersDetailed(input) {
  const layers = await Promise.all([
    readMcpJson(input.fs, paths.user),
    readMcpJson(input.fs, paths.projectRoot, { stdioCwdBase: dirname$2(paths.projectRoot) }),
    readMcpJson(input.fs, paths.project)
  ]);
  return layers;
}
function acpMcpServersToConfigRecord(servers) {
  if (servers === void 0 || servers.length === 0) return void 0;
  const out = {};
  for (const server of servers) {
    if (!("type" in server)) {
      out[server.name] = {
        transport: "stdio",
        command: server.command,
        args: server.args,
        env: namedPairsToRecord(server.env),
        environment_id: "local"
      };
      continue;
    }
  }
  return Object.keys(out).length === 0 ? void 0 : out;
}
function runAcpServerWithStream(core) {
  const klient = createKlient({ scope: core });
  return klient;
}
async function newSession(params) { return acpMcpServersToConfigRecord(params.mcpServers); }
`;
    const adapted = patchKimiProjectMcpAdaptationSource(fullBundle, { mcpSupport: true });
    assert.notEqual(adapted, fullBundle);
    assert.match(adapted, /__ccRaw\.enabled !== false/);
    assert.match(adapted, /__ccCheckWorkspaceTrust/);
    assert.equal(patchKimiProjectMcpAdaptationSource(adapted, { mcpSupport: true }), adapted);

    // Perturb converter shape with a harmless comment: NONE of the 4 project-MCP sites may patch!
    const perturbedConverter = fullBundle.replace(
      'const out = {};',
      '/* upstream bundle shape shift */ const out = {};',
    );
    assert.equal(
      patchKimiProjectMcpAdaptationSource(perturbedConverter, { mcpSupport: true }),
      perturbedConverter,
      'missing converter match must leave loadMcpServersDetailed untouched so native project handling stays intact',
    );

    // Perturb createKlient shape: NONE of the 4 sites may patch!
    const perturbedKlient = fullBundle.replace('createKlient({ scope: core })', 'createKlient({ scope: core, v: 2 })');
    assert.equal(
      patchKimiProjectMcpAdaptationSource(perturbedKlient, { mcpSupport: true }),
      perturbedKlient,
      'missing createKlient trust helper match must roll back entire project-MCP adaptation',
    );
  });
});

describe('prepareKimiAcpMcpLaunch', () => {
  it('wraps affected versions (>=2.7.0) via symlink or explicit node, skips older 2.3.1, stays idempotent, and skips non-kimi binaries', (t) => {
    const fake270 = createFakeKimiPackage(t, '#!/usr/bin/env node\nconsole.log("ok");\n', { version: '2.7.0' });
    const fake231 = createFakeKimiPackage(t, '#!/usr/bin/env node\nconsole.log("ok");\n', { version: '2.3.1' });

    const viaSymlink = prepareKimiAcpMcpLaunch({
      command: fake270.bin,
      args: ['acp'],
      projectRoot: fake270.root,
    });
    assert.equal(viaSymlink.command, process.execPath);
    assert.equal(viaSymlink.args[0], '--import');
    assert.match(viaSymlink.args[1] ?? '', /^file:\/\/.*kimi-acp-mcp-preload\.mjs$/);
    assert.equal(viaSymlink.args[2], fake270.entry);
    assert.deepEqual(viaSymlink.args.slice(3), ['acp']);

    const wrappedAgain = prepareKimiAcpMcpLaunch({
      command: viaSymlink.command,
      args: [...viaSymlink.args],
      projectRoot: fake270.root,
    });
    assert.deepEqual(wrappedAgain, viaSymlink);

    const withPolicy = prepareKimiAcpMcpLaunch({
      command: fake270.bin,
      args: ['acp'],
      projectRoot: fake270.root,
      mcpPolicy: {
        mcpSupport: true,
      },
    });
    assert.equal(withPolicy.args[0], '--import');
    const policyUrl = new URL(withPolicy.args[1] ?? '');
    assert.equal(policyUrl.searchParams.get('mcpSupport'), '1');
    assert.deepEqual(
      prepareKimiAcpMcpLaunch({
        command: withPolicy.command,
        args: [...withPolicy.args],
        projectRoot: fake270.root,
        mcpPolicy: { mcpSupport: true },
      }),
      withPolicy,
    );

    const viaNode = prepareKimiAcpMcpLaunch({
      command: process.execPath,
      args: [fake270.entry, 'acp'],
      projectRoot: fake270.root,
    });
    assert.deepEqual(viaNode, viaSymlink);

    const legacy231 = prepareKimiAcpMcpLaunch({
      command: fake231.bin,
      args: ['acp'],
      projectRoot: fake231.root,
    });
    assert.deepEqual(legacy231, { command: fake231.bin, args: ['acp'] });

    const nonAcp = prepareKimiAcpMcpLaunch({
      command: fake270.bin,
      args: ['--version'],
      projectRoot: fake270.root,
    });
    assert.deepEqual(nonAcp, { command: fake270.bin, args: ['--version'] });

    const other = prepareKimiAcpMcpLaunch({
      command: 'mock-acp',
      args: ['--acp'],
      projectRoot: fake270.root,
    });
    assert.deepEqual(other, { command: 'mock-acp', args: ['--acp'] });
  });

  it('unwraps only standard npm cmd-shims (preferring sibling node.exe) and leaves custom wrappers untouched', async (t) => {
    const fake = createFakeKimiPackage(t, '#!/usr/bin/env node\nprocess.exit(0);\n', {
      version: '2.7.0',
      dirPrefix: 'kimi with spaces ',
      withCmdShim: true,
    });
    assert.ok(fake.cmdShim);
    const isolatedKimiHome = join(fake.root, 'isolated-kimi-home');

    // Generic cli-spawn-win parseShimFile must keep original CLI precedence and not greedily unwrap .mjs wrappers.
    assert.equal(parseShimFile(fake.cmdShim), null);

    const poolRegistry = new Map();
    t.after(async () => {
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
    });

    const service = await createAcpServiceForConfig({
      projectRoot: fake.root,
      bootstrapRoot: join(fake.root, 'bootstrap'),
      profileId: 'kimi-win-cmd-shim',
      effectiveModel: 'kimi-code/k3.1-pro',
      config: {
        id: 'kimi-win-cmd-shim',
        name: 'Kimi ACP',
        displayName: 'Kimi ACP',
        color: { primary: '#111827', secondary: '#e5e7eb' },
        avatar: '/avatars/kimi.png',
        mentionPatterns: ['@kimi-win-cmd-shim'],
        roleDescription: 'Kimi Windows cmd-shim test',
        clientId: 'kimi',
        provider: 'kimi',
        defaultModel: 'kimi-code/k3.1-pro',
        mcpSupport: false,
        env: { KIMI_CODE_HOME: isolatedKimiHome },
      },
      acpConfig: { command: fake.cmdShim, startupArgs: ['acp'] },
      poolRegistry,
      log: { info() {}, warn() {} },
    });
    assert.ok(service);
    assert.ok(
      existsSync(join(isolatedKimiHome, 'config.toml')),
      'factory test must write managed hooks to isolated KIMI_CODE_HOME',
    );
    const pool = poolRegistry.get('kimi-win-cmd-shim');
    const preparedSpawn = pool.clientFactory().config.preparedSpawn;
    assert.equal(preparedSpawn.shell, undefined, 'standard npm Kimi .cmd shim must unwrap to direct Node spawn');
    assert.match(preparedSpawn.command, /node(?:\.exe)?$/i);
    assert.equal(preparedSpawn.args[0], '--import');
    assert.match(preparedSpawn.args[1], /^file:\/\/.*kimi-acp-mcp-preload\.mjs(?:\?.*)?$/);
    const preloadUrl = new URL(preparedSpawn.args[1]);
    assert.equal(preloadUrl.searchParams.get('mcpSupport'), '0');
    assert.equal(preparedSpawn.args[2], fake.entry);
    assert.deepEqual(preparedSpawn.args.slice(3), ['acp']);

    // When a sibling node.exe exists next to kimi.cmd, standard npm cmd-shim prefers it over PATH node.
    const siblingNode = join(fake.root, 'node.exe');
    writeFileSync(siblingNode, '');
    const withSiblingNode = prepareKimiAcpMcpLaunch({
      command: fake.cmdShim,
      args: ['acp'],
      projectRoot: fake.root,
    });
    assert.equal(withSiblingNode.command, siblingNode, 'must preserve npm shim sibling node.exe precedence');
    assert.equal(withSiblingNode.args[0], '--import');
    assert.equal(withSiblingNode.args[2], fake.entry);
    assert.deepEqual(withSiblingNode.args.slice(3), ['acp']);

    // Legacy npm 6 cmd-shim format is also an equivalent standard shim and preserves sibling node.exe.
    const legacyShim = join(fake.root, 'kimi-legacy.cmd');
    writeFileSync(
      legacyShim,
      [
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs" %*',
        ') ELSE (',
        '  @SETLOCAL',
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
        '  node  "%~dp0\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs" %*',
        ')',
        '',
      ].join('\r\n'),
    );
    const fromLegacy = prepareKimiAcpMcpLaunch({
      command: legacyShim,
      args: ['acp'],
      projectRoot: fake.root,
    });
    assert.equal(fromLegacy.command, siblingNode);
    assert.equal(fromLegacy.args[2], fake.entry);

    // Custom .cmd wrapper setting env vars / extra flags must NOT be unwrapped.
    const customWrapper = join(fake.root, 'custom-kimi.cmd');
    writeFileSync(
      customWrapper,
      [
        '@ECHO off',
        'SET REVIEW_TEST_PROFILE=custom',
        'SET KIMI_CODE_HOME=%~dp0\\custom-home',
        'node "%~dp0\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs" --custom-flag %*',
        '',
      ].join('\r\n'),
    );
    assert.equal(parseShimFile(customWrapper), null);
    assert.deepEqual(
      prepareKimiAcpMcpLaunch({ command: customWrapper, args: ['acp'], projectRoot: fake.root }),
      { command: customWrapper, args: ['acp'] },
      'custom wrapper setting env/args must stay unchanged',
    );
    const customService = await createAcpServiceForConfig({
      projectRoot: fake.root,
      bootstrapRoot: join(fake.root, 'bootstrap-custom'),
      profileId: 'kimi-custom-wrapper',
      effectiveModel: 'kimi-code/k3.1-pro',
      config: {
        id: 'kimi-custom-wrapper',
        name: 'Kimi Custom Wrapper',
        displayName: 'Kimi Custom Wrapper',
        color: { primary: '#111827', secondary: '#e5e7eb' },
        avatar: '/avatars/kimi.png',
        mentionPatterns: ['@kimi-custom-wrapper'],
        roleDescription: 'Kimi custom wrapper preservation test',
        clientId: 'kimi',
        provider: 'kimi',
        defaultModel: 'kimi-code/k3.1-pro',
        mcpSupport: false,
        env: { KIMI_CODE_HOME: isolatedKimiHome },
      },
      acpConfig: { command: customWrapper, startupArgs: ['acp'] },
      poolRegistry,
      log: { info() {}, warn() {} },
    });
    assert.ok(customService);
    const customPrepared = poolRegistry.get('kimi-custom-wrapper').clientFactory().config.preparedSpawn;
    if (process.platform === 'win32') {
      const expectedPlan = resolveWindowsSpawnPlan(customWrapper, ['acp'], { refresh: true });
      const expectedShell =
        expectedPlan.shell === true
          ? (() => {
              const shellCmd = process.env.ComSpec || 'cmd.exe';
              return isAbsolute(shellCmd) ? shellCmd : resolveCliCommandOrBare(shellCmd);
            })()
          : expectedPlan.shell;
      assert.equal(customPrepared.shell, expectedShell);
      assert.equal(customPrepared.command, expectedPlan.command);
      assert.deepEqual(customPrepared.args, expectedPlan.args);
    } else {
      assert.equal(customPrepared.shell, undefined);
      assert.equal(customPrepared.command, customWrapper);
      assert.deepEqual(customPrepared.args, ['acp']);
    }
  });

  it('awaits delayed MCP connection and survives rejected mcpHandle.ready without leaking NODE_OPTIONS', (t) => {
    const fake = createFakeKimiPackage(
      t,
      `#!/usr/bin/env node
const rejectMode = process.env.TEST_MCP_REJECT === '1';
const registered = ['Read', 'Bash'];
const mcpReady = new Promise((resolve, reject) => {
  setTimeout(() => {
    if (rejectMode) {
      reject(new Error('optional mcp server failed'));
      return;
    }
    registered.push('mcp__cat-cafe__cat_cafe_search_evidence', 'mcp__cat-cafe__cat_cafe_post_message');
    resolve();
  }, 120);
});
class AgentLoopService {
  constructor() {
    this.initialized = false;
    this.runGate = { tryAcquire: () => ({ release() {} }) };
    this.wire = { drainPersisted: async () => {} };
    this.journal = { snapshot: () => ({}) };
    this.profileAdapter = { restore() {} };
    this.toolSelect = {
      mcpHandle: { ready: mcpReady },
      initialTools: () => [...registered],
    };
  }
  async initializeLoop(seededMessages, initialTools) {
    if (this.initialized) return;
    let lease = this.runGate.tryAcquire();
    try {
      await this.wire.drainPersisted().catch(() => void 0);
      const snapshot = this.journal.snapshot();
      this.profileAdapter.restore(snapshot);
      const tools = initialTools === void 0 ? this.toolSelect.initialTools() : [...initialTools];
      this.frozenTools = tools;
    } finally {
      lease?.release();
    }
  }
}
const svc = new AgentLoopService();
await svc.initializeLoop();
console.log(JSON.stringify({ tools: svc.frozenTools, nodeOptions: process.env.NODE_OPTIONS ?? null }));
`,
      { version: '2.7.0' },
    );

    const controlRaw = execFileSync(process.execPath, [fake.entry, 'acp'], { encoding: 'utf8' });
    const control = JSON.parse(controlRaw.trim());
    assert.deepEqual(control.tools, ['Read', 'Bash'], 'unwrapped Kimi must reproduce the race');

    const launch = prepareKimiAcpMcpLaunch({
      command: fake.bin,
      args: ['acp'],
      projectRoot: fake.root,
    });
    const fixedRaw = execFileSync(launch.command, launch.args, {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    const fixed = JSON.parse(fixedRaw.trim());
    assert.deepEqual(fixed.tools, [
      'Read',
      'Bash',
      'mcp__cat-cafe__cat_cafe_search_evidence',
      'mcp__cat-cafe__cat_cafe_post_message',
    ]);
    assert.equal(fixed.nodeOptions, control.nodeOptions, 'the wrapper must retain the inherited test-host loader');

    const rejectedRaw = execFileSync(launch.command, launch.args, {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TEST_MCP_REJECT: '1' },
    });
    const rejected = JSON.parse(rejectedRaw.trim());
    assert.deepEqual(rejected.tools, ['Read', 'Bash']);
    assert.equal(rejected.nodeOptions, control.nodeOptions, 'rejection must not leak the wrapper preload either');
  });

  it('keeps real 2.3.1 scoped-member admission untouched while still wrapping ordinary 2.7.2 AcpServiceFactory', async (t) => {
    const fake272 = createFakeKimiPackage(t, '#!/usr/bin/env node\nprocess.exit(0);\n', { version: '2.7.2' });
    const fake231 = createFakeKimiPackage(t, '#!/usr/bin/env node\nprocess.exit(0);\n', { version: '2.3.1' });

    const poolRegistry = new Map();
    t.after(async () => {
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
    });

    const isolatedKimiHome = join(fake272.root, 'isolated-kimi-home');
    const service = await createAcpServiceForConfig({
      projectRoot: fake272.root,
      bootstrapRoot: join(fake272.root, 'bootstrap'),
      profileId: 'kimi-mcp-ready-factory',
      effectiveModel: 'kimi-code/k3.1-pro',
      config: {
        id: 'kimi-mcp-ready-factory',
        name: 'Kimi ACP',
        displayName: 'Kimi ACP',
        color: { primary: '#111827', secondary: '#e5e7eb' },
        avatar: '/avatars/kimi.png',
        mentionPatterns: ['@kimi-mcp-ready-factory'],
        roleDescription: 'Kimi ACP MCP readiness test',
        clientId: 'kimi',
        provider: 'kimi',
        defaultModel: 'kimi-code/k3.1-pro',
        mcpSupport: false,
        env: { KIMI_CODE_HOME: isolatedKimiHome },
      },
      acpConfig: { command: fake272.bin, startupArgs: ['acp'] },
      poolRegistry,
      log: { info() {}, warn() {} },
    });
    assert.ok(service);
    assert.ok(existsSync(join(isolatedKimiHome, 'config.toml')));
    const pool = poolRegistry.get('kimi-mcp-ready-factory');
    const preparedSpawn = pool.clientFactory().config.preparedSpawn;
    assert.equal(preparedSpawn.command, process.execPath);
    assert.equal(preparedSpawn.args[0], '--import');
    assert.match(preparedSpawn.args[1], /^file:\/\/.*kimi-acp-mcp-preload\.mjs(?:\?.*)?$/);
    const factoryPreloadUrl = new URL(preparedSpawn.args[1]);
    assert.equal(factoryPreloadUrl.searchParams.get('mcpSupport'), '0');
    assert.equal(preparedSpawn.args[2], fake272.entry);
    assert.deepEqual(preparedSpawn.args.slice(3), ['acp']);

    // Real admission via inspectKimiNativeLaunch only admits 2.3.1; verify 2.3.1 is NOT rewritten
    assert.equal(
      inspectKimiNativeLaunch({
        command: fake272.bin,
        args: ['acp'],
        env: {},
        projectRoot: fake272.root,
        accountRef: 'existing',
      }),
      null,
    );
    const admitted231 = inspectKimiNativeLaunch({
      command: fake231.bin,
      args: ['acp'],
      env: {},
      projectRoot: fake231.root,
      accountRef: 'existing',
    });
    assert.ok(admitted231, '2.3.1 must pass real scoped admission');

    const memberLaunch = await prepareKimiMemberLaunch({
      native: admitted231,
      account: {
        home: fake231.root,
        env: {},
        model: 'kimi-code/k3.1-pro',
        modelAlias: 'kimi-code/k3.1-pro',
        foreignServers: [],
        profile: {},
      },
      identity: 'Test identity',
      member: {
        server: {
          name: 'member_test',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', ''],
          env: {},
          workingDirectory: fake231.root,
        },
        sandbox: { kind: 'scoped-member', workspaceRoot: fake231.root },
        assertCurrent: async () => {},
      },
      callbackEnv: {},
    });
    try {
      assert.equal(memberLaunch.command, admitted231.command);
      assert.deepEqual(memberLaunch.args, ['acp']);
    } finally {
      await memberLaunch.dispose();
    }
  });
});
