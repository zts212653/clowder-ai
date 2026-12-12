import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {guard} from '../scripts/guard.mjs';
test('kernel is closed over local modules and node builtins', () => assert.ok(guard().length));
test('guard rejects injected routes, UI, plugins, computed imports, require and Redis', () => {
  const dir = mkdtempSync(join(tmpdir(),'guard-'));
  const file = join(dir,'index.mjs');
  writeFileSync(file,'import "node:sqlite"; export * from "./ledger.mjs"');
  assert.deepEqual(guard(dir), ['index.mjs']);
  for (const code of ['import "../host/routes.mjs"', 'export * from "../web/app.js"',
    'await import("../plugins/index.mjs")', 'import(name)', 'require("../host/index.cjs")',
    'import "redis"', 'import "@clowder-ai/agent-codex"']) {
    writeFileSync(file,code);
    assert.throws(() => guard(dir),/dependency violation/,code);
  }
});
