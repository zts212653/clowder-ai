import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { buildAgyDataReceiverCommand } from '../../../scripts/lib/agy-data-input-contract.mjs';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import {
  normalizeToolExecutionPolicy,
  parseToolExecutionPolicy,
  toolExecutionPolicyDenial,
} from '../dist/domains/cats/services/agents/invocation/tool-execution-policy.js';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { prepareAgyNativeCredentialFile } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-credential-file.js';
import { materializeAgyNativeSkills } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-skills.js';
import { isolatedOAuthEnv } from '../dist/domains/cats/services/agents/providers/agy-native/launch/agy-native-launch-env.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { spawnCli } from '../dist/utils/cli-spawn.js';

describe('credential-file', () => {
  test('native MCP receives a one-turn owner-only credential file, with no ambient token', () => {
    const home = mkdtempSync(join(tmpdir(), 'f325-credential-'));
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    try {
      const binding = prepareAgyNativeCredentialFile(home, {
        CAT_CAFE_API_URL: 'http://127.0.0.1:3012',
        CAT_CAFE_INVOCATION_ID: 'inv-1',
        CAT_CAFE_CALLBACK_TOKEN: 'secret-1',
      });
      assert.equal(binding.apiUrl, 'http://127.0.0.1:3012');
      assert.match(binding.path, /cat-cafe-credentials\/.+\.json$/);
      assert.deepEqual(JSON.parse(readFileSync(binding.path, 'utf8')), {
        invocationId: 'inv-1',
        callbackToken: 'secret-1',
      });
      assert.equal(lstatSync(binding.path).mode & 0o077, 0);
      binding.dispose();
      assert.throws(() => lstatSync(binding.path), /ENOENT/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('native MCP credential file refuses incomplete or remote callback authority', () => {
    const home = mkdtempSync(join(tmpdir(), 'f325-credential-'));
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    try {
      for (const env of [
        { CAT_CAFE_API_URL: 'http://127.0.0.1:3012', CAT_CAFE_INVOCATION_ID: 'inv-1' },
        { CAT_CAFE_API_URL: 'https://example.com', CAT_CAFE_INVOCATION_ID: 'inv-1', CAT_CAFE_CALLBACK_TOKEN: 's' },
      ]) {
        assert.throws(() => prepareAgyNativeCredentialFile(home, env), /credential|callback/i);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('callback-scope', () => {
  test('ordinary Native callbacks share owner authentication without a provider tool shortlist', async () => {
    const registry = new InvocationRegistry();
    const auth = await registry.create('owner', 'gemini38', 'thread');
    const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
    const app = Fastify();
    registerCallbackAuthHook(app, registry);
    const routes = [
      ['GET', '/api/callbacks/thread-context'],
      ['GET', '/api/callbacks/search-evidence'],
      ['POST', '/api/callbacks/post-message'],
    ];
    for (const [method, url] of routes)
      app.route({
        method,
        url,
        handler: async (request) => ({ catId: request.callbackAuth.catId, threadId: request.callbackAuth.threadId }),
      });
    try {
      for (const [method, url] of routes) {
        const response = await app.inject({ method, url, headers });
        assert.equal(response.statusCode, 200, url);
        assert.deepEqual(response.json(), { catId: 'gemini38', threadId: 'thread' });
        assert.notEqual(
          (await app.inject({ method, url, headers: { ...headers, 'x-callback-token': 'foreign-token' } })).statusCode,
          200,
        );
      }
    } finally {
      await app.close();
    }
  });

  test('explicit callback policy persists only exact callback paths', () => {
    const policy = { mode: 'callback_allowlist', allowedCallbackRoutes: ['GET /api/callbacks/thread-context'] };
    assert.deepEqual(normalizeToolExecutionPolicy(policy), policy);
    assert.deepEqual(parseToolExecutionPolicy(JSON.stringify(policy)), policy);
    assert.equal(toolExecutionPolicyDenial(policy, 'GET /api/callbacks/thread-context?limit=40'), null);
    for (const path of [
      'POST /api/callbacks/post-message',
      'POST /api/callbacks/thread-context',
      'GET /api/plugin-manager/plugins',
    ]) {
      assert.equal(toolExecutionPolicyDenial(policy, path).reason, 'callback_allowlist_tool_policy');
    }
    for (const path of [
      'GET /api/callbacks/*',
      'GET /api/callbacks/../post-message',
      'GET /api/plugin-manager/plugins',
    ]) {
      assert.throws(() => normalizeToolExecutionPolicy({ ...policy, allowedCallbackRoutes: [path] }), /callback/i);
    }
  });

  test('a callback-scoped invocation token is denied outside its exact path, including read-policy exemptions', async () => {
    const registry = new InvocationRegistry();
    const auth = await registry.create('owner', 'gemini38', 'thread', undefined, undefined, {
      mode: 'callback_allowlist',
      allowedCallbackRoutes: ['GET /api/callbacks/thread-context'],
    });
    const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
    const app = Fastify();
    await app.register(async (scope) => {
      registerCallbackAuthHook(scope, registry, { enforceToolExecutionPolicy: false });
      scope.get('/api/callbacks/thread-context', async () => ({ allowed: true }));
      scope.post('/api/callbacks/post-message', async () => ({ escaped: true }));
      scope.get('/api/plugin-manager/plugins', async () => ({ escaped: true }));
    });
    try {
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/callbacks/thread-context', headers })).statusCode,
        200,
      );
      for (const [method, url] of [
        ['POST', '/api/callbacks/post-message'],
        ['GET', '/api/plugin-manager/plugins'],
      ]) {
        const response = await app.inject({ method, url, headers });
        assert.equal(response.statusCode, 403, url);
        assert.equal(response.json().reason, 'callback_allowlist_tool_policy');
      }
    } finally {
      await app.close();
    }
  });
});

describe('skills', () => {
  function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'native-skills-'));
    const profileHome = join(root, 'profile'),
      workspace = join(root, 'workspace'),
      userHome = join(root, 'user');
    for (const dir of [profileHome, workspace, userHome]) mkdirSync(dir);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const skill = (home, name, text) => {
      const path = join(home, '.gemini/skills', name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), text);
      return path;
    };
    return {
      root,
      profileHome,
      workspace,
      userHome,
      skill,
      materialize: () => materializeAgyNativeSkills({ profileHome, workspace, userHome, runtimeRoot: process.cwd() }),
      mounted: (name) => join(profileHome, '.gemini/antigravity-cli/skills', name),
    };
  }

  test('Native sees canonical project and opted-in user skills; project wins and later disable removes its view', async (t) => {
    const f = fixture(t);
    f.skill(f.userHome, 'shared', 'user');
    const project = f.skill(f.workspace, 'shared', 'project');
    f.skill(f.userHome, 'global-only', 'global');
    await f.materialize();
    assert.equal(realpathSync(f.mounted('shared')), realpathSync(project));
    assert.equal(readFileSync(join(f.mounted('global-only'), 'SKILL.md'), 'utf8'), 'global');
    mkdirSync(join(f.workspace, '.cat-cafe'), { recursive: true });
    writeFileSync(
      join(f.workspace, '.cat-cafe/capabilities.json'),
      JSON.stringify({
        version: 2,
        capabilities: [],
        mountRules: [{ name: 'gemini', path: '.gemini/skills', enabled: false }],
      }),
    );
    await f.materialize();
    assert.equal(existsSync(f.mounted('shared')), false);
    assert.equal(existsSync(f.mounted('global-only')), false);
    assert.equal(readFileSync(join(project, 'SKILL.md'), 'utf8'), 'project', 'source is never changed');
  });

  test('Native refuses modified profile skill links and preserves unrelated user files', async (t) => {
    const f = fixture(t);
    f.skill(f.workspace, 'example', 'canonical');
    await f.materialize();
    rmSync(f.mounted('example'));
    symlinkSync(f.root, f.mounted('example'));
    await assert.rejects(f.materialize(), /changed outside|conflict|unexpected/i);
    assert.equal(realpathSync(f.mounted('example')), realpathSync(f.root));
  });

  test('an API crash while publishing skills can be recovered without operator file repair', async (t) => {
    const f = fixture(t);
    f.skill(f.workspace, 'example', 'canonical after restart');
    const moduleUrl = new URL(
      '../dist/domains/cats/services/agents/providers/agy-native/agy-native-skills.js',
      import.meta.url,
    ).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const createLink = fs.symlinkSync;
      fs.symlinkSync = (...args) => { createLink(...args); process.exit(73); };
      syncBuiltinESMExports();
      const { materializeAgyNativeSkills } = await import(process.argv[1]);
      await materializeAgyNativeSkills(JSON.parse(process.argv[2]));
    `,
        moduleUrl,
        JSON.stringify({
          profileHome: f.profileHome,
          workspace: f.workspace,
          userHome: f.userHome,
          runtimeRoot: process.cwd(),
        }),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 73, child.stderr);
    await f.materialize();
    assert.equal(readFileSync(join(f.mounted('example'), 'SKILL.md'), 'utf8'), 'canonical after restart');
  });
});

describe('background-wire', () => {
  test(
    'real AGY single background command ends without PostToolUse and stays unconfirmed, not failed',
    {
      timeout: 60000,
      skip: !resolveCliCommand('agy'),
    },
    async (t) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-background-wire-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });
      const workspace = join(root, 'work');
      mkdirSync(workspace);
      let launched = false;
      server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        let parts = [{ text: 'BACKGROUND-LAUNCHED' }];
        if (body.tools && !launched) {
          launched = true;
          parts = [
            {
              functionCall: {
                name: 'run_command',
                args: {
                  CommandLine: 'sleep 3',
                  WaitMsBeforeAsync: 500,
                  IsDaemon: true,
                  toolSummary: 'Start an isolated short-lived background command',
                },
              },
            },
          ];
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5, totalTokenCount: 30 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const service = new AgyNativeAgentService({
        catId: 'gemini-carbon',
        command: resolveCliCommand('agy'),
        l0CompilerFn: async () => '# Identity\nBackground receipt wire fixture.',
        profile: {
          enabled: true,
          carrier: 'native',
          autoApprove: true,
          model: 'gemini-4-carbon-high',
          profileId: 'gemini-carbon',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
      });
      const events = [];
      for await (const event of service.invoke('Launch the background command, then reply immediately.', {
        workingDirectory: workspace,
        spawnCliOverride: async function* (launch) {
          const settings = launch.args[launch.args.indexOf('--settings') + 1];
          const original = readFileSync(settings, 'utf8');
          writeFileSync(settings, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }));
          try {
            yield* spawnCli({
              ...launch,
              timeoutMs: 30000,
              env: {
                ...launch.env,
                AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                GEMINI_API_KEY: 'fake-wire-key',
                GOOGLE_GEMINI_BASE_URL: baseUrl,
                HTTP_PROXY: 'http://127.0.0.1:9',
                HTTPS_PROXY: 'http://127.0.0.1:9',
                ALL_PROXY: 'http://127.0.0.1:9',
                NO_PROXY: '127.0.0.1,localhost',
              },
            });
          } finally {
            writeFileSync(settings, original);
          }
        },
      }))
        events.push(event);
      const binding = events.find((event) => event.nativeSessionBinding)?.nativeSessionBinding;
      assert.ok(binding, JSON.stringify(events));
      const db = new DatabaseSync(join(binding.profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite'), {
        readOnly: true,
      });
      let approved;
      try {
        approved = db.prepare('SELECT command_json, task_id FROM approved_commands').all();
      } finally {
        db.close();
      }
      assert.equal(approved.length, 1, 'the only run_command never triggers a later hydration hook');
      assert.equal(approved[0].task_id, null, 'projection must not write back a transcript binding');
      const result = events.find((event) => event.type === 'tool_result');
      assert.equal(result?.toolResultStatus, 'unknown', JSON.stringify(events));
      assert.match(result.content, /background.*task/i);
      const diagnostic = events.at(-1)?.metadata?.diagnostics?.agyNative;
      assert.equal(diagnostic.toolResultsConfirmed, false);
      assert.equal(diagnostic.backgroundCommands.length, 1);
      assert.equal(
        events.some((event) => event.semanticEvent?.message?.includes('Native tool results unconfirmed')),
        false,
      );
      assert.equal(
        events.some((event) => event.type === 'error'),
        false,
        JSON.stringify(events),
      );
    },
  );
});

describe('task-data-wire', () => {
  function stringsIn(value) {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(stringsIn);
    return value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];
  }

  test(
    'real AGY task copies bounded stdin data using its actual provider task id',
    {
      timeout: 60000,
      skip: !resolveCliCommand('agy') || !buildAgyDataReceiverCommand(),
    },
    async (t) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-task-data-wire-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });
      const workspace = join(root, 'work');
      mkdirSync(workspace);
      const tailMarker = join(workspace, 'unexpected-shell-tail.txt');
      const quotedMarker = `'${tailMarker.replaceAll("'", `'"'"'`)}'`;
      let phase = 0;
      let taskId;
      const responses = [];
      server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        let parts = [{ text: 'SUMMARY' }];
        if (body.tools) {
          responses.push(...stringsIn(body.contents));
          if (phase === 0) {
            phase = 1;
            parts = [
              {
                functionCall: {
                  name: 'run_command',
                  args: {
                    CommandLine: buildAgyDataReceiverCommand(),
                    WaitMsBeforeAsync: 100,
                    toolSummary: 'Copy nine bytes from stdin',
                  },
                },
              },
            ];
          } else if (phase === 1) {
            phase = 2;
            taskId = responses.map((text) => text.match(/task id:\s*([^\s"'`]+)/i)?.[1]).find(Boolean);
            parts = taskId
              ? [
                  {
                    functionCall: {
                      name: 'manage_task',
                      args: {
                        Action: 'send_input',
                        TaskId: taskId,
                        Input: `continue\nprintf '%s' LEFTOVER > ${quotedMarker}\n`,
                      },
                    },
                  },
                ]
              : [{ text: 'TASK-ID-NOT-REPORTED' }];
          } else parts = [{ text: 'DATA-PROMPT-COMPLETED' }];
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5, totalTokenCount: 30 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const service = new AgyNativeAgentService({
        catId: 'gemini-carbon',
        command: resolveCliCommand('agy'),
        l0CompilerFn: async () => '# Identity\nNative task data fixture.',
        profile: {
          enabled: true,
          carrier: 'native',
          autoApprove: true,
          model: 'gemini-4-carbon-high',
          profileId: 'gemini-carbon',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
      });
      const events = [];
      for await (const event of service.invoke(
        'Copy the nine bytes continue followed by newline through the bounded receiver.',
        {
          invocationId: 'inv-data-task-wire',
          workingDirectory: workspace,
          spawnCliOverride: async function* (launch) {
            const settings = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settings, 'utf8');
            writeFileSync(settings, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }));
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-wire-key',
                  GOOGLE_GEMINI_BASE_URL: baseUrl,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settings, original);
            }
          },
        },
      ))
        events.push(event);
      assert.ok(taskId, `actual task id absent: ${JSON.stringify(responses).slice(-2000)}`);
      assert.equal(
        events.some((event) => event.type === 'error'),
        false,
        JSON.stringify(events),
      );
      const result = responses.find((text) => text.includes(taskId) && text.includes('finished with result:'));
      assert.ok(result?.includes('Command exited with code 0'), JSON.stringify(responses).slice(-3000));
      const logUrl = responses
        .map((text) => text.match(/Task logs are available at:\s*(file:\/\/[^\s]+)/)?.[1])
        .find(Boolean);
      assert.ok(logUrl, 'the real task must expose its log');
      const logPath = realpathSync(fileURLToPath(logUrl));
      const withinRoot = relative(root, logPath);
      assert.ok(withinRoot && !withinRoot.startsWith('..') && !isAbsolute(withinRoot));
      assert.match(readFileSync(logPath, 'utf8'), /continue/);
      assert.equal(existsSync(tailMarker), false, 'excess stdin must not be interpreted by a surviving shell');
    },
  );
});

describe('launch-env', () => {
  test('isolated OAuth uses the native temporary directory for TMPDIR', () => {
    withEnv({ TMPDIR: process.platform === 'win32' ? '/tmp' : undefined }, () => {
      const env = isolatedOAuthEnv('/isolated/profile');
      assert.equal(env.TMPDIR, tmpdir());
      assert.equal(env.TEMP, process.env.TEMP);
      assert.equal(env.TMP, process.env.TMP);
    });
  });

  const proxies = {
    HTTP_PROXY: 'http://proxy.example:8080',
    http_proxy: 'http://lowercase.example:8081',
    HTTPS_PROXY: 'http://proxy.example:8082',
    https_proxy: 'http://lowercase.example:8083',
    ALL_PROXY: 'socks5://proxy.example:1080',
    all_proxy: 'socks5://lowercase.example:1081',
    NO_PROXY: 'localhost,127.0.0.1,::1,.internal.example',
    no_proxy: '',
  };

  function withEnv(values, run) {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    try {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return run();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  test('isolated OAuth preserves configured proxy values without importing account or host authority', () => {
    withEnv(
      {
        ...proxies,
        GEMINI_API_KEY: 'synthetic-api-key',
        GOOGLE_APPLICATION_CREDENTIALS: '/synthetic/credentials.json',
        CAT_CAFE_CALLBACK_TOKEN: ['synthetic', 'callback', 'token'].join('-'),
        AGY_UNRELATED_SECRET: 'synthetic-unrelated-secret',
        NODE_OPTIONS: '--inspect',
      },
      () => {
        const env = isolatedOAuthEnv('/isolated/profile');
        for (const [key, value] of Object.entries(proxies)) assert.equal(env[key], value, key);
        assert.equal(env.HOME, '/isolated/profile');
        assert.equal(env.GEMINI_API_KEY, null);
        assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, null);
        assert.equal(env.CAT_CAFE_CALLBACK_TOKEN, null);
        assert.equal(env.AGY_UNRELATED_SECRET, undefined);
        assert.equal(env.NODE_OPTIONS, null);
      },
    );
  });

  test('isolated OAuth leaves absent proxies unset', () => {
    withEnv(Object.fromEntries(Object.keys(proxies).map((key) => [key, undefined])), () => {
      const env = isolatedOAuthEnv('/isolated/profile');
      for (const key of Object.keys(proxies)) assert.equal(env[key], undefined, key);
    });
  });

  test('account environment cannot execute a Git credential helper through injected configuration', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-account-git-'));
    try {
      const marker = join(root, 'marker.txt');
      const helperFile = join(root, 'helper.cjs');
      const configFile = join(root, 'empty.gitconfig');
      writeFileSync(configFile, '');
      writeFileSync(
        helperFile,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n` +
          "process.stdout.write('username=synthetic\\npassword=synthetic\\n');\n",
      );
      // Git invokes helpers with its shell, including on Windows; quote paths for that shell.
      const shellPath = (value) => `'${value.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`;
      const injection = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: `!${shellPath(process.execPath)} ${shellPath(helperFile)}`,
      };
      const inherited = Object.fromEntries(
        Object.entries(isolatedOAuthEnv(root)).filter(([key, value]) => value !== null && !/^GIT_/i.test(key)),
      );
      const base = {
        ...inherited,
        HOME: root,
        XDG_CONFIG_HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: configFile,
        GIT_CONFIG_SYSTEM: configFile,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: 'false',
      };
      const fill = (env) =>
        spawnSync('git', ['credential', 'fill'], {
          cwd: root,
          env,
          input: 'protocol=https\nhost=synthetic.invalid\n\n',
          encoding: 'utf8',
          timeout: 5000,
        });
      const control = fill({ ...base, ...injection });
      assert.equal(control.status, 0, control.stderr);
      assert.equal(readFileSync(marker, 'utf8'), 'executed', 'control must exercise the actual helper');
      rmSync(marker);

      let rejection;
      try {
        const account = isolatedOAuthEnv(root, injection);
        fill({ ...base, ...Object.fromEntries(Object.entries(account).filter(([key]) => /^GIT_/i.test(key))) });
      } catch (error) {
        rejection = error;
      }
      assert.equal(existsSync(marker), false, 'account-controlled configuration must never execute the helper');
      assert.match(rejection?.message ?? '', /accountEnv refuses/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('account environment rejects the entire Git control namespace, including case variants and future keys', () => {
    for (const key of [
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_PARAMETERS',
      'git_config_parameters',
      'GIT_EXEC_PATH',
      'GIT_SSH',
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_CONFIG_GLOBAL',
      'GIT_TEMPLATE_DIR',
      'GIT_FUTURE_CONTROL',
    ]) {
      assert.throws(() => isolatedOAuthEnv('/isolated/profile', { [key]: 'override' }), /accountEnv refuses/, key);
    }
    assert.equal(
      isolatedOAuthEnv('/isolated/profile', { TZ: 'UTC', CUSTOM_DEV_FLAG: 'enabled' }).CUSTOM_DEV_FLAG,
      'enabled',
    );
  });
});
