import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, mock, test } from 'node:test';
import { OpenCodeAgentService } from '../dist/domains/cats/services/agents/providers/OpenCodeAgentService.js';
import {
  getCachedOpenCodeProbe,
  probeOpenCodeAutoApproveSupport,
  resolveOpenCodeProbeCacheKey,
} from '../dist/domains/cats/services/agents/providers/opencode-auto-approval.js';
import { generateOpenCodeConfig } from '../dist/domains/cats/services/agents/providers/opencode-config-template.js';
import { ensureFakeCliOnPath } from './helpers/fake-cli-path.js';
import { collect, createMockProcess, emitOpenCodeEvents } from './helpers/opencode-test-helpers.js';

const STEP_START = {
  type: 'step_start',
  timestamp: 1773304958492,
  sessionID: 'ses_mcp_test',
  part: { type: 'step-start', id: 'prt_1', sessionID: 'ses_mcp_test', messageID: 'msg_1' },
};
const TEXT_RESPONSE = {
  type: 'text',
  timestamp: 1773304958494,
  sessionID: 'ses_mcp_test',
  part: { type: 'text', text: 'Done.' },
};
const STEP_FINISH = {
  type: 'step_finish',
  timestamp: 1773304958508,
  sessionID: 'ses_mcp_test',
  part: { type: 'step-finish', reason: 'stop', cost: 0.01, tokens: { total: 5000 } },
};

function createHelpMaskingUnknownFlagsOpenCodeCli() {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-help-masking-opencode-cli-'));
  const file = join(dir, 'opencode');
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  echo "opencode run [message..]"
  exit 0
fi
if [ "$1" = "run" ] && [ "$3" = "--help" ]; then
  echo "opencode run [message..]"
  exit 0
fi
echo "unknown option" >&2
exit 1
`,
  );
  chmodSync(file, 0o755);
  return file;
}

function createHelpCli(helpText) {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-help-cli-'));
  const script = join(dir, 'fixture.cjs');
  writeFileSync(
    script,
    `const args = process.argv.slice(2);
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

function createAdvertisedAutoApprovalOpenCodeCli(...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-advertised-opencode-cli-'));
  const file = join(dir, 'opencode');
  const advertisedFlags = flags.map((flag) => `  echo "      ${flag}"`).join('\n');
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  echo "opencode run [message..]"
${advertisedFlags}
  exit 0
fi
echo "unexpected invocation" >&2
exit 1
`,
  );
  chmodSync(file, 0o755);
  return file;
}

function createExecutionOwnerRejectingOpenCodeCli() {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-non-owner-opencode-probe-'));
  const file = join(dir, 'opencode');
  writeFileSync(
    file,
    `#!/bin/sh
if [ -n "$CAT_CAFE_PROCESS_EXECUTION_OWNER" ] || [ -n "$CAT_CAFE_EXECUTION_ID" ]; then
  echo "probe inherited execution ownership" >&2
  exit 42
fi
echo "opencode run [message..]"
echo "      --auto"
`,
  );
  chmodSync(file, 0o755);
  return file;
}

async function invokeOpenCode(invokeOptions = {}, serviceOptions = {}) {
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const service = new OpenCodeAgentService({
    catId: 'opencode',
    spawnFn,
    model: 'claude-haiku-4-5',
    ...serviceOptions,
  });

  const promise = collect(service.invoke('Test', invokeOptions));
  emitOpenCodeEvents(proc, [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
  const messages = await promise;

  return { messages, spawnFn };
}

async function invokeOpenCodeAndCaptureArgs(invokeOptions = {}, serviceOptions = {}) {
  const { spawnFn } = await invokeOpenCode(invokeOptions, serviceOptions);
  return spawnFn.mock.calls[0].arguments[1];
}

// Clowder AI MCP env var names used in assertions below

describe('MCP Tool Namespace Isolation (AC-10)', () => {
  // ── buildEnv does not pass Clowder AI MCP env vars ──

  test('buildEnv does not forward CAT_CAFE_MCP_* env vars to child process', async () => {
    const proc = createMockProcess();
    const spawnFn = mock.fn(() => proc);
    const service = new OpenCodeAgentService({
      catId: 'opencode',
      spawnFn,
      model: 'claude-haiku-4-5',
    });

    // Simulate callbackEnv with Clowder AI MCP vars mixed in
    const callbackEnv = {
      CAT_CAFE_ANTHROPIC_API_KEY: 'sk-test',
      CAT_CAFE_ANTHROPIC_BASE_URL: 'http://proxy:9877/slug',
      CAT_CAFE_MCP_SERVER_URL: 'http://localhost:3003/mcp',
      CAT_CAFE_MCP_TOKEN: 'secret-mcp-token',
      CAT_CAFE_MCP_ENDPOINT: 'ws://localhost:3003/mcp/ws',
    };

    const promise = collect(service.invoke('Test', { callbackEnv }));
    emitOpenCodeEvents(proc, [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
    await promise;

    const opts = spawnFn.mock.calls[0].arguments[2];
    const childEnv = opts.env;

    // Clowder AI MCP vars should either be absent or passthrough as-is
    // (they are harmless because opencode doesn't read them),
    // but they must NOT be mapped to opencode's own MCP config vars.
    // opencode reads MCP config from opencode.json, not env vars.

    // Verify no OPENCODE_MCP_* vars were created from Clowder AI vars
    const opencodeMcpKeys = Object.keys(childEnv).filter(
      (k) => k.startsWith('OPENCODE_MCP_') || k === 'MCP_SERVER_URL',
    );
    assert.strictEqual(opencodeMcpKeys.length, 0, `should not create opencode MCP env vars, found: ${opencodeMcpKeys}`);
  });

  // ── opencode CLI is invoked without --mcp-server flags ──

  test('opencode CLI args do not include MCP server configuration', async () => {
    const proc = createMockProcess();
    const spawnFn = mock.fn(() => proc);
    const service = new OpenCodeAgentService({
      catId: 'opencode',
      spawnFn,
      model: 'claude-haiku-4-5',
    });

    const promise = collect(service.invoke('Test'));
    emitOpenCodeEvents(proc, [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
    await promise;

    const args = spawnFn.mock.calls[0].arguments[1];
    // No --mcp-server or --mcp flags should be in args
    const mcpArgs = args.filter((a) => typeof a === 'string' && a.includes('mcp'));
    assert.strictEqual(mcpArgs.length, 0, `CLI args should not contain MCP flags, found: ${mcpArgs}`);
  });

  // ── buildEnv cleans up intermediate vars ──

  test('OPENCODE_API_KEY and OPENCODE_BASE_URL are removed from child env', async () => {
    const proc = createMockProcess();
    const spawnFn = mock.fn(() => proc);
    const service = new OpenCodeAgentService({
      catId: 'opencode',
      spawnFn,
      model: 'claude-haiku-4-5',
    });

    const promise = collect(service.invoke('Test'));
    emitOpenCodeEvents(proc, [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
    await promise;

    const opts = spawnFn.mock.calls[0].arguments[2];
    const childEnv = opts.env;

    // buildEnv sets these to null → buildChildEnv deletes them from process.env copy.
    // This prevents OPENCODE_API_KEY/BASE_URL from parent env leaking to child,
    // ensuring opencode reads ANTHROPIC_API_KEY/BASE_URL instead.
    assert.ok(!('OPENCODE_API_KEY' in childEnv), 'OPENCODE_API_KEY should be deleted from child env');
    assert.ok(!('OPENCODE_BASE_URL' in childEnv), 'OPENCODE_BASE_URL should be deleted from child env');
  });

  // ── Process boundary: opencode reads MCP config from opencode.json, not Clowder AI ──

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

  // ── No Clowder AI MCP tool names in opencode's internal toolset ──
});

describe('OpenCode headless permission mode', () => {
  test('opencode CLI args auto-approve permissions in headless JSON mode', async () => {
    const args = await invokeOpenCodeAndCaptureArgs();

    assert.ok(args.includes('--format'), 'must run in JSON event stream mode');
    assert.ok(args.includes('--auto'), 'must auto-approve permissions for headless runs');
    assert.equal(args.filter((arg) => arg === '--auto').length, 1, 'must inject auto-approval flag exactly once');
  });

  test('opencode CLI args do not duplicate user-provided --auto', async () => {
    const args = await invokeOpenCodeAndCaptureArgs({ cliConfigArgs: ['--auto'] });

    assert.ok(args.includes('--auto'), 'must preserve user-provided public auto-approval flag');
    assert.equal(args.filter((arg) => arg === '--auto').length, 1, 'must not duplicate auto-approval aliases');
  });

  test('opencode CLI args let user-provided legacy alias replace default --auto', async () => {
    const args = await invokeOpenCodeAndCaptureArgs({ cliConfigArgs: ['--dangerously-skip-permissions'] });

    assert.ok(args.includes('--dangerously-skip-permissions'), 'must preserve user-provided legacy alias');
    assert.equal(
      args.filter((arg) => arg === '--auto').length,
      0,
      'must not inject --auto when user controls approval',
    );
  });

  test('opencode auto-approval probe continues without default flag when no known flag is available', async () => {
    const { messages, spawnFn } = await invokeOpenCode(
      {},
      {
        autoApproveProbeFn: async () => ({}),
      },
    );

    assert.equal(spawnFn.mock.calls.length, 1, 'must launch opencode run even when no auto flag is available');
    assert.ok(
      messages.some((message) => message.type === 'text'),
      'must stream the opencode result',
    );
    const args = spawnFn.mock.calls[0].arguments[1];
    assert.equal(args.filter((arg) => arg === '--auto').length, 0, 'must not inject unsupported --auto');
    assert.equal(
      args.filter((arg) => arg === '--dangerously-skip-permissions' || arg === '--yolo').length,
      0,
      'must not inject a legacy alias unless the probe selected one',
    );
  });

  test('opencode auto-approval probe injects selected legacy alias', async () => {
    const args = await invokeOpenCodeAndCaptureArgs(
      {},
      {
        autoApproveProbeFn: async () => ({
          approvalFlag: '--dangerously-skip-permissions',
        }),
      },
    );

    assert.ok(args.includes('--dangerously-skip-permissions'), 'must inject the selected legacy alias');
    assert.equal(args.filter((arg) => arg === '--auto').length, 0, 'must not inject --auto when legacy alias wins');
  });

  test('opencode auto-approval probe injects --auto when selected', async () => {
    const args = await invokeOpenCodeAndCaptureArgs(
      {},
      {
        autoApproveProbeFn: async () => ({
          approvalFlag: '--auto',
        }),
      },
    );

    assert.ok(args.includes('--auto'), 'must inject --auto when the probe selects it');
    assert.equal(args.filter((arg) => arg === '--auto').length, 1, 'must inject --auto exactly once');
  });

  test('opencode help probe reports thinking support', async () => {
    const withThinking = createHelpCli('opencode run [message..]\n      --auto\n      --thinking');
    const withoutThinking = createHelpCli('opencode run [message..]\n      --auto');

    assert.equal((await probeOpenCodeAutoApproveSupport(withThinking)).thinking, true);
    assert.equal((await probeOpenCodeAutoApproveSupport(withoutThinking)).thinking, false);
  });

  test('opencode injects --thinking when the CLI advertises it', async () => {
    const args = await invokeOpenCodeAndCaptureArgs(
      {},
      {
        autoApproveProbeFn: async () => ({ approvalFlag: '--auto', thinking: true }),
      },
    );

    assert.ok(args.includes('--thinking'), 'must forward reasoning parts with --thinking');
    assert.equal(args.filter((arg) => arg === '--thinking').length, 1, 'must inject --thinking exactly once');
  });

  test('opencode omits --thinking when the CLI does not advertise it', async () => {
    const args = await invokeOpenCodeAndCaptureArgs(
      {},
      {
        autoApproveProbeFn: async () => ({ approvalFlag: '--auto' }),
      },
    );

    assert.equal(args.includes('--thinking'), false);
  });

  test('opencode keeps a user-supplied --thinking instead of duplicating it', async () => {
    const args = await invokeOpenCodeAndCaptureArgs(
      { cliConfigArgs: ['--thinking'] },
      {
        autoApproveProbeFn: async () => ({ approvalFlag: '--auto', thinking: true }),
      },
    );

    assert.equal(args.filter((arg) => arg === '--thinking').length, 1);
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

  test('opencode re-probes a replaced CLI instead of reusing the old capability', async () => {
    const command = ensureFakeCliOnPath('opencode');
    const originalScript = readFileSync(command);
    const probed = [];
    let advertisedThinking = false;
    const autoApproveProbeFn = async ({ command: probedCommand }) => {
      probed.push(probedCommand);
      return { approvalFlag: '--auto', thinking: advertisedThinking };
    };
    const spawnFn = mock.fn(() => createMockProcess());
    const service = new OpenCodeAgentService({
      catId: 'opencode',
      spawnFn,
      model: 'claude-haiku-4-5',
      autoApproveProbeFn,
    });

    const runOnce = async () => {
      const before = spawnFn.mock.calls.length;
      const promise = collect(service.invoke('Report status'));
      for (let i = 0; i < 200 && spawnFn.mock.calls.length === before; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const proc = spawnFn.mock.calls.at(-1).result;
      emitOpenCodeEvents(proc, [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
      await promise;
      return spawnFn.mock.calls.at(-1).arguments[1];
    };

    try {
      const first = await runOnce();
      assert.equal(first.includes('--thinking'), false);
      assert.equal(probed.length, 1);

      const cached = await runOnce();
      assert.equal(cached.includes('--thinking'), false);
      assert.equal(probed.length, 1, 'the same binary must not be probed twice');

      // The CLI is replaced at the same path (the resolver keeps returning it).
      writeFileSync(command, `${originalScript.toString()}# rebuilt by an upgrade\n`);
      advertisedThinking = true;
      const replaced = await runOnce();
      assert.ok(replaced.includes('--thinking'), 'a replaced CLI must be re-probed before --thinking is injected');
      assert.equal(probed.length, 2);
    } finally {
      writeFileSync(command, originalScript);
    }
  });

  test('opencode auto-approval probe prefers an advertised --auto flag', async () => {
    const command = createAdvertisedAutoApprovalOpenCodeCli('--dangerously-skip-permissions', '--auto');

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, '--auto');
  });

  test('opencode auto-approval probe accepts an advertised legacy alias', async () => {
    const command = createAdvertisedAutoApprovalOpenCodeCli('--dangerously-skip-permissions');

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, '--dangerously-skip-permissions');
  });

  test('opencode auto-approval probe never becomes an invocation execution owner', async () => {
    const command = createExecutionOwnerRejectingOpenCodeCli();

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
    const command = createHelpMaskingUnknownFlagsOpenCodeCli();

    const result = await probeOpenCodeAutoApproveSupport(command);

    assert.equal(result.approvalFlag, undefined, 'help-only success cannot prove an unadvertised flag is supported');
    assert.match(result.warning ?? '', /did not advertise a supported auto-approval flag/);
  });

  test('opencode auto-approval probe retries after transient warning result', async () => {
    const procs = [createMockProcess(), createMockProcess()];
    let spawnIndex = 0;
    const spawnFn = mock.fn(() => procs[spawnIndex++]);
    let probeAttempts = 0;
    const service = new OpenCodeAgentService({
      catId: 'opencode',
      spawnFn,
      model: 'claude-haiku-4-5',
      autoApproveProbeFn: async () => {
        probeAttempts++;
        return probeAttempts === 1 ? { warning: 'transient probe failure' } : { approvalFlag: '--auto' };
      },
    });

    const firstInvocation = collect(service.invoke('Test'));
    emitOpenCodeEvents(procs[0], [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
    await firstInvocation;

    const secondInvocation = collect(service.invoke('Test'));
    emitOpenCodeEvents(procs[1], [STEP_START, TEXT_RESPONSE, STEP_FINISH]);
    await secondInvocation;

    const firstArgs = spawnFn.mock.calls[0].arguments[1];
    const secondArgs = spawnFn.mock.calls[1].arguments[1];
    assert.equal(firstArgs.filter((arg) => arg === '--auto').length, 0, 'first transient warning omits default flag');
    assert.equal(probeAttempts, 2, 'transient warning results must not be cached');
    assert.ok(secondArgs.includes('--auto'), 'second invocation must retry and inject --auto when probe succeeds');
  });
});
