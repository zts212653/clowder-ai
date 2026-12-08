import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { asJsonRecord } from '../../../utils/json-record.js';
import type {
  BoundedWatcherNativeClient,
  BoundedWatcherRunPort,
} from '../../cats/services/agents/providers/BoundedWatcherRunPort.js';
import { HostProviderLaunchRejected } from '../../cats/services/agents/session-contract/types.js';
import type { PanelWatcherRunPort } from './panel/watcher-panel-tools.js';

type Watcher = NonNullable<AgentAdapterNativeRuntime['watcher']>;
type History = Parameters<NonNullable<Watcher['beforeTurn']>>[0]['history'];
type TurnPort = Required<Pick<Watcher, 'beforeTurn' | 'callTool'>> & Pick<Watcher, 'accepted' | 'completed'>;

function rejected(message: string): never {
  throw new HostProviderLaunchRejected(message);
}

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

function prepareOnce(authorized: () => boolean, configure: NonNullable<Watcher['prepare']>): Watcher {
  let prepared = false;
  return {
    async prepare() {
      if (prepared || !authorized()) rejected('watcher provider preparation unavailable');
      prepared = true;
      const config = await configure();
      if (!authorized()) rejected('watcher admission expired');
      return config;
    },
  };
}

export function watcherOpenPort(
  owner: BoundedWatcherRunPort,
  provider: Parameters<BoundedWatcherRunPort['configureProvider']>[0],
  authorized: () => boolean,
  disabledMcpServers: Record<string, { enabled: false }> = {},
): Watcher {
  return prepareOnce(authorized, async () => {
    const overrides = await owner.configureProvider(provider);
    return {
      instructions: owner.instructions,
      tools: owner.tools,
      outputSchema: owner.outputSchema,
      config: {
        ...owner.config,
        ...overrides,
        mcp_servers: { ...asJsonRecord(owner.config.mcp_servers), ...disabledMcpServers },
        features: { ...asJsonRecord(owner.config.features), ...asJsonRecord(overrides.features) },
      },
    };
  });
}

export function watcherPanelOpenPort(
  panel: PanelWatcherRunPort,
  instructions: string,
  authorized: () => boolean,
  disabledMcpServers: Record<string, { enabled: false }>,
): Watcher {
  return prepareOnce(authorized, async () => ({
    mode: 'panel',
    instructions,
    tools: panel.tools,
    outputSchema: {},
    config: { mcp_servers: disabledMcpServers },
  }));
}

function bindWatcherTurn(port: TurnPort, nativeId: string, active: () => boolean): Watcher {
  let phase: 'new' | 'checking' | 'ready' | 'accepted' | 'finished' = 'new';
  let turn: string | undefined;
  function assertBound(threadId: unknown, expected: typeof phase) {
    if (threadId !== nativeId || !active() || phase !== expected) rejected('watcher native turn no longer active');
  }
  return {
    async beforeTurn(input) {
      assertBound(input.threadId, 'new');
      phase = 'checking';
      const proceed = await port.beforeTurn(input);
      assertBound(input.threadId, 'checking');
      phase = proceed ? 'ready' : 'finished';
      return proceed;
    },
    async accepted({ threadId, turnId }) {
      assertBound(threadId, 'ready');
      if (typeof turnId !== 'string' || !turnId) rejected('watcher native turn ID unavailable');
      turn = turnId;
      await port.accepted?.({ threadId, turnId });
      assertBound(threadId, 'ready');
      phase = 'accepted';
    },
    async callTool(input) {
      assertBound(input.threadId, 'accepted');
      if (input.turnId !== turn) rejected('watcher tool call belongs to another turn');
      return port.callTool(input);
    },
    async completed(input) {
      assertBound(input.threadId, 'accepted');
      if (input.turnId !== turn) rejected('watcher checkpoint belongs to another turn');
      phase = 'finished';
      await port.completed?.(input);
    },
  };
}

export function watcherTurnPort(
  owner: BoundedWatcherRunPort,
  nativeId: string,
  active: () => boolean,
  prepareTurn: () => Promise<unknown> | undefined,
): Watcher {
  return bindWatcherTurn(
    {
      async beforeTurn({ threadId, history }) {
        if (!owner.bindNative) rejected('watcher durable binding unavailable');
        await owner.bindNative(threadId);
        const proceed = await owner.beforeTurn({ threadId, client: checkpointClient(threadId, history) });
        if (proceed && active()) await prepareTurn();
        return proceed;
      },
      accepted: (input) => owner.accepted(input),
      callTool: (input) => owner.callTool(input),
      completed: ({ threadId, turnId, history, usage }) =>
        owner.completed({ threadId, turnId, client: checkpointClient(threadId, history), usage }),
    },
    nativeId,
    active,
  );
}

export function watcherPanelTurnPort(
  panel: PanelWatcherRunPort,
  nativeId: string,
  signal: AbortSignal,
  active: () => boolean,
  authorizeTurn: () => Promise<void>,
): Watcher {
  return bindWatcherTurn(
    {
      async beforeTurn() {
        await authorizeTurn();
        return true;
      },
      async callTool({ tool, arguments: args, callId }) {
        if (typeof callId !== 'string' || typeof tool !== 'string' || !panel.tools.some((value) => value.name === tool))
          rejected('watcher panel tool is outside the authorized turn');
        return panel.callTool(tool, args, callId, signal);
      },
    },
    nativeId,
    () => !signal.aborted && active(),
  );
}
