import { mkdir } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../../dist/config/codex-account-launch.js';
import { projectSessionEvent } from '../../dist/domains/cats/services/agents/session-contract/event-projection.js';
import { watcherOpenPort, watcherTurnPort } from '../../dist/domains/concierge/watcher/agent/watcher-adapter-ports.js';
import { createDirectJsonRpcSession } from '../../dist/infrastructure/managed-runner/direct-json-rpc-session.js';
import { resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { loadBundledCodexFixture, loadCodexReadonlyFeatures } from './bundled-codex-live-fixture.mjs';
import { bindCodexAccountConfiguration } from './codex-control-account.js';

/** Real isolated CLI fixture. The synthetic Responses endpoint always stays on loopback. */
export async function* runWatcherFixtureCarrier(prompt, options, hooks = {}) {
  const cwd = options.workingDirectory;
  const watcher = options.boundedWatcher;
  const endpoint = new URL(options.callbackEnv.OPENAI_BASE_URL);
  if (!cwd || endpoint.protocol !== 'http:' || !['127.0.0.1', '127.0.0.2'].includes(endpoint.hostname)) {
    throw new Error('Watcher fixture requires an isolated loopback provider');
  }
  const executable = resolveCliCommand('codex');
  if (!executable) throw new Error('Watcher fixture executable unavailable');
  const descriptor = resolveCodexAccountLaunch({ id: 'codex', authType: 'api_key' }, { cwd });
  const home = resolveCodexApiExecutionHome(descriptor, endpoint.href, cwd, process.env);
  await mkdir(home, { recursive: true });
  const provider = hooks.providerId ?? 'custom';
  // Keep fixture model capabilities deterministic across installed CLI versions.
  const model = hooks.model ?? 'gpt-5.3-codex';
  const providerConfig = {
    name: 'fixture',
    base_url: endpoint.href,
    env_key: 'OPENAI_API_KEY',
    wire_api: 'responses',
    requires_openai_auth: false,
    supports_websockets: false,
  };
  const args = [
    'app-server',
    '--config',
    `model_provider=${JSON.stringify(provider)}`,
    ...Object.entries(providerConfig).flatMap(([key, value]) => [
      '--config',
      `model_providers.${provider}.${key}=${JSON.stringify(value)}`,
    ]),
    '--config',
    'features.respect_system_proxy=false',
    ...(await loadCodexReadonlyFeatures(options.signal)).flatMap((feature) => ['--disable', feature]),
    '--disable',
    'multi_agent',
    '--enable',
    'code_mode_host',
    '--config',
    'agents.enabled=false',
    '--config',
    'features.multi_agent_v2={enabled=false,disable_native_tools=true}',
    '--config',
    'web_search="disabled"',
    '--config',
    'project_doc_max_bytes=0',
    '--config',
    'skills.include_instructions=false',
    '--config',
    'orchestrator.skills.enabled=false',
    '--config',
    'orchestrator.mcp.enabled=false',
    '--config',
    'features.enable_request_compression=false',
    '--config',
    `model=${JSON.stringify(model)}`,
    ...(hooks.codeMode ? ['--enable', 'code_mode', '--enable', 'code_mode_only'] : []),
  ];
  const bundle = await loadBundledCodexFixture(options.signal);
  let wire;
  let worker;
  try {
    const entry = (await bundle.load('index.mjs')).default;
    worker = await entry.create().start();
    wire = await createDirectJsonRpcSession(
      {
        command: executable,
        args,
        cwd,
        signal: options.signal,
        invocationId: options.invocationId,
        inheritParentEnv: false,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: home,
          CODEX_SQLITE_HOME: home,
          TMP: home,
          TEMP: home,
          TMPDIR: home,
          OPENAI_API_KEY: options.callbackEnv.OPENAI_API_KEY,
          NO_PROXY: '127.0.0.1,localhost,::1',
        },
      },
      { executionOwner: options.auditContext },
    );
    // The synthetic outer proxy belongs only to the Host upstream hop.
    bindCodexAccountConfiguration(wire, { env: hooks.proxyEnv });
    hooks.onProcess?.(wire.pid);
    const signal = options.signal ?? new AbortController().signal;
    const sessionId = options.invocationId ?? 'watcher-fixture';
    const stdout = new PassThrough();
    const exited = Promise.withResolvers();
    const publish = (message) => stdout.write(Buffer.from(JSON.stringify(message) + '\n'));
    const pump = (async () => {
      try {
        for await (const frame of wire.read()) publish(frame);
      } finally {
        stdout.end();
        exited.resolve();
      }
    })();
    void pump.catch(() => {});
    const opened = await worker.actions.openSession(
      {
        sessionId,
        cwd,
        model,
        nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' },
        ...(options.sessionId ? { resume: { nativeSessionId: options.sessionId } } : {}),
      },
      {
        signal,
        nativeRuntime: {
          authorizeAccount: async () => true,
          watcher: watcherOpenPort(
            {
              ...watcher,
              config: {
                model_provider: provider,
                model_providers: { [provider]: providerConfig },
                ...watcher.config,
              },
              configureProvider: () =>
                watcher.configureProvider({
                  config: { model_provider: provider, model_providers: { [provider]: providerConfig } },
                  account: { type: 'chatgpt' },
                  transportEnv: hooks.proxyEnv ?? {},
                }),
            },
            hooks.proxyEnv ?? {},
            () => !signal.aborted,
            hooks.disabledMcpServers,
          ),
          async openProcess() {
            return {
              stdout,
              stderr: (async function* () {})(),
              exit: (async function* () {
                await exited.promise;
              })(),
              async write(bytes) {
                const message = JSON.parse(Buffer.from(bytes).toString('utf8'));
                // Only the test account proof is synthetic. The established CLI wire still owns native thread and tool receipts.
                if (message.method === 'account/read')
                  publish({
                    id: message.id,
                    result: {
                      account: { type: 'chatgpt', email: 'watcher-fixture@example.invalid' },
                      userId: 'watcher-fixture',
                      workspaceRouting: { chatgptAccountId: 'fixture-workspace' },
                    },
                  });
                else await wire.write(message);
              },
              endInput: () => wire.close(),
              terminate: () => wire.close(),
            };
          },
        },
      },
    );
    if (!opened.ok) throw new Error(opened.reason ?? 'Watcher Worker open rejected');
    const nativeId = opened.binding?.nativeSessionId;
    if (!nativeId) throw new Error('Watcher Worker did not bind its native session');
    const watcherPort = watcherTurnPort(
      watcher,
      nativeId,
      () => !signal.aborted,
      () =>
        options.beforeProviderLaunch?.({
          v: 1,
          message: { body: prompt },
          nativeInstructions: [{ body: watcher.instructions }],
          runtime: { provider: 'openai', carrier: 'app_server', protocol: 'json_rpc' },
          tools: { finalSurface: 'declared_only', declaredServerNames: [] },
          providerNativeVisibility: 'unknown',
        }),
    );
    let seq = 0;
    const metadata = { provider: 'openai', model };
    const turn = { invocationId: sessionId, nativeTurnId: sessionId };
    for await (const raw of worker.actions.startTurn(
      {
        sessionId,
        invocationId: sessionId,
        prompt,
        requiredTools: options.requiredTools,
      },
      { signal, nativeRuntime: { watcher: watcherPort } },
    )) {
      yield* projectSessionEvent(
        { ...raw, scope: raw.type === 'native_bound' ? 'session' : 'turn', sessionId, seq: ++seq, turn },
        { catId: 'codex', metadata },
      );
    }
  } finally {
    try {
      await worker?.stop();
    } finally {
      try {
        await wire?.close();
      } finally {
        await bundle.close();
      }
    }
  }
}
