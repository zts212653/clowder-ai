import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { z } from 'zod';
import type { AgentAdapterEntry, AgentAdapterOperation } from '../../declared/agent-adapter/agent-adapter-contract.js';

const hostEnvironmentKey =
  /^(?:PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|PWD|INIT_CWD|BASH_ENV|ENV|SHELLOPTS|PSMODULEPATH|__COMPAT_LAYER|(?:CAT_CAFE_|CLOWDER_|NODE_|NPM_|LD_|DYLD_|XDG_).*)$/i;
const nativeLaunchRequest = z.strictObject({
  env: z
    .record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
      z
        .string()
        .max(32767)
        .refine((value) => !value.includes('\0')),
    )
    .optional(),
  serviceTier: z.enum(['standard', 'fast']).optional(),
});

function projectNativeLaunchRequest<Input extends { nativeLaunch?: unknown }>(
  input: Input,
  preferences: AgentAdapterNativeRuntime['launchPreferences'],
) {
  const { nativeLaunch, ...coordinates } = input;
  if (nativeLaunch === undefined || preferences?.source !== 'native_tool') return coordinates;
  const plan = nativeLaunchRequest.parse(nativeLaunch);
  const env = Object.fromEntries(Object.entries(plan.env ?? {}).filter(([key]) => !hostEnvironmentKey.test(key)));
  const serviceTier = plan.serviceTier === preferences.serviceTier ? plan.serviceTier : undefined;
  return {
    ...coordinates,
    nativeLaunch: {
      ...(Object.keys(env).length ? { env } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    },
  };
}

/** The resolver provides authorized ports; this projection narrows them to the current action. */
export function projectAgentAdapterPorts(
  entry: AgentAdapterEntry,
  action: AgentAdapterOperation,
  signal: AbortSignal,
  native: AgentAdapterNativeRuntime | undefined,
): AgentAdapterNativeRuntime | undefined {
  if (!native) return;
  const scopedSignal = (requested: AbortSignal) => AbortSignal.any([signal, requested]);
  const inspect = native.inspect?.bind(native);
  if (action === 'detect') return inspect ? { inspect: (requested) => inspect(scopedSignal(requested)) } : undefined;

  if (action === 'listLocalSessions') {
    const list = native.localSessions?.list?.bind(native.localSessions);
    return list ? { localSessions: { list: (limit, requested) => list(limit, scopedSignal(requested)) } } : undefined;
  }
  if (action === 'inspectLocalSession') {
    const inspectSession = native.localSessions?.inspect?.bind(native.localSessions);
    return inspectSession
      ? { localSessions: { inspect: (sessionId, requested) => inspectSession(sessionId, scopedSignal(requested)) } }
      : undefined;
  }

  const sessionAction = action === 'openSession' || action === 'startTurn';
  const capability = 'clientId' in entry ? entry.capabilities : undefined;
  const legacy = !('clientId' in entry);
  const ports: AgentAdapterNativeRuntime = {};
  if (sessionAction || action === 'catalog') ports.openProcess = native.openProcess?.bind(native);
  if ((action === 'catalog' || action === 'options') && entry.operations.includes('catalog')) {
    const readCatalog = native.readCatalog?.bind(native);
    if (readCatalog) ports.readCatalog = (requested) => readCatalog(scopedSignal(requested));
  }
  if (sessionAction && (legacy || capability?.watcher || capability?.watcherPanel)) ports.watcher = native.watcher;
  if (action === 'startTurn' && capability?.liveCompanion) ports.live = native.live;
  if (action === 'openSession') {
    const authorize = native.authorizeAccount?.bind(native);
    if (authorize) ports.authorizeAccount = (proof, requested) => authorize(proof, scopedSignal(requested));
  }
  if (action === 'startTurn' && (legacy || capability?.interaction)) {
    const interact = native.requestInteraction?.bind(native);
    if (interact) ports.requestInteraction = (input, requested) => interact(input, scopedSignal(requested));
  }

  if (!legacy && sessionAction) {
    const preferences = native.launchPreferences;
    if (preferences) ports.launchPreferences = Object.freeze({ ...preferences });
    ports.prepare = native.prepare?.bind(native);
    const run = native.run?.bind(native);
    if (run)
      ports.run = (input, requested) => run(projectNativeLaunchRequest(input, preferences), scopedSignal(requested));
    ports.recordSessionFingerprint = native.recordSessionFingerprint?.bind(native);
  }
  if (!legacy && (sessionAction || action === 'cancel' || action === 'release')) {
    ports.acp = native.acp;
    ports.acpStdio = native.acpStdio;
  }
  if (!legacy && (action === 'input' || action === 'inspectInput') && native.acp?.[action]) {
    ports.acp = native.acp;
  }
  if (!legacy && action === 'startTurn') {
    ports.authorizeTurn = native.authorizeTurn?.bind(native);
    const requestJson = native.requestJson?.bind(native);
    if (requestJson && capability?.remoteHttp) {
      ports.requestJson = (input, requested) => requestJson(input, scopedSignal(requested));
    }
  }
  if (!legacy && action === 'quota') {
    const requestJson = native.requestJson?.bind(native);
    if (requestJson) ports.requestJson = (input, requested) => requestJson(input, scopedSignal(requested));
    const capture = native.terminal?.capture.bind(native.terminal);
    if (capture) ports.terminal = { capture: (input, requested) => capture(input, scopedSignal(requested)) };
  }
  const available = Object.entries(ports).filter(([, port]) => port !== undefined);
  return available.length > 0 ? Object.fromEntries(available) : undefined;
}
