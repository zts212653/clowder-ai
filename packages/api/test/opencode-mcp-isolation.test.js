import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  getCachedOpenCodeProbe,
  probeOpenCodeAutoApproveSupport,
  resolveOpenCodeProbeCacheKey,
} from '../dist/domains/cats/services/agents/providers/opencode-auto-approval.js';
import { generateOpenCodeConfig } from '../dist/domains/cats/services/agents/providers/opencode-config-template.js';

function createHelpCli(helpText, { rejectExecutionOwner = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-help-cli-'));
  const script = join(dir, 'fixture.cjs');
  writeFileSync(
    script,
    `const args = process.argv.slice(2);
if (${JSON.stringify(rejectExecutionOwner)} &&
    (process.env.CAT_CAFE_PROCESS_EXECUTION_OWNER || process.env.CAT_CAFE_EXECUTION_ID)) {
  console.error('probe inherited execution ownership');
  process.exit(42);
}
if (args[0] === 'run' && args.includes('--help')) {
  console.log(${JSON.stringify(helpText)});
  process.exit(0);
}
console.error('unexpected invocation');
process.exit(1);
`,
  );
  const command = join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  writeFileSync(
    command,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(command, 0o755);
  return command;
}

describe('OpenCode native config and help-probe purity', () => {
  test('opencode MCP config is file-based (opencode.json), not env-based', () => {
    // Verify that generateOpenCodeConfig does NOT produce an mcp section.
    // opencode reads MCP config from opencode.json; Clowder AI serves MCP via
    // its own mcp-server package. The config template must NOT bridge them.
    const config = generateOpenCodeConfig({
      apiKey: 'sk-test',
      baseUrl: 'https://proxy.example/v1',
      model: 'claude-sonnet-4-6',
    });

    // No MCP section means no Clowder AI tools leak into opencode's namespace
    assert.strictEqual(config.mcp, undefined, 'generated config must not have mcp section');
    assert.strictEqual(config.provider.anthropic.options.apiKey, undefined, 'apiKey must stay in env');

    // Verify Clowder AI MCP tool prefix convention is distinct from opencode's tools
    // (opencode tools: bash/read/write/..., Clowder AI MCP: cat_cafe_*)
    const serialized = JSON.stringify(config);
    assert.ok(!serialized.includes('cat_cafe'), 'no cat_cafe references in opencode config');
    assert.ok(!serialized.includes('cat-cafe'), 'no cat-cafe references in opencode config');
  });

  test('opencode help probe reports thinking support', async () => {
    const withThinking = createHelpCli('opencode run [message..]\n      --auto\n      --thinking');
    const withoutThinking = createHelpCli('opencode run [message..]\n      --auto');

    assert.equal((await probeOpenCodeAutoApproveSupport(withThinking)).thinking, true);
    assert.equal((await probeOpenCodeAutoApproveSupport(withoutThinking)).thinking, false);
  });

  test('opencode probe cache key follows the binary identity, not the command string', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-probe-key-'));
    const command = join(dir, 'opencode');
    writeFileSync(command, '#!/bin/sh\nexit 0\n');
    chmodSync(command, 0o755);

    const first = resolveOpenCodeProbeCacheKey(command);
    assert.equal(resolveOpenCodeProbeCacheKey(command), first, 'unchanged binary must keep one identity');

    // Same path, new build: the advertised flags can change without the path changing.
    writeFileSync(command, '#!/bin/sh\n# upgraded build\nexit 0\n');
    chmodSync(command, 0o755);
    assert.notEqual(resolveOpenCodeProbeCacheKey(command), first, 'in-place upgrade must invalidate the key');

    const missing = join(dir, 'not-installed');
    assert.equal(resolveOpenCodeProbeCacheKey(missing), missing, 'unresolvable command falls back to its string');
  });

  test('shared probe cache probes once per identity and retries after a transient failure', async () => {
    const key = `shared-slot-${Date.now()}-${Math.random()}`;
    const probes = [];
    const first = await getCachedOpenCodeProbe(key, async () => {
      probes.push(1);
      return { approvalFlag: '--auto', thinking: true };
    });
    const second = await getCachedOpenCodeProbe(key, async () => {
      probes.push(2);
      return { approvalFlag: '--auto', thinking: false };
    });
    assert.equal(probes.length, 1, 'one probe per binary identity');
    assert.equal(second, first);

    const failingKey = `${key}-failing`;
    let attempts = 0;
    await assert.rejects(
      getCachedOpenCodeProbe(failingKey, async () => {
        attempts += 1;
        throw new Error('probe transport error');
      }),
    );
    const recovered = await getCachedOpenCodeProbe(failingKey, async () => {
      attempts += 1;
      return { approvalFlag: '--auto', thinking: true };
    });
    assert.equal(attempts, 2, 'a rejected probe must not become a permanent conclusion');
    assert.equal(recovered.thinking, true);
  });

  test('opencode auto-approval probe prefers an advertised --auto flag', async () => {
    const command = createHelpCli('--dangerously-skip-permissions\n--auto');

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, '--auto');
  });

  test('opencode auto-approval probe accepts an advertised legacy alias', async () => {
    const command = createHelpCli('--dangerously-skip-permissions');

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, '--dangerously-skip-permissions');
  });

  test('opencode auto-approval probe never becomes an invocation execution owner', async () => {
    const command = createHelpCli('--auto', { rejectExecutionOwner: true });

    const result = await probeOpenCodeAutoApproveSupport(command, undefined, {
      CAT_CAFE_PROCESS_EXECUTION_OWNER: '1',
      CAT_CAFE_EXECUTION_ID: 'parent-execution-first-probe',
      CAT_CAFE_INVOCATION_ID: 'turn-first-probe',
      CAT_CAFE_THREAD_ID: 'thread-first-probe',
      CAT_CAFE_CAT_ID: 'opencode',
      CAT_CAFE_USER_ID: 'scheduler',
    });

    assert.equal(result.approvalFlag, '--auto');
  });

  test('opencode auto-approval probe does not infer hidden aliases when --help masks unknown flags', async () => {
    const command = createHelpCli('opencode run [message..]');

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, undefined, 'help-only success cannot prove an unadvertised flag is supported');
    assert.match(result.warning ?? '', /did not advertise a supported auto-approval flag/);
  });
});
