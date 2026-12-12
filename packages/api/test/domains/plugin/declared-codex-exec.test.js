import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { writeCatalogAccount } from '../../../dist/config/catalog-accounts.js';
import { writeCredential } from '../../../dist/config/credentials.js';
import { createAgentLaunchHome } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { declaredCodexExecFixture } from '../../helpers/declared-codex-exec.js';

test(
  'Codex Exec observes its rollout after the native process retires, and retains the existing profile',
  { timeout: 45_000 },
  async (t) => {
    const exec = await declaredCodexExecFixture(t, { worker: true });
    const root = await createAgentLaunchHome();
    const previousPath = process.env.PATH;
    const previousData = process.env.CAT_CAFE_DATA_DIR;
    const windows = process.platform === 'win32';
    t.after(async () => {
      process.env.PATH = previousPath;
      if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousData;
      await rm(root, { recursive: true, force: true });
    });
    process.env.PATH = [root, dirname(process.execPath), previousPath].join(delimiter);
    process.env.CAT_CAFE_DATA_DIR = root;
    const profileHome = await createAgentLaunchHome(root);
    const fakePath = join(root, windows ? 'fixture-codex.js' : 'codex');
    const nativeId = 'f6a85b5c-52b5-40c0-975f-d388957afde1';
    const program = [
      ...(windows ? [] : ['#!/usr/bin/env node']),
      "import {mkdir,writeFile} from 'node:fs/promises';",
      "import {join} from 'node:path';",
      "const prompt = Buffer.concat(await Array.fromAsync(process.stdin)).toString('utf8');",
      'const home = process.env.CODEX_HOME;',
      "await mkdir(join(home,'sessions'),{recursive:true});",
      "const event = (payload) => ({type:'event_msg',timestamp:new Date().toISOString(),payload});",
      "const rollout = [{type:'session_meta',payload:{id:'" +
        nativeId +
        "'}}, event({type:'task_started',turn_id:'turn'}), event({type:'user_message',message:prompt}), event({type:'token_count',info:{model_context_window:64000,last_token_usage:{input_tokens:32}}}), event({type:'task_complete',turn_id:'turn'})];",
      "await writeFile(join(home,'sessions','rollout-" +
        nativeId +
        ".jsonl'), rollout.map(value => JSON.stringify(value)).join('\\n') + '\\n');",
      "await writeFile(join(home,'observed.json'),JSON.stringify({home,prompt,args:process.argv.slice(2),pid:process.pid}));",
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + nativeId + "'}));",
      "console.log(JSON.stringify({type:'turn.started',turn_id:'turn'}));",
      'await new Promise(resolve => setTimeout(resolve,250));',
      "console.log(JSON.stringify({type:'turn.completed',turn_id:'turn',usage:{input_tokens:11}}));",
      'await new Promise(resolve => setTimeout(resolve,15000));',
    ].join('\n');
    await writeFile(fakePath, program, { mode: 0o700 });
    if (windows) await writeFile(join(root, 'codex.cmd'), '@node "%~dp0\\fixture-codex.js" %*\r\n');
    let record;
    const warnings = [];
    const instructions = 'fixture instructions';
    const session = { sessionId: 'fixture-session', invocationId: 'fixture', prompt: 'frozen prompt', instructions };
    const hostContext = {
      cwd: root,
      roleId: 'fixture',
      model: 'gateway/deepseek-flash',
      instructions: 'fixture instructions',
      nativeAccountHome: { path: profileHome },
      nativePreferences: { executionPreferences: { nativeAuthentication: true } },
      nativeSettings: { contextWindowTokens: 64000, autoCompactTokenLimit: 58000 },
      livenessProbe: { sampleIntervalMs: 25, softWarningMs: 50, stallAutoKill: false },
      onLivenessWarning: (warning) => warnings.push(warning),
    };
    assert.deepEqual(await exec.open(session, hostContext), { ok: true, binding: { state: 'pending_first_input' } });
    const result = await exec.turn(session, {
      ...hostContext,
      async recordPreparedWorkerTurn(native, facts) {
        record = { native, facts };
      },
    });
    assert.equal(record.native, 'fixture instructions');
    assert.deepEqual(result.at(-1), {
      type: 'done',
      outcome: 'completed',
      messageUsage: { inputTokens: 11, contextWindowSize: 64000, contextUsedTokens: 32 },
    });
    assert.ok(warnings.some(({ level }) => level === 'alive_but_silent'));
    const observed = JSON.parse(await readFile(join(profileHome, 'observed.json'), 'utf8'));
    assert.equal(observed.home, profileHome);
    assert.equal(observed.prompt, session.prompt);
    assert.ok(observed.args.includes('model_context_window=64000'));
    assert.throws(() => process.kill(observed.pid, 0), /ESRCH/);
  },
);

test(
  'scoped Exec admits only the tool grant and retires the private profile after process exit',
  { timeout: 90_000 },
  async (t) => {
    const exec = await declaredCodexExecFixture(t, { worker: true });
    const root = await createAgentLaunchHome();
    const previousPath = process.env.PATH;
    const previousConfig = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    t.after(async () => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousConfig === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previousConfig;
      await rm(root, { recursive: true, force: true });
    });
    process.env.PATH = [root, dirname(process.execPath), previousPath].join(delimiter);
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const windows = process.platform === 'win32';
    const fixture = join(root, windows ? 'fixture-scoped.js' : 'codex');
    const observedPath = join(root, 'native.json');
    const nativeId = '893d8406-bc33-4dcf-9ca9-bb27a63a185e';
    await writeFile(
      fixture,
      [
        ...(windows ? [] : ['#!/usr/bin/env node']),
        "import { writeFile } from 'node:fs/promises';",
        "const text = Buffer.concat(await Array.fromAsync(process.stdin)).toString('utf8');",
        'const env = process.env;',
        'const args = process.argv.slice(2);',
        'await writeFile(' +
          JSON.stringify(observedPath) +
          ", JSON.stringify({text, args, pid: process.pid, home: env.CODEX_HOME, sqlite: env.CODEX_SQLITE_HOME, selected: env.OPENAI_API_KEY === 'fixture-scoped-key', toolTokenInCli: Boolean(env.CLOWDER_PLUGIN_ACTION_TOKEN)}));",
        "console.log(JSON.stringify({type:'thread.started',thread_id:" + JSON.stringify(nativeId) + '}));',
        "console.log(JSON.stringify({type:'turn.started',turn_id:'turn'}));",
        "console.log(JSON.stringify({type:'turn.completed',turn_id:'turn',usage:{input_tokens:9}}));",
      ].join('\n'),
      { mode: 0o700 },
    );
    if (windows) await writeFile(join(root, 'codex.cmd'), '@node "%~dp0\\fixture-scoped.js" %*\r\n');

    const accountRef = 'fixture-scoped';
    const endpoint = 'http://127.0.0.1:14512/v1';
    writeCatalogAccount(root, accountRef, { clientId: 'openai', authType: 'api_key', baseUrl: endpoint });
    writeCredential(accountRef, { apiKey: 'fixture-scoped-key' }, root);
    const session = {
      sessionId: 'scoped-turn',
      invocationId: 'scoped-turn',
      instructions: 'private role',
      prompt: 'frozen scoped prompt',
    };
    const records = [];
    let revoked = false;
    const hostContext = {
      cwd: root,
      roleId: 'fixture',
      model: 'gateway/scoped-model',
      instructions: session.instructions,
      invocationId: session.invocationId,
      toolExecutionPolicy: { mode: 'plugin_native', memberSession: { sessionId: 'member', generation: 1 } },
      executionAccount: { accountRef, authType: 'api_key' },
      nativeAccountHome: { path: root, prepareEnvironment: () => ({ env: { OPENAI_BASE_URL: endpoint } }) },
      profileProjectRoot: root,
      scopedMemberLaunch: {
        sandbox: { kind: 'scoped-member', workspaceRoot: root },
        async assertCurrent() {
          if (revoked) throw new Error('fixture grant revoked');
        },
        server: {
          name: 'single.mcp',
          command: process.execPath,
          args: ['scoped-server.mjs'],
          workingDirectory: root,
          env: { CLOWDER_PLUGIN_ACTION_TOKEN: 'fixture-tool-token' },
        },
      },
      nativeMcp: {
        callbackEnv: {
          CAT_CAFE_THREAD_ID: 'fixture-thread',
          CAT_CAFE_CAT_ID: 'fixture',
          CAT_CAFE_INVOCATION_ID: session.invocationId,
          CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback',
        },
      },
      async recordPreparedWorkerTurn(instructions, facts) {
        records.push({ instructions, facts });
      },
    };
    assert.deepEqual(await exec.open(session, hostContext), { ok: true, binding: { state: 'pending_first_input' } });
    revoked = true;
    await assert.rejects(exec.turn(session, hostContext), /fixture grant revoked/);
    await assert.rejects(stat(observedPath), { code: 'ENOENT' });
    revoked = false;
    const result = await exec.turn(session, hostContext);
    assert.deepEqual(result.at(-1), { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 9 } });
    assert.equal(
      result.some(({ type }) => type === 'native_bound'),
      false,
    );
    assert.equal(records[0].instructions, 'private role');
    assert.deepEqual(records[0].facts.declaredServerNames, ['single.mcp']);
    const native = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.equal(native.text, session.prompt);
    assert.equal(native.selected, true);
    assert.equal(native.toolTokenInCli, false);
    assert.equal(native.sqlite, native.home);
    assert.notEqual(native.home, root);
    assert.ok(native.args.includes('features.respect_system_proxy=false'));
    assert.ok(native.args.includes('--ephemeral'));
    assert.doesNotMatch(native.args.join(' '), /fixture-scoped-key|fixture-tool-token|fixture-callback/);
    assert.throws(() => process.kill(native.pid, 0), /ESRCH/);
    await exec.release(session);
    await assert.rejects(stat(native.home), { code: 'ENOENT' });
    if (windows) {
      execFileSync('icacls.exe', [root, '/grant:r', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true, timeout: 10_000 });
    } else {
      await chmod(root, 0o755);
    }
    await assert.rejects(exec.open(session, hostContext), /scoped member launch is unavailable/);
  },
);
