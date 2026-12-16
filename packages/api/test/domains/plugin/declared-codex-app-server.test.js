import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import sharp from 'sharp';
import { resolveByAccountRef } from '../../../dist/config/account-resolver.js';
import { writeCatalogAccount } from '../../../dist/config/catalog-accounts.js';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../../../dist/config/codex-account-launch.js';
import { writeCredential } from '../../../dist/config/credentials.js';
import { createCodexAppServerTransport } from '../../../dist/config/native-accounts/codex-app-server-session.js';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterPorts } from '../../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { projectAgentAdapterProcess } from '../../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentAdapterV2Access } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createAgentFilePorts } from '../../../dist/domains/plugin/declared/agent-adapter/agent-file-resources.js';
import { createAgentGeneratedImagePort } from '../../../dist/domains/plugin/declared/agent-adapter/agent-generated-image-port.js';
import {
  createAgentLaunchHome,
  openAgentAccountProfile,
} from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { agentNativeEffectScripts } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-native-effect-scripts.js';
import {
  createAgentOpeningProcess,
  openDeclaredAgentConnection,
} from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { declaredDiscoveryProcess } from '../../../dist/domains/plugin/declared/agent-adapter/launch/declared-discovery-process.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { withScopedCodexControlProcess } from '../../../dist/routes/local-session-readers.js';
import { loadCodexFixturePackage } from '../../helpers/declared-codex-exec.js';
import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

test(
  'the declared App Server keeps one retained native wire across Worker actions and retires its Job',
  { timeout: 120_000 },
  async (t) => {
    const { packageRoot, manifest } = await loadCodexFixturePackage(t);
    const commandHome = await createAgentLaunchHome();
    const previousPath = process.env.PATH;
    const previousData = process.env.CAT_CAFE_DATA_DIR;
    const previousNativeHome = process.env.CODEX_HOME;
    const previousConfig = process.env.CAT_CAFE_CONFIG_ROOT;
    const windows = process.platform === 'win32';
    t.after(async () => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousData;
      if (previousNativeHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousNativeHome;
      if (previousConfig === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = previousConfig;
      await rm(commandHome, { recursive: true, force: true });
    });
    process.env.PATH = [commandHome, dirname(process.execPath), previousPath].join(delimiter);
    process.env.CAT_CAFE_DATA_DIR = commandHome;
    process.env.CAT_CAFE_CONFIG_ROOT = commandHome;
    const nativeHome = await createAgentLaunchHome(commandHome);
    process.env.CODEX_HOME = nativeHome;
    const fixture = join(commandHome, windows ? 'app-server.js' : 'codex');
    const thread = 'fac18ec8-8bb0-4145-a80a-441ace6774c0';
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#48705b' } })
      .png()
      .toBuffer();
    await writeFile(
      fixture,
      [
        ...(windows ? [] : ['#!/usr/bin/env node']),
        "if (process.argv.includes('--version')) { console.log('codex-cli 0.173.0'); process.exit(0); }",
        "const { createInterface } = await import('node:readline');",
        "const { mkdir, readFile, writeFile } = await import('node:fs/promises');",
        "const { join } = await import('node:path');",
        'const nativeHome = process.env.CODEX_HOME;',
        "const config = await readFile(join(nativeHome, 'config.toml'), 'utf8');",
        "const seen = { pid: process.pid, hasKey: process.env.CLOWDER_CODEX_V2_GATEWAY_KEY === 'fixture-gateway-key', cliKey: process.env.OPENAI_API_KEY === 'fixture-cli-key', hasPrivateSlots: Object.keys(process.env).some((name) => name.startsWith('AGENT_ADAPTER_')), argv: process.argv.slice(2), config };",
        "await writeFile(join(nativeHome, 'observed-native.json'), JSON.stringify(seen));",
        `const thread = '${thread}';`,
        'let accountVerified = false;',
        'let apiCredentialActive = false;',
        'const send = (event) => console.log(JSON.stringify(event));',
        'for await (const line of createInterface({input: process.stdin})) {',
        '  const {id, method, params} = JSON.parse(line);',
        "  if (method === 'fixture/observe-served-model') {",
        "    console.error('TRACE codex_api::sse::responses: SSE event: ' + JSON.stringify({type:'response.completed',response:{id:'fixture-response',model:'observed-model',prompt_cache_key:thread,private:'unpublished upstream data'}}));",
        '    continue;',
        '  }',
        "  if (method === 'fixture/complete-turn') {",
        "    send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn',status:'completed'}}});",
        '    continue;',
        '  }',
        '  if (id === undefined) continue;',
        '  const respond = (result) => send({id, result});',
        "  if (method === 'initialize') respond({userAgent:'codex/0.173.0'});",
        "  else if (method === 'config/read') respond({config:{model_provider:'custom',mcp_servers:{}}});",
        "  else if (method === 'configRequirements/read') respond({requirements:null});",
        "  else if (method === 'account/login/start') { if (params.apiKey !== 'fixture-ephemeral-key' || process.env.CODEX_API_KEY) process.exit(23); apiCredentialActive = true; respond({type:'apiKey'}); }",
        "  else if (method === 'account/read') { accountVerified = true; respond({account:apiCredentialActive ? {type:'apiKey'} : null}); }",
        "  else if (method === 'thread/start') respond({thread:{id:thread}});",
        "  else if (method === 'thread/read' && accountVerified && params.threadId === thread) respond({thread:{id:thread,cwd:" +
          JSON.stringify(commandHome) +
          ",preview:'fixture history',updatedAt:1000,status:{type:'idle'},canAcceptDirectInput:true}});",
        "  else if (method === 'thread/resume' && params.threadId === thread) {",
        '    const selectedGateway = seen.argv.includes(\'model_providers.custom.base_url="http://127.0.0.1:9/v1"\');',
        `    if (params.excludeTurns && nativeHome !== ${JSON.stringify(nativeHome)} && (!seen.cliKey || !selectedGateway || seen.argv.some(arg => arg.includes('fixture-cli-key')))) {`,
        "      send({id,error:{code:-32600,message:'missing selected private provider'}});",
        '      continue;',
        '    }',
        '    respond({thread:{id:thread}});',
        '  }',
        "  else if (method === 'thread/list' && accountVerified && params.useStateDbOnly) respond({data:[{id:thread,cwd:" +
          JSON.stringify(commandHome) +
          ",preview:'fixture history',updatedAt:1000}]});",
        "  else if (method === 'thread/goal/get' && accountVerified && params.threadId === thread) respond({goal:null});",
        "  else if (method === 'turn/start') {",
        "    if (params.threadId !== thread || params.input[0].text !== 'frozen App Server prompt') process.exit(24);",
        "    respond({turn:{id:'turn',status:'inProgress',items:[]}});",
        "    const destination = join(nativeHome, 'generated_images', thread);",
        '    await mkdir(destination, {recursive: true});',
        "    const savedPath = join(destination, 'generated-item.png');",
        `    const image = '${png.toString('base64')}';`,
        "    await writeFile(savedPath, Buffer.from(image, 'base64'));",
        "    send({method:'item/completed',params:{threadId:thread,turnId:'stale-turn',item:{type:'imageGeneration',id:'generated-item',status:'completed',savedPath,result:'YQ=='}}});",
        "    send({method:'item/completed',params:{threadId:thread,turnId:'turn',item:{type:'imageGeneration',id:'generated-item',status:'completed',savedPath,result:image}}});",
        "  } else send({id,error:{code:-32601,message:'unexpected fixture method'}});",
        '}',
      ].join('\n'),
      { mode: 0o700 },
    );
    if (windows) await writeFile(join(commandHome, 'codex.cmd'), '@node "%~dp0\\app-server.js" %*\r\n');

    const adapter = manifest.adapters.find(({ id }) => id === 'codex');
    assert.ok(adapter);
    assert.deepEqual([...adapter.carriers].sort(), ['app_server', 'cli']);
    assert.ok(adapter.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
    const plans = adapter.launchPlan;
    const plan = plans.find(({ action, carrier }) => action === 'openSession' && carrier === 'app_server');
    assert.ok(plan);
    const lease = await new ModuleExecutionWorker().lease('declared-codex-app-server');
    t.after(() => lease.close());
    const worker = await (await lease.call('definition', join(packageRoot, 'src', 'index.mjs'), {})).start();
    const version = await declaredDiscoveryProcess({
      action: 'detect',
      plans,
      packageRoot,
      lifetime: t.signal,
      signal: t.signal,
      assertCurrent: async () => {},
      run(params, ports) {
        const openProcess = projectAgentAdapterProcess(ports.openProcess, t.signal, t.signal);
        return worker.actions['codex.detect'](
          { ...params, carrier: 'app_server' },
          { signal: t.signal, nativeRuntime: { openProcess } },
        );
      },
    });
    assert.deepEqual(version, {
      status: 'login-required',
      version: '0.173.0',
      defaultCarrier: 'app_server',
      supportedCarriers: ['app_server', 'cli'],
      supportsNativeTool: { app_server: true, cli: true },
      defaultServiceTier: 'standard',
      defaultServiceTierLabel: '标准',
      configurationMode: 'native',
      requiresSetup: true,
      setupTarget: 'inline',
      setupHint: '请在本机完成 Codex 登录（codex login），或在 ~/.codex/config.toml 配置可用的 provider 与模型。',
    });
    const invocationId = 'fixture-app-server';
    const opening = createAgentOpeningProcess({
      signal: t.signal,
      launch: (signal) =>
        openDeclaredAgentConnection(
          { plan, packageRoot },
          {
            invocationId,
            cwd: commandHome,
            home: nativeHome,
            signal,
            args: ['app-server'],
            recipe: { kind: 'live', configured: {}, inheritedServers: [], effectScripts: agentNativeEffectScripts() },
            env: {
              CODEX_HOME: nativeHome,
              CLOWDER_CODEX_V2_GATEWAY_KEY: 'fixture-gateway-key',
              CLOWDER_AGENT_OBSERVE_SERVED_MODEL: '1',
            },
            assertCurrent: async () => {},
          },
        ),
    });
    const openProcess = projectAgentAdapterProcess(
      async (...args) => {
        const child = await opening.ports.openProcess(...args);
        return {
          ...child,
          stdout: (async function* () {
            // Preserve the real diagnostic forwarding while ordering the
            // fixture's terminal RPC after the diagnostic pipe is observed.
            for await (const line of createInterface({ input: Readable.from(child.stdout) })) {
              yield Buffer.from(line + '\n');
              const result = line.startsWith('{') ? JSON.parse(line).result : undefined;
              const method = line.startsWith('agent-adapter:served-model:')
                ? 'fixture/complete-turn'
                : result?.turn?.status === 'inProgress'
                  ? 'fixture/observe-served-model'
                  : undefined;
              if (method) await child.write(Buffer.from(JSON.stringify({ method }) + '\n'));
            }
          })(),
        };
      },
      t.signal,
      t.signal,
    );
    const { stageProfileFile } = createAgentFilePorts(
      adapter.nativeFileResources,
      { profile: nativeHome },
      async () => {},
    );
    const native = await worker.actions['codex.openSession'](
      {
        sessionId: invocationId,
        processPlanId: plan.id,
        carrier: 'app_server',
        cwd: commandHome,
        instructions: 'fixture identity',
        gatewayProfile: { workspace: commandHome, endpoint: 'http://127.0.0.1:9/v1', direct: true, imported: false },
      },
      { signal: t.signal, nativeRuntime: { openProcess, stageProfileFile } },
    ).finally(opening.seal);
    assert.deepEqual(native, { ok: true, binding: { state: 'bound', nativeSessionId: thread } });
    const published = [];
    const nativeRuntime = projectAgentAdapterPorts(adapter, 'startTurn', t.signal, {
      publishGeneratedImage: createAgentGeneratedImagePort(
        { root: nativeHome, plan },
        thread,
        {
          invocationId,
          generatedImageUploadDir: join(commandHome, 'uploads'),
          recordNativeGeneratedImage(block) {
            published.push(block);
          },
        },
        () => t.signal.throwIfAborted(),
      ),
    });
    const stream = await worker.actions['codex.startTurn'](
      {
        sessionId: invocationId,
        invocationId,
        prompt: 'frozen App Server prompt',
        carrier: 'app_server',
      },
      { signal: t.signal, nativeRuntime },
    );
    const frames = await Array.fromAsync(stream);
    await worker.actions['codex.release']({ sessionId: invocationId, carrier: 'app_server' }, { signal: t.signal });
    assert.deepEqual(frames.at(-1), {
      type: 'done',
      outcome: 'completed',
      nativeTurnEvidence: {
        nativeSessionId: thread,
        servedModel: {
          provider: 'codex',
          carrier: 'app_server',
          eventType: 'response.completed',
          servedModel: 'observed-model',
          servedResponseId: 'fixture-response',
          servedModelSource: 'sse_response_object',
          upstreamSafetyBuffering: undefined,
          upstreamSafetyBufferingFasterModel: undefined,
          upstreamTurnStateLength: undefined,
        },
      },
    });
    assert.doesNotMatch(JSON.stringify(frames), /unpublished upstream data/);
    assert.equal(published.length, 1);
    assert.deepEqual(published[0].provenance.nativeOrigin, {
      provider: 'codex',
      invocationId,
      sessionId: thread,
      turnId: 'turn',
      itemId: 'generated-item',
      blobDigest: 'sha256:' + createHash('sha256').update(png).digest('hex'),
    });
    const observed = JSON.parse(await readFile(join(nativeHome, 'observed-native.json'), 'utf8'));
    assert.equal(observed.hasKey, true);
    assert.equal(observed.hasPrivateSlots, false);
    assert.match(observed.config, /^model_provider = "clowder_gateway"$/m);
    assert.doesNotMatch(observed.config, /fixture-gateway-key/);
    assert.match(observed.argv.join(' '), /--enable realtime_conversation/);
    assert.match(observed.argv.join(' '), /--disable apps/);
    assert.throws(() => process.kill(observed.pid, 0), /ESRCH/);

    const control = await worker.actions['codex.goal'](
      { sessionId: thread, request: { action: 'get' }, carrier: 'app_server' },
      {
        signal: t.signal,
        nativeRuntime: {
          withControlProcess: (signal, run) =>
            withScopedCodexControlProcess(
              { clientId: 'openai', carrier: 'app_server' },
              { invocationId: 'fixture-control', cwd: commandHome, timeoutMs: 20_000 },
              { plan, packageRoot },
              signal,
              run,
            ),
        },
      },
    );
    assert.deepEqual(control, { action: 'get', runtimeSessionId: thread, goal: null });

    const { admission } = officialAgentArchiveFixture('official.agent-codex', adapter.id);
    admission.packageRecord.provenance.dependencyClosure = 'shipped';
    const registry = new SessionImplementationRegistry();
    const catId = 'declared-app-server-history-fixture';
    const previousRoles = catRegistry.getAllConfigs();
    catRegistry.register(catId, {
      id: catId,
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
    });
    t.after(() => {
      catRegistry.reset();
      for (const [id, config] of Object.entries(previousRoles)) catRegistry.register(id, config);
    });
    const access = createAgentAdapterV2Access(
      { readCurrentAuthority: async () => admission },
      {
        agentAdapterV2: () => manifest,
        agentAdapterPackageRoot: () => packageRoot,
        operationActivationSignal: () => t.signal,
        invoke: (_instance, action, params, context) => worker.actions[action](params, context),
      },
      createCodexAppServerTransport(),
    );
    const unregister = access.registerSession(admission, registry);
    t.after(unregister);
    const appServer = registry.resolve(
      { pluginId: admission.instance.pluginId, contributionId: adapter.id },
      { catId },
    );
    const historyScope = { invocationId: 'fixture-app-server-history', cwd: commandHome, timeoutMs: 20_000 };
    const appHistory = await appServer.listLocalSessions({ ...historyScope, limit: 5 });
    assert.deepEqual(
      appHistory.sessions.map(({ sessionId, projectPath, firstPrompt }) => [sessionId, projectPath, firstPrompt]),
      [[thread, commandHome, 'fixture history']],
    );
    const appInspected = await appServer.inspectLocalSession({ ...historyScope, sessionId: thread });
    assert.equal(appInspected.sessionId, thread);
    assert.equal(appInspected.projectPath, commandHome);
    const status = await appServer.nativeControl.requestNativeStatus({
      ...historyScope,
      invocationId: 'fixture-app-server-status',
      sessionId: thread,
    });
    assert.equal(status.source, 'codex_app_server');
    assert.equal(status.runtimeSessionId, thread);
    assert.deepEqual(status.thread, { availability: 'available', status: 'idle', canAcceptDirectInput: true });
    const appNative = JSON.parse(await readFile(join(nativeHome, 'observed-native.json'), 'utf8'));
    assert.equal(appNative.cliKey, false);
    assert.ok(appNative.argv.includes('features.hooks=false'));
    assert.throws(() => process.kill(appNative.pid, 0), /ESRCH/);

    const cli = manifest.adapters.find(({ id }) => id === 'codex');
    const cliVersion = await declaredDiscoveryProcess({
      action: 'detect',
      plans: cli.launchPlan,
      packageRoot,
      signal: t.signal,
      lifetime: t.signal,
      assertCurrent: async () => {},
      run(params, ports) {
        const openProcess = projectAgentAdapterProcess(ports.openProcess, t.signal, t.signal);
        return worker.actions['codex.detect'](params, { signal: t.signal, nativeRuntime: { openProcess } });
      },
    });
    assert.deepEqual(cliVersion, {
      status: 'login-required',
      version: '0.173.0',
      defaultCarrier: 'app_server',
      supportedCarriers: ['app_server', 'cli'],
      supportsNativeTool: { app_server: true, cli: true },
      defaultServiceTier: 'standard',
      defaultServiceTierLabel: '标准',
      configurationMode: 'custom',
      requiresSetup: true,
      setupTarget: 'accounts',
      setupHint:
        '本机 Codex 使用自定义提供方，无法直接用于内置登录成员。请在成员设置中选择独立 API 账号，或恢复官方登录配置后重新检测。',
    });
    const historyPlan = cli.launchPlan.find(({ action }) => action === 'listLocalSessions');
    assert.equal(historyPlan.executable.nativeInput.accountHistoryControl, true);
    const history = await worker.actions['codex.listLocalSessions'](
      { limit: 5 },
      {
        signal: t.signal,
        nativeRuntime: {
          withControlProcess: (signal, run) =>
            withScopedCodexControlProcess(
              { clientId: 'openai', carrier: 'cli' },
              { invocationId: 'fixture-cli-history', cwd: commandHome, timeoutMs: 20_000 },
              { plan: historyPlan, packageRoot },
              signal,
              run,
            ),
        },
      },
    );
    assert.deepEqual(
      history.sessions.map(({ sessionId, projectPath, firstPrompt }) => [sessionId, projectPath, firstPrompt]),
      [[thread, commandHome, 'fixture history']],
    );
    const controlNative = JSON.parse(await readFile(join(nativeHome, 'observed-native.json'), 'utf8'));
    assert.throws(() => process.kill(controlNative.pid, 0), /ESRCH/);
    assert.equal(controlNative.cliKey, false);

    const accountRef = 'fixture-cli-history-account';
    const baseUrl = 'http://127.0.0.1:9/v1';
    writeCatalogAccount(commandHome, accountRef, { clientId: 'openai', authType: 'api_key', baseUrl });
    writeCredential(accountRef, { apiKey: 'fixture-cli-key' }, commandHome);
    const account = resolveByAccountRef(commandHome, accountRef);
    const launch = resolveCodexAccountLaunch(account, { cwd: commandHome });
    const executionHome = resolveCodexApiExecutionHome(launch, baseUrl, commandHome, {});
    await openAgentAccountProfile({ path: executionHome, create: true });
    await writeFile(join(executionHome, 'config.toml'), '');
    const inspectPlan = cli.launchPlan.find(({ action }) => action === 'inspectLocalSession');
    const inspected = await worker.actions['codex.inspectLocalSession'](
      { sessionId: thread },
      {
        signal: t.signal,
        nativeRuntime: {
          withControlProcess: (signal, run) =>
            withScopedCodexControlProcess(
              { clientId: 'openai', carrier: 'cli', accountRef },
              { invocationId: 'fixture-cli-gateway-history', cwd: commandHome, account, timeoutMs: 20_000 },
              { plan: inspectPlan, packageRoot },
              signal,
              run,
            ),
        },
      },
    );
    assert.equal(inspected.sessionId, thread);
    const gatewayNative = JSON.parse(await readFile(join(executionHome, 'observed-native.json'), 'utf8'));
    assert.equal(gatewayNative.hasPrivateSlots, false);
    assert.throws(() => process.kill(gatewayNative.pid, 0), /ESRCH/);

    const privateKeyControl = await worker.actions['codex.goal'](
      { sessionId: thread, request: { action: 'get' }, carrier: 'app_server' },
      {
        signal: t.signal,
        nativeRuntime: {
          async withControlProcess(signal, run) {
            const process = await openDeclaredAgentConnection(
              { plan, packageRoot },
              {
                invocationId: 'fixture-credential-control',
                cwd: commandHome,
                signal,
                args: ['app-server'],
                recipe: { kind: 'control' },
                env: { CODEX_HOME: nativeHome, CODEX_API_KEY: 'fixture-ephemeral-key' },
                assertCurrent: async () => {},
              },
            );
            try {
              return await run({
                process,
                account: { mode: 'api_key', cwd: commandHome, stateDirectory: nativeHome, credentialSlot: true },
              });
            } finally {
              await process.terminate();
            }
          },
        },
      },
    );
    assert.deepEqual(privateKeyControl, control);
    const credentialNative = JSON.parse(await readFile(join(nativeHome, 'observed-native.json'), 'utf8'));
    assert.throws(() => process.kill(credentialNative.pid, 0), /ESRCH/);
  },
);
