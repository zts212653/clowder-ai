import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { findLegacyProviderImports } from './check-agent-provider-boundary.mjs';

test('rejects new legacy Provider imports from host entry points and a restored Agent Access Worker', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-provider-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = join(root, 'packages/api/src');
  const source = (relativePath, contents) => {
    const path = join(api, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };

  source('index.ts', "import { register } from './domains/plugin/agent-adapter.js';");
  source('domains/cats/services/agents/providers/legacy-helper.ts', "import { x } from './shared-helper.js';");
  assert.deepEqual(findLegacyProviderImports(root), []);

  source('index.ts', "import { x } from './domains/cats/services/agents/providers/CodexAgentService.js';");
  source(
    'infrastructure/probe.ts',
    "await import('../domains/cats/services/agents/providers/OpenCodeAgentService.js');",
  );
  source(
    'infrastructure/url-probe.ts',
    "await import(new URL('../domains/cats/services/agents/providers/ClaudeAgentService.js', import.meta.url).href);",
  );
  source(
    'infrastructure/variable-probe.ts',
    "const specifier = '../domains/cats/services/agents/providers/KimiAgentService.js'; await import(specifier);",
  );
  source('domains/plugin/agent-access/index.ts', 'export const worker = {};');
  source('domains/cats/services/agents/providers/OpenCodeAgentService.ts', 'export class OpenCodeAgentService {}');
  source(
    'domains/cats/services/agents/providers/legacy-helper.ts',
    "import { x } from '@clowder-ai/agent-access/runtime/acp/AcpClient';",
  );
  source(
    'domains/cats/services/agents/providers/legacy-transit.ts',
    "import { x } from './agy-native/AgyNativeAgentService.js';",
  );
  source('domains/cats/services/agents/providers/agy-native/run/agy-native-invocation.ts', 'export const run = {};');
  source(
    'domains/cats/services/agents/providers/acp/AcpAgentService.ts',
    "import { invokeDshMember } from './dsh/dsh-member-invocation.js';",
  );
  source('domains/cats/services/agents/providers/acp/dsh/dsh-member-launch.ts', 'export const launch = {};');
  source('domains/cats/services/agents/providers/ClaudeSdkAgentService.ts', 'export class ClaudeSdkAgentService {}');
  source('domains/cats/services/agents/providers/claude-sdk-launch.ts', 'export const launch = {};');
  source('domains/cats/services/agents/providers/CodexAppServerHostPool.ts', 'export class CodexAppServerHostPool {}');
  source(
    'infrastructure/old-pool.ts',
    "await import('../domains/cats/services/agents/providers/CodexUnixWebSocketSession.js');",
  );
  const retiredPty = 'domains/cats/services/agents/providers/pty';
  source(`${retiredPty}/pty-utils.ts`, 'export const restored = {};');
  const cli = join(root, 'packages/api/scripts/migrated-smoke.mjs');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, "await import('../dist/domains/cats/services/agents/providers/CodexAgentService.js');");
  const retiredPackage = join(root, 'packages/agent-access-plugin/package.json');
  mkdirSync(dirname(retiredPackage), { recursive: true });
  writeFileSync(retiredPackage, '{}');
  const violations = findLegacyProviderImports(root);
  assert.ok(violations.includes(`packages/api/src/${retiredPty}`));
  assert.equal(violations.length, 18);
  assert.ok(violations.some((line) => /providers[/\\]claude-sdk-launch\.ts$/.test(line)));
  assert.ok(violations.some((line) => /providers[/\\]CodexAppServerHostPool\.ts$/.test(line)));
  assert.ok(violations.some((line) => /old-pool.ts references .*CodexUnixWebSocketSession/.test(line)));
  assert.ok(violations.some((line) => /index.ts references .*CodexAgentService/.test(line)));
  assert.ok(violations.some((line) => /probe.ts references .*OpenCodeAgentService/.test(line)));
  assert.ok(violations.some((line) => /url-probe.ts references .*ClaudeAgentService/.test(line)));
  assert.ok(violations.some((line) => /variable-probe.ts references .*KimiAgentService/.test(line)));
  assert.ok(violations.includes('packages/api/src/domains/plugin/agent-access'));
  assert.ok(violations.includes('packages/agent-access-plugin/package.json'));
  assert.ok(violations.some((line) => /providers[/\\]OpenCodeAgentService\.ts$/.test(line)));
  assert.ok(violations.some((line) => /legacy-transit.ts references .*AgyNativeAgentService/.test(line)));
  assert.ok(violations.some((line) => /run[/\\]agy-native-invocation\.ts$/.test(line)));
  assert.ok(violations.some((line) => /AcpAgentService.ts references .*dsh-member-invocation/.test(line)));
  assert.ok(violations.some((line) => /acp[/\\]dsh[/\\]dsh-member-launch\.ts$/.test(line)));
  assert.ok(violations.some((line) => /providers[/\\]ClaudeSdkAgentService\.ts$/.test(line)));
  assert.ok(violations.some((line) => /migrated-smoke.mjs references .*CodexAgentService/.test(line)));
  assert.ok(violations.some((line) => /legacy-helper.ts references @clowder-ai\/agent-access/.test(line)));
});

test('allows the carried launch modules and rejects additional files in the compatibility directory', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-native-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const declared = 'packages/api/src/domains/plugin/declared';
  const native = `${declared}/agent-adapter-native`;
  for (const path of [
    `${native}/claude/agent-adapter-claude-executable.ts`,
    `${declared}/agent-adapter/portable-transport.ts`,
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), 'export const transport = {};');
  }
  assert.deepEqual(findLegacyProviderImports(root), []);

  const newFiles = [
    `${native}/codex/extra-launch.ts`,
    `${native}/new-client/native-grant.ts`,
    `${native}/codex/extra-launch.ps1`,
  ];
  for (const path of newFiles) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), 'export const grant = {};');
  }
  assert.deepEqual(
    findLegacyProviderImports(root).sort(),
    newFiles.map((path) => `${path} adds native launch compatibility code`).sort(),
  );
});

test('recognizes the compatibility directory with Windows-style case differences', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-native-boundary-case-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = 'packages/api/src/domains/plugin/declared/Agent-Adapter-Native/extra-launch.ts';
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), 'export const grant = {};');
  assert.deepEqual(findLegacyProviderImports(root), [`${path} adds native launch compatibility code`]);
});
