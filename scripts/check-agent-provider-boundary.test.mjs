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
  source('domains/cats/services/agents/providers/legacy-helper.ts', "import { x } from './CodexAgentService.js';");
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
  const violations = findLegacyProviderImports(root);
  assert.equal(violations.length, 5);
  assert.ok(violations.some((line) => /index.ts references .*CodexAgentService/.test(line)));
  assert.ok(violations.some((line) => /probe.ts references .*OpenCodeAgentService/.test(line)));
  assert.ok(violations.some((line) => /url-probe.ts references .*ClaudeAgentService/.test(line)));
  assert.ok(violations.some((line) => /variable-probe.ts references .*KimiAgentService/.test(line)));
  assert.ok(violations.includes('packages/api/src/domains/plugin/agent-access'));
});
