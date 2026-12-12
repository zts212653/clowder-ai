import {
  type AgentAdapterEntry,
  type AgentAdapterNativeRuntime,
  type AgentAdapterOperation,
  agentAdapterActiveWorkContinuationSchema,
  agentAdapterCompactionSchema,
  agentAdapterContinuationRequestSchema,
  agentAdapterFileRequestSchema,
  agentAdapterGeneratedImageSchema,
  agentAdapterPreparedInputSchema,
  agentAdapterProfileFileSchema,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';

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
  if (action === 'detect') {
    if (native.openProcess && 'launchPlan' in entry && entry.launchPlan?.some((plan) => plan.action === 'detect'))
      return { openProcess: native.openProcess.bind(native) };
    return inspect ? { inspect: (requested) => inspect(scopedSignal(requested)) } : undefined;
  }

  const withConnection = native.withControlConnection?.bind(native);
  const withProcess = native.withControlProcess?.bind(native);
  if (withProcess && (action === 'listLocalSessions' || action === 'inspectLocalSession'))
    return { withControlProcess: (requested, run) => withProcess(scopedSignal(requested), run) };
  if (withConnection && (action === 'listLocalSessions' || action === 'inspectLocalSession')) {
    return { withControlConnection: (requested, run) => withConnection(scopedSignal(requested), run) };
  }
  if (
    (action === 'listLocalSessions' || action === 'inspectLocalSession') &&
    'launchPlan' in entry &&
    entry.launchPlan?.some((plan) => plan.action === action) &&
    native.openProcess
  ) {
    const open = native.openProcess.bind(native);
    return { openProcess: (input, requested) => open(input, scopedSignal(requested)) };
  }
  if (action === 'listLocalSessions') {
    const list = native.localSessions?.list?.bind(native.localSessions);
    return list ? { localSessions: { list: (limit, requested) => list(limit, scopedSignal(requested)) } } : undefined;
  }
  if (action === 'inspectLocalSession') {
    if (native.stageProfileFile) {
      const stage = native.stageProfileFile.bind(native);
      return {
        stageProfileFile: (input, requested) =>
          stage(agentAdapterProfileFileSchema.parse(input), scopedSignal(requested)),
      };
    }
    const inspectSession = native.localSessions?.inspect?.bind(native.localSessions);
    return inspectSession
      ? { localSessions: { inspect: (sessionId, requested) => inspectSession(sessionId, scopedSignal(requested)) } }
      : undefined;
  }

  if (
    (action === 'goal' ||
      action === 'compact' ||
      action === 'capabilitySource' ||
      action === 'status' ||
      action === 'fork' ||
      action === 'review') &&
    'clientId' in entry &&
    entry.operations.includes(action)
  ) {
    if ((action === 'fork' || action === 'compact') && entry.nativeControls && native.openProcess) {
      const open = native.openProcess.bind(native);
      const publish = action === 'compact' ? native.publishCompaction?.bind(native) : undefined;
      const prepareProfile =
        action === 'compact' &&
        entry.launchPlan?.some(
          ({ action: planAction, mode, executable }) =>
            planAction === action &&
            mode === 'read_only' &&
            executable.source === 'packageNode' &&
            executable.nativeInput?.existingProfile,
        )
          ? native.prepare?.bind(native)
          : undefined;
      return {
        openProcess: (input, requested) => open(input, scopedSignal(requested)),
        ...(prepareProfile && { prepare: (input, requested) => prepareProfile(input, scopedSignal(requested)) }),
        ...(publish && {
          publishCompaction: (event, requested) =>
            publish(agentAdapterCompactionSchema.parse(event), scopedSignal(requested)),
        }),
      };
    }
    if (withProcess) return { withControlProcess: (requested, run) => withProcess(scopedSignal(requested), run) };
    if (withConnection)
      return {
        withControlConnection: (requested, run, listener) => withConnection(scopedSignal(requested), run, listener),
      };
    const execute = native.executeControl?.bind(native);
    if (!execute) return;
    return {
      executeControl: (requested, observe) =>
        action === 'compact' || action === 'review'
          ? execute(scopedSignal(requested), observe)
          : execute(scopedSignal(requested)),
    };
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
    const replace = !legacy && native.openProcess && native.replaceProcess?.bind(native);
    if (replace) ports.replaceProcess = (requested) => replace(scopedSignal(requested));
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
    const read = native.readNativeFile?.bind(native);
    const list = native.listNativeFiles?.bind(native);
    const stage = native.stageProfileFile?.bind(native);
    if (read)
      ports.readNativeFile = (input, requested) =>
        read(agentAdapterFileRequestSchema.parse(input), scopedSignal(requested));
    if (list)
      ports.listNativeFiles = (input, requested) =>
        list(agentAdapterFileRequestSchema.pick({ resourceId: true }).parse(input), scopedSignal(requested));
    if (stage)
      ports.stageProfileFile = (input, requested) =>
        stage(agentAdapterProfileFileSchema.parse(input), scopedSignal(requested));
  }
  if (!legacy && (sessionAction || action === 'cancel' || action === 'release')) {
    ports.acp = native.acp;
    ports.acpStdio = native.acpStdio;
  }
  if (!legacy && (action === 'input' || action === 'inspectInput') && native.acp?.[action]) {
    ports.acp = native.acp;
  }
  if (!legacy && action === 'startTurn') {
    const publishImage = native.publishGeneratedImage?.bind(native);
    if (publishImage)
      ports.publishGeneratedImage = (input, requested) =>
        publishImage(agentAdapterGeneratedImageSchema.parse(input), scopedSignal(requested));
    ports.authorizeTurn = native.authorizeTurn?.bind(native);
    const prepareActiveWork = native.prepareActiveWorkContinuation?.bind(native);
    if (prepareActiveWork && capability?.nativeCompaction === true)
      ports.prepareActiveWorkContinuation = (input, requested) =>
        prepareActiveWork(agentAdapterActiveWorkContinuationSchema.parse(input), scopedSignal(requested));
    const record = native.recordContinuation?.bind(native);
    if (record)
      ports.recordContinuation = (input, requested) =>
        record(agentAdapterContinuationRequestSchema.parse(input), scopedSignal(requested));
    const recordPrepared = native.recordPreparedInput?.bind(native);
    if (recordPrepared)
      ports.recordPreparedInput = (input, requested) =>
        recordPrepared(agentAdapterPreparedInputSchema.parse(input), scopedSignal(requested));
    const readHistory = native.readSessionFileAppend?.bind(native);
    if (readHistory) ports.readSessionFileAppend = (requested) => readHistory(scopedSignal(requested));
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
