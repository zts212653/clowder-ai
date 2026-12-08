import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createAgentLaunchHome } from '../../../dist/domains/plugin/declared/agent-adapter/agent-launch-gatekeeper.js';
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
