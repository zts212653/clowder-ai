import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { probeOpenCodeAutoApproveSupport } from '../dist/domains/cats/services/agents/providers/opencode-auto-approval.js';

const CLI_SOURCE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'run' && args[1] === '--help') {
  if (process.env.OC_FIXTURE_FAIL_ONCE && !fs.existsSync(process.env.OC_FIXTURE_FAILED)) {
    fs.writeFileSync(process.env.OC_FIXTURE_FAILED, 'failed'); process.exit(1);
  }
  console.log(process.env.OC_FIXTURE_HELP); process.exit(0);
}
`;

function fixture(t, { help = '--auto\n--standalone', failOnce = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cat-cafe-opencode-transport-'));
  t.after(() => {
    assert.equal(realpathSync(dirname(root)), realpathSync(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const script = join(root, 'fixture.cjs');
  const command = join(root, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  writeFileSync(script, CLI_SOURCE);
  writeFileSync(
    command,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(command, 0o755);
  const env = {
    OC_FIXTURE_HELP: help,
    OC_FIXTURE_FAILED: join(root, 'failed'),
    ...(failOnce ? { OC_FIXTURE_FAIL_ONCE: '1' } : {}),
  };
  return () => probeOpenCodeAutoApproveSupport(command, root, env);
}

test('private transport and approval are learned from the same help result', async (t) => {
  const result = await fixture(t)();
  assert.equal(result.standalone, true);
  assert.equal(result.approvalFlag, '--auto');
});

test('similarly named flags never enable standalone and detection survives without approval', async (t) => {
  assert.equal((await fixture(t, { help: '--auto\n--standalone-other' })()).standalone, false);
  assert.equal((await fixture(t, { help: '--standalone' })()).standalone, true);
});

test('a transient help failure stays detectable without claiming unsupported defaults', async (t) => {
  const probe = fixture(t, { failOnce: true });
  assert.equal((await probe()).cacheable, false);
  const retry = await probe();
  assert.equal(retry.standalone, true);
  assert.equal(retry.approvalFlag, '--auto');
});
