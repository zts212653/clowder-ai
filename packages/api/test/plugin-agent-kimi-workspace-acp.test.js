import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { captureMemberExecutionPreferences } from '../dist/domains/cats/services/agents/providers/member-execution-preferences.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveKimiV1Grant } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupAgentAdapterV1Archive } from './helpers/agent-adapter-v1-archive.js';

const archive = process.env.CLOWDER_KIMI_APPROVED_LOCAL_ARCHIVE;
const nativeId = '9d2210ab-3745-471a-bca1-6eb3a2ec9349';
const pluginId = 'official.agent-kimi';
const catId = 'test-kimi-writer';
const model = 'owned-kimi-model';

const fixtureSource = [
  'const {createInterface}=require("node:readline");',
  'const {writeFileSync}=require("node:fs");',
  'const {join}=require("node:path");',
  'const native="' + nativeId + '";',
  'const model="' + model + '";',
  'if(process.argv[2]!=="acp") process.exit(7);',
  'const send = value => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...value})+"\\n");',
  'let server;',
  'createInterface({input:process.stdin}).on("line", async line => {',
  '  const {id,method,params}=JSON.parse(line);',
  '  if(id===undefined)return;',
  '  try {',
  '    if(method==="initialize"){send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true}}}});return;}',
  '    if(method==="session/new" || method==="session/load"){',
  '      if(method==="session/load" && params.sessionId!==native)throw new Error("Unknown native session");',
  '      writeFileSync(join(process.env.KIMI_CODE_HOME,"method-"+method.slice(8)), "fixture");',
  '      [server]=params.mcpServers;',
  '      if(server.name!=="clowder-workspace" || new URL(server.url).hostname!=="127.0.0.1")throw new Error("Unscoped tool");',
  '      send({id,result:{sessionId:native,configOptions:[{id:"model",type:"select",name:"Model",currentValue:model,options:[{value:model,name:model}]}]}});',
  '      return;',
  '    }',
  '    if(method==="session/prompt" && params.sessionId===native){',
  '      const requested=JSON.parse(params.prompt[0].text);',
  '      const target = await fetch(server.url,{method:"POST",headers:{...Object.fromEntries(server.headers.map(x=>[x.name,x.value])), "content-type":"application/json",accept:"application/json, text/event-stream"},',
  '        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"write_workspace_file",arguments:requested}})});',
  '      const result=await target.json();',
  '      if(result.error || !result.result?.content?.[0]?.text)throw new Error("Host write fixture rejected");',
  '      send({method:"session/update",params:{sessionId:native,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:result.result.content[0].text}}}});',
  '      send({id,result:{stopReason:"end_turn"}});return;',
  '    }',
  '    throw new Error("Unknown local ACP method");',
  '  } catch(error) { send({id,error:{code:-32603,message:error.message}}); }',
  '});',
].join('\n');

test(
  'the approved Kimi Worker asks the owner before writing one file and reopens the exact ACP session',
  { skip: !archive, timeout: 90_000 },
  async (t) => {
    const registry = new SessionImplementationRegistry();
    const { runtime, manager } = await setupAgentAdapterV1Archive(t, registry, resolveKimiV1Grant);
    const root = await realpath(runtime.projectRoot);
    const bin = join(root, 'bin');
    const home = join(root, 'native-home');
    const work = join(root, 'workspace');
    const state = join(root, 'host-state');
    for (const dir of [bin, home, work, state]) await mkdir(dir);
    await writeFile(join(home, 'config.toml'), 'default_model = "owned-kimi-model"\n');
    const script = join(bin, 'native-kimi-fixture.cjs');
    await writeFile(script, fixtureSource);
    const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
    const shimSource =
      process.platform === 'win32'
        ? '@echo off\r\n"' + process.execPath + '" "%~dp0native-kimi-fixture.cjs" %*\r\n'
        : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n';
    await writeFile(shim, shimSource, { mode: 0o700 });
    for (const [key, value] of [
      ['PATH', bin + delimiter + process.env.PATH],
      ['KIMI_CODE_HOME', home],
      ['CAT_CAFE_DATA_DIR', state],
    ]) {
      const before = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
      });
    }
    invalidateCliCommand('kimi');
    t.after(() => invalidateCliCommand('kimi'));
    assert.equal(await realpath(resolveCliCommand('kimi')), await realpath(shim));
    const digest =
      'sha512-' +
      createHash('sha512')
        .update(await readFile(archive))
        .digest('base64');
    assert.equal(
      digest,
      'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==',
    );
    await manager.install({ source: { kind: 'local-archive', path: archive } });
    const { plugin } = await manager.get(pluginId);
    await manager.setEnabled(pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision });
    const ref = { pluginId, contributionId: 'kimi' };
    const member = new RegisteredSessionAgentService({ catId, ref, registry });
    t.after(() => member.releaseAll('test finished'));
    const decisions = [];
    let allow = false;
    const launch = {
      hostSessionId: 'durable-owned-fixture',
      workingDirectory: work,
      systemPrompt: 'Kimi approved workspace fixture',
      executionAccountProjectRoot: root,
      executionPreferences: captureMemberExecutionPreferences(catId, {
        clientId: 'kimi',
        carrier: 'cli',
        defaultModel: model,
        agentProvider: 'plugin:official.agent-kimi/kimi',
        configurationSource: 'native_tool',
        executionApproval: 'ask_user',
      }),
      signal: t.signal,
      auditContext: { catId, threadId: 'owner-thread', userId: 'owner', invocationId: 'approved-invocation' },
      runtimeInteractionPort: {
        async request(prompt) {
          decisions.push({ owner: prompt.owner, data: JSON.parse(prompt.description) });
          return { kind: 'decision', decisionId: allow ? 'allow' : 'deny' };
        },
      },
    };
    const input = { path: 'created.txt', content: 'exact bytes' };
    const invoke = (invocationId, sessionId) =>
      Array.fromAsync(
        member.invoke(JSON.stringify(input), { ...launch, invocationId, ...(sessionId ? { sessionId } : {}) }),
      );
    const declined = await invoke('initial-deny');
    assert.equal(declined.at(-1)?.errorCode, undefined, declined.find(({ type }) => type === 'error')?.error);
    const oldId = declined.at(-1)?.metadata?.sessionId;
    assert.equal(oldId, nativeId);
    assert.equal(await readFile(join(home, 'method-new'), 'utf8'), 'fixture');
    await assert.rejects(readFile(join(work, input.path)), { code: 'ENOENT' });
    await member.releaseAll('verify durable reopen');
    allow = true;
    const resumed = await invoke('exact-resume', oldId);
    assert.equal(resumed.at(-1)?.errorCode, undefined, resumed.find(({ type }) => type === 'error')?.error);
    assert.equal(resumed.at(-1)?.metadata?.sessionId, nativeId);
    assert.equal(await readFile(join(home, 'method-load'), 'utf8'), 'fixture');
    assert.equal(await readFile(join(work, input.path), 'utf8'), input.content);
    const afterRevocation = { path: 'revoked.txt', content: 'never write' };
    const revoked = await Array.fromAsync(
      member.invoke(JSON.stringify(afterRevocation), {
        ...launch,
        sessionId: oldId,
        invocationId: 'revoked-workspace-grant',
        executionPreferences: { ...launch.executionPreferences, workspaceWriteApproval: undefined },
      }),
    );
    assert.ok(revoked.at(-1)?.errorCode, 'an ACP session cannot keep approved tools after revocation');
    await assert.rejects(readFile(join(work, afterRevocation.path)), { code: 'ENOENT' });
    assert.equal(decisions.length, 2);
    assert.deepEqual(
      decisions.map(({ data }) => data),
      [
        { target: join(work, input.path), content: input.content },
        { target: join(work, input.path), content: input.content },
      ],
    );
    assert.ok(
      decisions.every(
        ({ owner }) => owner.userId === 'owner' && owner.threadId === 'owner-thread' && owner.catId === catId,
      ),
    );
  },
);
