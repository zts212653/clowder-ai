import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { captureMemberExecutionPreferences } from '../dist/domains/cats/services/agents/invocation/native-session/member-execution-preferences.js';
import { createRequestGenerationRecorder } from '../dist/domains/cats/services/agents/invocation/request-generation-recorder.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { kimiAdapter as ref } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import './helpers/setup-cat-registry.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { readWindowsJobNamesLinkedToSync } from '../dist/utils/windows-job-execution-links.js';
import { queryWindowsJobStopEvidence, readWindowsJobOwnerRecordsSync } from '../dist/utils/windows-job-owner.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const nativeId = '9d2210ab-3745-471a-bca1-6eb3a2ec9349';
const catId = 'test-kimi-writer';
const model = 'owned-kimi-model';

const fixtureSource = [
  'const {createInterface}=require("node:readline");',
  'const {appendFileSync,existsSync,writeFileSync}=require("node:fs");',
  'const {join}=require("node:path");',
  'const native="' + nativeId + '";',
  'const model="' + model + '";',
  'if(process.argv[2]!=="acp") process.exit(7);',
  'if(process.platform==="win32"){',
  '  const descendant=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},90000)"],{stdio:"ignore",windowsHide:true});',
  '  writeFileSync(join(process.env.KIMI_CODE_HOME,"descendant-pid"),String(descendant.pid));',
  '}',
  'const send = value => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...value})+"\\n");',
  'let server;',
  'createInterface({input:process.stdin}).on("line", async line => {',
  '  const {id,method,params}=JSON.parse(line);',
  '  if(id===undefined)return;',
  '  try {',
  '    if(method==="initialize"){send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true}}}});return;}',
  '    if(method==="session/new" || method==="session/load"){',
  '      if(method==="session/load" && (params.sessionId!==native || existsSync(join(process.env.KIMI_CODE_HOME,"forget-native")))) throw new Error("Unknown native session");',
  '      appendFileSync(join(process.env.KIMI_CODE_HOME,"method-"+method.slice(8)), "fixture");',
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
  'the bundled Kimi Worker asks the owner before writing one file and reopens the exact ACP session',
  { timeout: 90_000 },
  async (t) => {
    const { runtime, registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
    const root = await realpath(projectRoot);
    const bin = join(root, 'bin');
    const home = join(root, 'native-home');
    const work = join(root, 'workspace');
    // The provider nests hashed profile and workspace directories below this root.
    const stateParent = await realpath(tmpdir());
    const state = await mkdtemp(join(stateParent, 'ks-'));
    let member;
    t.after(async () => {
      try {
        await member?.releaseAll('test finished');
      } finally {
        assert.equal(dirname(state), stateParent);
        await rm(state, { recursive: true, force: true, maxRetries: 3 });
      }
    });
    for (const dir of [bin, home, work]) await mkdir(dir);
    await writeFile(join(home, 'config.toml'), 'default_model = "owned-kimi-model"\n');
    const script = join(bin, 'native-kimi-fixture.js');
    await writeFile(script, fixtureSource);
    const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
    const shimSource =
      process.platform === 'win32'
        ? '@node "%~dp0\\native-kimi-fixture.js" %*\r\n'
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
    const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
    const authority = await runtime.inventoryStore.readCurrentAuthority(ref.pluginId);
    assert.equal(authority?.packageRecord?.provenance?.kind, 'catalog');
    assert.equal(authority?.instance?.packageDigest, admission.instance.packageDigest);
    assert.ok(registry.has(ref));
    catRegistry.register(catId, {
      id: catId,
      clientId: 'kimi',
      carrier: 'cli',
      defaultModel: model,
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-kimi/kimi',
      executionApproval: 'ask_user',
    });
    member = new RegisteredSessionAgentService({ catId, ref, registry });
    const owner = { catId, threadId: 'owner-thread', userId: 'owner' };
    const sessionChainStore = new SessionChainStore();
    const session = sessionChainStore.create(owner);
    const transcriptWriter = new TranscriptWriter({ dataDir: state });
    const preparedInvocations = new Set();
    let approvalFailure;
    const decisions = [];
    const windowsJobs = new Map();
    const assertRetired = async (job) => {
      const { record, descendantPid } = job;
      assert.equal((await queryWindowsJobStopEvidence(record)).verdict, 'absent');
      assert.throws(() => process.kill(descendantPid, 0), { code: 'ESRCH' });
      assert.ok(!readWindowsJobOwnerRecordsSync(state).records.some(({ jobName }) => jobName === record.jobName));
    };
    let allow = false;
    const launch = {
      hostSessionId: session.id,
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
      runtimeInteractionPort: {
        async request(prompt) {
          try {
            assert.ok(
              preparedInvocations.has(prompt.owner.invocationId),
              'record native input before requesting approval',
            );
            decisions.push({ owner: prompt.owner, data: JSON.parse(prompt.description).args });
            if (process.platform === 'win32') {
              const { invocationId } = prompt.owner;
              const names = readWindowsJobNamesLinkedToSync(invocationId, state);
              assert.ok(names?.length);
              const { records, invalidPaths } = readWindowsJobOwnerRecordsSync(state);
              assert.deepEqual(invalidPaths, []);
              const linked = records.filter(({ jobName }) => names.includes(jobName));
              assert.equal(linked.length, names.length, 'each Job link names its durable owner');
              const observed = await Promise.all(
                linked.map(async (record) => ({ record, evidence: await queryWindowsJobStopEvidence(record) })),
              );
              assert.ok(
                observed.every(({ evidence }) => evidence.verdict === 'present' || evidence.verdict === 'absent'),
              );
              const active = observed.filter(({ evidence }) => evidence.verdict === 'present');
              assert.equal(active.length, 1, 'only the provider Job may be live when approval is requested');
              const [{ record, evidence }] = active;
              assert.ok(evidence.activeProcesses >= 3, 'the Job owns the host and provider tree');
              const descendantPid = Number(await readFile(join(home, 'descendant-pid'), 'utf8'));
              assert.ok(descendantPid > 0);
              assert.equal(process.kill(descendantPid, 0), true);
              windowsJobs.set(invocationId, { record, descendantPid });
            }
            return { kind: 'decision', decisionId: allow ? 'allow_once' : 'reject_once' };
          } catch (error) {
            approvalFailure = error;
            throw error;
          }
        },
      },
    };
    const input = { path: 'created.txt', content: 'exact bytes' };
    const invoke = async (
      invocationId,
      sessionId,
      payload = input,
      executionPreferences = launch.executionPreferences,
    ) => {
      const prompt = JSON.stringify(payload);
      const recorder = createRequestGenerationRecorder({
        ...owner,
        invocationId,
        transcriptWriter,
        sessionChainStore,
        snapshot: () => ({
          continuity: { capability: 'unknown', compactionRefs: [] },
          messageSourceRefs: [],
          nativeInstructionSourceRefs: [],
          presentations: [],
        }),
      });
      const scope =
        process.platform === 'win32'
          ? await createWindowsProviderHostScope({
              dataDir: state,
              execution: { ...owner, executionId: invocationId, invocationId },
            })
          : undefined;
      const iterator = bindWindowsProviderHostScope(
        () =>
          member
            .invoke(prompt, {
              ...launch,
              auditContext: { ...owner, invocationId },
              invocationId,
              executionPreferences,
              async beforeProviderLaunch(request) {
                assert.equal(request.message.body, prompt);
                await recorder.recordPrepared(request, { attempt: 1 });
                preparedInvocations.add(invocationId);
              },
              ...(sessionId ? { sessionId } : {}),
            })
            [Symbol.asyncIterator](),
        scope,
      );
      try {
        const messages = await Array.fromAsync({ [Symbol.asyncIterator]: () => iterator });
        assert.ifError(approvalFailure);
        return messages;
      } finally {
        await iterator.return?.();
        if (scope) {
          assert.equal(await scope.close(), true);
          scope.clearEvidence();
        }
      }
    };
    const declined = await invoke('initial-deny');
    assert.equal(declined.at(-1)?.errorCode, undefined, declined.find(({ type }) => type === 'error')?.error);
    const oldId = declined.at(-1)?.metadata?.sessionId;
    assert.equal(oldId, nativeId);
    assert.equal(await readFile(join(home, 'method-new'), 'utf8'), 'fixture');
    await assert.rejects(readFile(join(work, input.path)), { code: 'ENOENT' });
    const warm = await invoke('warm-deny', oldId);
    assert.equal(warm.at(-1)?.errorCode, undefined, warm.find(({ type }) => type === 'error')?.error);
    assert.equal(warm.at(-1)?.metadata?.sessionId, nativeId);
    assert.equal(await readFile(join(home, 'method-load'), 'utf8'), 'fixture');
    const originalJob = windowsJobs.get('initial-deny');
    if (process.platform === 'win32') {
      assert.ok(originalJob);
      assert.notEqual(windowsJobs.get('warm-deny')?.record.jobName, originalJob.record.jobName);
      assert.deepEqual(readWindowsJobNamesLinkedToSync('initial-deny', state), []);
      assert.deepEqual(readWindowsJobNamesLinkedToSync('warm-deny', state), []);
      await assertRetired(originalJob);
      await assertRetired(windowsJobs.get('warm-deny'));
    }
    await member.releaseAll('verify durable reopen');
    if (originalJob) await assertRetired(originalJob);
    allow = true;
    const resumed = await invoke('exact-resume', oldId);
    assert.equal(resumed.at(-1)?.errorCode, undefined, resumed.find(({ type }) => type === 'error')?.error);
    assert.equal(resumed.at(-1)?.metadata?.sessionId, nativeId);
    assert.equal(await readFile(join(home, 'method-load'), 'utf8'), 'fixturefixture');
    assert.equal(await readFile(join(work, input.path), 'utf8'), input.content);
    const resumedJob = windowsJobs.get('exact-resume');
    if (originalJob) {
      assert.ok(resumedJob);
      assert.notEqual(resumedJob.record.jobName, originalJob.record.jobName, 'cold resume owns a new Job');
    }
    const afterRevocation = { path: 'revoked.txt', content: 'never write' };
    const revoked = await invoke('revoked-workspace-grant', oldId, afterRevocation, {
      ...launch.executionPreferences,
      workspaceWriteApproval: undefined,
    });
    assert.ok(revoked.at(-1)?.errorCode, 'an ACP session cannot keep approved tools after revocation');
    await assert.rejects(readFile(join(work, afterRevocation.path)), { code: 'ENOENT' });
    assert.equal(decisions.length, 3);
    assert.ok(decisions.every(({ data }) => data.target === join(work, input.path) && data.content === input.content));
    await member.releaseAll('verify final Job retirement');
    if (resumedJob) await assertRetired(resumedJob);
    await writeFile(join(home, 'forget-native'), 'fixture');
    const unavailable = await invoke('missing-exact-resume', oldId);
    assert.ok(unavailable.at(-1)?.errorCode, 'a missing exact native ID fails closed');
    assert.equal(await readFile(join(home, 'method-new'), 'utf8'), 'fixture', 'failure cannot create a successor');
    if (resumedJob) {
      assert.deepEqual(readWindowsJobNamesLinkedToSync('missing-exact-resume', state), []);
      assert.deepEqual(readWindowsJobOwnerRecordsSync(state), { records: [], invalidPaths: [] });
      t.diagnostic(
        'Windows: active links covered each turn and live descendant; every turn retired with native absence.',
      );
    }
    assert.ok(
      decisions.every(
        ({ owner }) => owner.userId === 'owner' && owner.threadId === 'owner-thread' && owner.catId === catId,
      ),
    );
  },
);
