import { mkdir } from 'node:fs/promises';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../../dist/config/codex-account-launch.js';
import { CodexAppServerClient } from '../../dist/domains/cats/services/agents/providers/CodexAppServerClient.js';
import { bindCodexAccountConfiguration } from '../../dist/domains/cats/services/agents/providers/codex-app-server-account-configuration.js';
import { transformCodexEvent } from '../../dist/domains/cats/services/agents/providers/codex-event-transform.js';
import { CODEX_LIVE_DISABLED_FEATURES } from '../../dist/domains/cats/services/agents/providers/codex-live-policy.js';
import { createDirectAgentCarrierSession } from '../../dist/domains/cats/services/agents/providers/DirectAgentCarrierSession.js';
import { resolveCliCommand } from '../../dist/utils/cli-resolve.js';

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
  };
  const args = [
    'app-server',
    '--stdio',
    '--config',
    `model_provider=${JSON.stringify(provider)}`,
    ...Object.entries(providerConfig).flatMap(([key, value]) => [
      '--config',
      `model_providers.${provider}.${key}=${JSON.stringify(value)}`,
    ]),
    '--config',
    'features.respect_system_proxy=false',
    ...CODEX_LIVE_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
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
  const wire = await createDirectAgentCarrierSession(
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
  try {
    for await (const raw of new CodexAppServerClient({ wire }).run({
      thread: options.sessionId ? { kind: 'resume', threadId: options.sessionId } : { kind: 'start' },
      requireExactResume: options.requireExactResume,
      prompt: { kind: 'frozen', prompt },
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      signal: options.signal,
      boundedWatcher: watcher,
      config: watcher.config,
      outputSchema: watcher.outputSchema,
      requiredTools: options.requiredTools,
      beforeProviderLaunch: options.beforeProviderLaunch,
      prepareRequest: (text) => ({
        v: 1,
        message: { body: text },
        nativeInstructions: [{ body: watcher.instructions }],
        runtime: { provider: 'openai', carrier: 'app_server', protocol: 'json_rpc' },
        tools: { finalSurface: 'declared_only', declaredServerNames: [] },
        providerNativeVisibility: 'unknown',
      }),
    })) {
      const mapped = transformCodexEvent(raw, 'codex');
      if (mapped) yield* Array.isArray(mapped) ? mapped : [mapped];
    }
  } finally {
    await wire.close();
  }
  yield { type: 'done', catId: 'codex', timestamp: Date.now() };
}
