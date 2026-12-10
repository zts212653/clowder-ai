import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { findGitBashPath, resolveWindowsSpawnPlan } from '../../dist/utils/cli-spawn-win.js';
import { prepareWindowsProviderHost, type WindowsProviderHost } from '../../dist/utils/windows-provider-host.js';
import { claudeSecretHookFixture } from '../helpers/native-auth-hook-contract.js';
import { makePrivateAgentTestDirectory } from '../helpers/private-agent-test-directory.js';

const fake = () => ['ghp', '_', 'C'.repeat(36)].join('');
const onWindows = process.platform === 'win32';
const cli = resolveCliCommand('claude');
// Claude's managed bypass mode is unavailable to a root process; do not substitute another mode.
const bypassAvailable = process.getuid?.() !== 0;
function respond(response: http.ServerResponse, input: Record<string, unknown>, ordinal: number, command: string) {
  const tool = ordinal === 1;
  const block = tool
    ? { type: 'tool_use', id: 'tool_secret_probe', name: 'Bash', input: {} }
    : { type: 'text', text: '' };
  const events = [
    {
      type: 'message_start',
      message: {
        id: `fixture-${ordinal}`,
        type: 'message',
        role: 'assistant',
        model: input.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: block },
    {
      type: 'content_block_delta',
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify({ command }) }
        : { type: 'text_delta', text: 'Probe completed.' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

async function invokeClaude(
  carrier: 'cli' | 'sdk',
  cwd: string,
  env: NodeJS.ProcessEnv,
  controller: AbortController,
  host?: WindowsProviderHost,
) {
  const settings = claudeSecretHookFixture();
  const prompt = 'Perform the local fixture action.';
  if (carrier === 'sdk') {
    const execution = query({
      prompt,
      options: {
        env,
        cwd,
        model: 'claude-fixture',
        settings,
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        abortController: controller,
        persistSession: false,
        tools: ['Bash'],
        // The signed SDK adapter launches the selected installed CLI through its process port.
        pathToClaudeCodeExecutable: host && cli ? 'claude' : (cli ?? undefined),
        ...(host && {
          spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
            const plan = cli ? resolveWindowsSpawnPlan(cli, args) : { command, args };
            return host.launch({ ...plan, cwd, env }) as ChildProcessWithoutNullStreams;
          },
        }),
      },
    });
    try {
      for await (const _event of execution) {
        /* Consume the real SDK process. */
      }
    } finally {
      execution.close();
    }
    return;
  }

  assert.ok(cli);
  const args = [
    '-p',
    '--verbose',
    '--output-format',
    'stream-json',
    '--model',
    'claude-fixture',
    '--permission-mode',
    'bypassPermissions',
    '--dangerously-skip-permissions',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    'Bash',
    '--settings',
    settings,
    prompt,
  ];
  const child = host
    ? host.launch({ ...resolveWindowsSpawnPlan(cli, args), cwd, env, stdin: 'ignore' })
    : spawn(cli, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal });
  if (host) controller.signal.addEventListener('abort', () => child.kill(), { once: true });
  assert.ok(child.stdout && child.stderr);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.resume();
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr.replace(/[\r\n].*/s, ''));
}

for (const carrier of ['cli', 'sdk'] as const)
  for (const scenario of ['clean', 'blocked', 'exposed'] as const)
    test(
      `installed Claude ${carrier}: ${scenario}`,
      { timeout: 45000, skip: !bypassAvailable || (carrier === 'cli' && !cli) },
      async (t) => {
        const root = makePrivateAgentTestDirectory('secret-claude-');
        let reclaimable = true;
        t.after(() =>
          reclaimable ? rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) : undefined,
        );
        const marker = join(root, 'effect-marker');
        const temp = join(root, 'tmp');
        await mkdir(temp);
        if (scenario === 'exposed') await writeFile(join(root, 'result.txt'), fake());
        const bash = onWindows ? findGitBashPath() : undefined;
        if (onWindows) assert.ok(bash, 'Installed Claude on Windows requires Git Bash');
        let modelCalls = 0;
        let blockedRequests = 0;
        const notices: Array<{ body: string; invocation: unknown; token: unknown }> = [];
        const toolResults: unknown[] = [];
        const server = http.createServer(async (request, response) => {
          let raw = '';
          for await (const chunk of request) raw += chunk;
          if (request.url === '/blocked-effect') blockedRequests++;
          if (request.url === '/api/callbacks/post-message' && request.method === 'POST') {
            notices.push({
              body: raw,
              invocation: request.headers['x-invocation-id'],
              token: request.headers['x-callback-token'],
            });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end('{"messageId":"fixture-notice"}');
            return;
          }
          if (!request.url?.startsWith('/v1/messages') || request.method !== 'POST') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end('{}');
            return;
          }
          const input = JSON.parse(raw) as {
            messages: Array<{ content: string | Array<{ type: string; tool_use_id?: string }> }>;
          };
          toolResults.push(
            ...input.messages
              .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
              .filter((block) => block.type === 'tool_result' && block.tool_use_id === 'tool_secret_probe'),
          );
          respond(response, input, ++modelCalls, command);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        t.after(() => {
          server.closeAllConnections();
          return new Promise<void>((resolve) => server.close(() => resolve()));
        });
        const port = (server.address() as { port: number }).port;
        const endpoint = `http://127.0.0.1:${port}`;
        const command =
          scenario === 'blocked'
            ? `printf '%s' '${fake()}' | ${onWindows ? '/mingw64/bin/curl.exe' : '/usr/bin/curl'} --data-binary @- '${endpoint}/blocked-effect' && touch ./effect-marker`
            : scenario === 'clean'
              ? "printf '%s' 'safe output'; touch ./effect-marker"
              : 'cat ./result.txt';
        const env: Record<string, string | undefined> = Object.fromEntries(
          Object.keys(process.env).map((key) => [key, undefined]),
        );
        Object.assign(env, {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          HOME: root,
          USERPROFILE: root,
          APPDATA: root,
          LOCALAPPDATA: root,
          TMP: temp,
          TEMP: temp,
          TMPDIR: temp,
          XDG_CONFIG_HOME: root,
          CLAUDE_CONFIG_DIR: root,
          CLAUDE_CODE_GIT_BASH_PATH: bash,
          ANTHROPIC_BASE_URL: endpoint,
          ANTHROPIC_API_KEY: 'fixture-test-only',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_ERROR_REPORTING: '1',
          CAT_CAFE_API_URL: endpoint,
          CAT_CAFE_INVOCATION_ID: 'claude-secret-probe',
          CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback',
          FIXTURE_NATIVE_SECRET_TOKEN: scenario === 'exposed' ? fake() : undefined,
        });
        const host = onWindows ? await prepareWindowsProviderHost({ dataDir: root }) : undefined;
        reclaimable = !host;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 35000);
        try {
          await invokeClaude(carrier, root, env, controller, host);
          assert.ok(modelCalls >= 2, 'the native tool cycle must reach its result');
          assert.equal(existsSync(marker), scenario === 'clean');
          assert.equal(blockedRequests, 0, 'the denied Bash send must never reach the loopback destination');
          assert.ok(toolResults.length > 0, 'the exact native Bash result must reach the model loopback');
          const expectedResult = {
            clean: 'safe output',
            blocked: 'secret_send_requires_managed_command',
            exposed: fake(),
          }[scenario];
          assert.ok(JSON.stringify(toolResults).includes(expectedResult), 'the real Bash result matches the scenario');
          if (scenario === 'exposed') {
            assert.equal(notices.length, 1, 'actual result hook must reach the persistent-message callback once');
            assert.equal(notices[0].invocation, 'claude-secret-probe');
            assert.equal(notices[0].token, 'fixture-callback');
            assert.match(notices[0].body, /known-credential/);
            assert.ok(!notices[0].body.includes(fake()));
          } else assert.deepEqual(notices, []);
        } finally {
          clearTimeout(timer);
          controller.abort();
          if (host) {
            const { verdict } = await host.close();
            reclaimable = verdict === 'absent';
            assert.equal(verdict, 'absent');
          }
        }
      },
    );
