import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import type {
  BoundedWatcherNativeClient,
  BoundedWatcherRunPort,
} from '../../../../cats/services/agents/providers/BoundedWatcherRunPort.js';
import { asCodexAppServerRecord } from '../../../../cats/services/agents/providers/CodexAppServerEventMapper.js';
import type { PanelWatcherRunPort } from '../../../../concierge/watcher/panel/watcher-panel-tools.js';
import { codexV2LaunchRejected as rejected } from './agent-adapter-codex-v2-process.js';

type Watcher = NonNullable<AgentAdapterNativeRuntime['watcher']>;
type History = Parameters<NonNullable<Watcher['beforeTurn']>>[0]['history'];

function checkpointClient(threadId: string, history: History): BoundedWatcherNativeClient {
  return {
    request(method, params) {
      if (params.threadId === threadId) {
        if (method === 'thread/read' && params.includeTurns === true) return history.read();
        if (method === 'thread/revert' && typeof params.beforeTurnId === 'string' && params.beforeTurnId)
          return history.revert(params.beforeTurnId);
      }
      return rejected('watcher checkpoint exceeds its bound native history');
    },
  };
}

/** Only the frozen Host provider input can configure the request budget boundary. */
export function watcherOpenPort(
  owner: BoundedWatcherRunPort,
  provider: Parameters<BoundedWatcherRunPort['configureProvider']>[0],
  authorized: () => boolean,
  disabledMcpServers: Record<string, { enabled: false }> = {},
): Watcher {
  let prepared = false;
  return {
    async prepare() {
      if (prepared || !authorized()) rejected('watcher provider preparation unavailable');
      prepared = true;
      const overrides = await owner.configureProvider(provider);
      if (!authorized()) rejected('watcher admission expired');
      return {
        instructions: owner.instructions,
        tools: owner.tools,
        outputSchema: owner.outputSchema,
        config: {
          ...owner.config,
          ...overrides,
          mcp_servers: {
            ...asCodexAppServerRecord(owner.config.mcp_servers),
            ...disabledMcpServers,
          },
          features: { ...asCodexAppServerRecord(owner.config.features), ...asCodexAppServerRecord(overrides.features) },
        },
      };
    },
  };
}

/** The Worker supplies a thread-local history port only while the Host is checking a checkpoint. */
export function watcherTurnPort(
  owner: BoundedWatcherRunPort,
  nativeId: string,
  active: () => boolean,
  prepareTurn: () => Promise<unknown> | undefined,
): Watcher {
  let phase: 'new' | 'checking' | 'ready' | 'accepted' | 'finished' = 'new';
  let turn: string | undefined;
  function assertBound(threadId: unknown, expected: typeof phase) {
    if (threadId !== nativeId || !active() || phase !== expected) rejected('watcher native turn no longer active');
  }
  return {
    async beforeTurn({ threadId, history }) {
      assertBound(threadId, 'new');
      phase = 'checking';
      if (!owner.bindNative) rejected('watcher durable binding unavailable');
      await owner.bindNative(threadId);
      const proceed = await owner.beforeTurn({ threadId, client: checkpointClient(threadId, history) });
      assertBound(threadId, 'checking');
      if (proceed) {
        await prepareTurn();
        assertBound(threadId, 'checking');
      }
      phase = proceed ? 'ready' : 'finished';
      return proceed;
    },
    async accepted({ threadId, turnId }) {
      assertBound(threadId, 'ready');
      if (typeof turnId !== 'string' || !turnId) rejected('watcher native turn ID unavailable');
      turn = turnId;
      await owner.accepted({ threadId, turnId });
      assertBound(threadId, 'ready');
      phase = 'accepted';
    },
    async callTool(params) {
      assertBound(params.threadId, 'accepted');
      if (params.turnId !== turn) rejected('watcher tool call belongs to another turn');
      return owner.callTool(params);
    },
    async completed({ threadId, turnId, history, usage }) {
      assertBound(threadId, 'accepted');
      if (turnId !== turn) rejected('watcher checkpoint belongs to another turn');
      phase = 'finished';
      await owner.completed({ threadId, turnId, client: checkpointClient(threadId, history), usage });
    },
  };
}

export function watcherPanelOpenPort(
  panel: PanelWatcherRunPort,
  instructions: string,
  authorized: () => boolean,
  disabledMcpServers: Record<string, { enabled: false }>,
): Watcher {
  let prepared = false;
  return {
    async prepare() {
      if (prepared || !authorized()) rejected('watcher panel provider preparation unavailable');
      prepared = true;
      return {
        mode: 'panel',
        instructions,
        tools: panel.tools,
        outputSchema: {},
        config: { model_provider: 'openai', mcp_servers: disabledMcpServers },
      };
    },
  };
}

export function watcherPanelTurnPort(
  panel: PanelWatcherRunPort,
  nativeId: string,
  signal: AbortSignal,
  active: () => boolean,
  authorizeTurn: () => Promise<void>,
): Watcher {
  let currentTurn: string | undefined;
  let ready = false;
  let finished = false;
  const assertActive = (threadId: unknown) => {
    signal.throwIfAborted();
    if (threadId !== nativeId || !active() || finished) rejected('watcher panel native thread is unavailable');
  };
  return {
    async beforeTurn({ threadId }) {
      assertActive(threadId);
      if (ready) rejected('watcher panel turn is already prepared');
      await authorizeTurn();
      assertActive(threadId);
      ready = true;
      return true;
    },
    async accepted({ threadId, turnId }) {
      assertActive(threadId);
      if (!ready || currentTurn || typeof turnId !== 'string' || !turnId)
        rejected('watcher panel native turn is unavailable');
      currentTurn = turnId;
    },
    async callTool({ threadId, turnId, tool, arguments: args, callId }) {
      assertActive(threadId);
      if (
        !currentTurn ||
        turnId !== currentTurn ||
        typeof tool !== 'string' ||
        typeof callId !== 'string' ||
        !panel.tools.some((candidate) => candidate.name === tool)
      )
        rejected('watcher panel tool is outside the authorized turn');
      return panel.callTool(tool, args, callId, signal);
    },
    async completed({ threadId, turnId }) {
      assertActive(threadId);
      if (!currentTurn || turnId !== currentTurn) rejected('watcher panel completion changed native turn');
      finished = true;
    },
  };
}
