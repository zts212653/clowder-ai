import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
// Existing fixture owns an isolated HOME, loopback Responses endpoint and cleanup.
// @ts-expect-error The integration fixture is an untyped local .mjs helper.
import { codexProbeCommand, probeCodexNativePolicy } from './fixtures/codex-native-policy-probe.mjs';
import { loadCodexEffectGuard } from './helpers/declared-codex-exec.js';

const fake = ['ghp', '_', 'N'.repeat(36)].join('');
const safe = 'safe output';
const available =
  codexProbeCommand !== null &&
  spawnSync(codexProbeCommand, ['--version'], { timeout: 5000, windowsHide: true }).status === 0;
const windows = process.platform === 'win32';
// Use the ordinary production launch mode so the native shell can reach the real guards.
const sandboxMode = 'danger-full-access';
const shellQuote = (arg: string) => "'" + (windows ? arg.replaceAll("'", "''") : arg.replaceAll("'", "'\"'\"'")) + "'";
const run = (...args: string[]) => (windows ? '& ' : '') + args.map(shellQuote).join(' ');

type ToolRequest = {
  parsed: { tools: Array<{ name: string; tools?: Array<{ name: string }> }> };
  ordinal: number;
  sendUrl: string;
};

function shellCall({ parsed }: ToolRequest, cmd: string) {
  const ns = parsed.tools.find((tool) => tool.tools?.some((child) => child.name === 'exec_command'));
  assert.ok(ns || parsed.tools.some((tool) => tool.name === 'exec_command'), 'native shell tool is offered');
  return {
    type: 'function_call',
    id: 'fc_secret_probe',
    call_id: 'call_secret_probe',
    ...(ns ? { namespace: ns.name } : {}),
    name: 'exec_command',
    arguments: JSON.stringify({ cmd }),
  };
}

function guardArguments(buildCodexNativeEffectGuardArgs: () => string[]) {
  return [
    '--ignore-user-config',
    '--config',
    'approval_policy="never"',
    '--enable',
    'shell_tool',
    '--enable',
    'unified_exec',
    '--disable',
    'code_mode',
    '--disable',
    'code_mode_only',
    ...buildCodexNativeEffectGuardArgs(),
  ];
}

for (const carrier of ['exec_json', 'app_server']) {
  for (const contaminated of [false, true]) {
    test(
      `installed Codex ${carrier} guarded sender ${contaminated ? 'blocks secret content' : 'delivers clean payload'}`,
      { timeout: 55_000, skip: !available },
      async (t) => {
        const { buildCodexNativeEffectGuardArgs } = await loadCodexEffectGuard(t);
        const result = await probeCodexNativePolicy({
          invokeTools: false,
          carrier,
          sandboxMode,
          signal: t.signal,
          policyArgs: guardArguments(buildCodexNativeEffectGuardArgs),
          requestedCall: (request: ToolRequest) => {
            if (request.ordinal !== 1) return;
            return shellCall(
              request,
              run(
                process.execPath,
                secretRuntimeScript('guarded-bin/curl'),
                '--data-binary',
                contaminated ? fake : safe,
                request.sendUrl,
              ),
            );
          },
        });
        assert.equal(result.timedOut, false, 'native process must complete');
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.sends, contaminated ? [] : [safe]);
        if (contaminated) {
          const outputs = result.requests
            .slice(1)
            .flatMap(
              (request: { input?: Array<{ type: string; output?: string }> }) =>
                request.input?.filter((item) => item.type === 'function_call_output').map((item) => item.output) ?? [],
            );
          assert.ok(outputs.some((output: string | undefined) => output?.includes('secret_send_blocked')));
          assert.ok(outputs.every((output: string | undefined) => !output?.includes(fake)));
        }
      },
    );
  }

  test(
    `installed Codex ${carrier} post hook records known credential exposure through callback auth`,
    { timeout: 55_000, skip: !available },
    async (t) => {
      const { buildCodexNativeEffectGuardArgs } = await loadCodexEffectGuard(t);
      let resultFile = '';
      const result = await probeCodexNativePolicy({
        invokeTools: false,
        carrier,
        sandboxMode,
        credentialCanary: fake,
        inspectSessionHooks: carrier === 'app_server',
        signal: t.signal,
        prepare: async (root: string) => {
          resultFile = join(root, 'fixture-result.txt');
          await writeFile(resultFile, fake);
        },
        policyArgs: guardArguments(buildCodexNativeEffectGuardArgs),
        requestedCall: (request: ToolRequest) =>
          request.ordinal === 1
            ? shellCall(
                request,
                windows ? 'Get-Content -LiteralPath ' + shellQuote(resultFile) : run('cat', resultFile),
              )
            : undefined,
      });
      assert.equal(result.timedOut, false, 'native process must complete');
      assert.equal(result.exitCode, 0);
      if (carrier === 'app_server') {
        assert.deepEqual(
          result.sessionHooks.map(({ eventName, trustStatus }: { eventName: string; trustStatus: string }) => [
            eventName,
            trustStatus,
          ]),
          [
            ['preToolUse', 'trusted'],
            ['preToolUse', 'trusted'],
            ['postToolUse', 'trusted'],
          ],
        );
        assert.deepEqual(result.completedHooks, [
          { eventName: 'preToolUse', status: 'completed' },
          { eventName: 'preToolUse', status: 'completed' },
          { eventName: 'postToolUse', status: 'completed' },
        ]);
      }
      const notice = result.callbacks.find((entry: { path: string }) => entry.path === '/api/callbacks/post-message');
      assert.ok(notice, 'actual post hook must reach the authenticated notice sink');
      assert.equal(notice.headers['x-invocation-id'], 'probe-invocation');
      assert.equal(notice.headers['x-callback-token'], 'probe-token');
      assert.match(notice.body.content, /known-credential/);
      assert.ok(!JSON.stringify(notice.body).includes(fake));
    },
  );
}
