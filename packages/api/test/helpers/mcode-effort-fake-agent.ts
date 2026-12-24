// An mcode 0.8.8-shaped ACP wire for the effort tests. The "Thinking effort" session option (id
// thinkingEffort, category thought_level) is advertised only while an effort-capable model is the
// session's selected model, so a new session on the account's default model gets it with the reply to
// the model write. The agent's session state can be serialized, so two independent Host processes can
// share one agent. Everything above this wire — leases, the provider turn, the configuration writes —
// is production code.

export const M4 = 'minimax/MiniMax-M4';
export const M31 = 'minimax/MiniMax-M3.1-Flash';
export const ACCOUNT_DEFAULT = 'custom_provider:example/glm-5.4';
export const MCODE_LAUNCH = {
  command: 'node',
  startupArgs: ['/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'],
};

const TIERS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface FakeMcodeState {
  counter: number;
  /** native session → thinking effort it carries */
  efforts: Record<string, string>;
  /** native session → selected model */
  selected: Record<string, string>;
}

export interface Sent {
  session: string;
  configId: string;
  value: string;
}

export interface FakeMcodeOptions {
  target?: string;
  /** The account default model is selected on new sessions, so tiers appear only after the model write. */
  modelGate?: boolean;
  advertisesEffort?: boolean;
  state?: FakeMcodeState;
}

export function createFakeMcode(options: FakeMcodeOptions = {}) {
  const target = options.target ?? M4;
  const modelGate = options.modelGate ?? true;
  const advertisesEffort = options.advertisesEffort ?? true;
  const state: FakeMcodeState = options.state ?? { counter: 0, efforts: {}, selected: {} };
  // Agent-side faults: the next N thinking-effort writes are rejected, the next N new sessions fail.
  const faults = { effortWrites: 0, newSessions: 0 };
  const sent: Sent[] = [];
  const opened: string[] = [];
  const configOptions = (id: string) => [
    {
      id: 'model',
      category: 'model',
      currentValue: state.selected[id],
      options: [ACCOUNT_DEFAULT, target].map((value) => ({ value, name: value })),
    },
    ...(advertisesEffort && (!modelGate || state.selected[id] === target)
      ? [
          {
            id: 'thinkingEffort',
            name: 'Thinking effort',
            category: 'thought_level',
            currentValue: state.efforts[id],
            options: TIERS.map((value) => ({ value, name: value })),
          },
        ]
      : []),
  ];
  const client = {
    async initialize() {},
    async close() {},
    async newSession() {
      if (faults.newSessions > 0) {
        faults.newSessions -= 1;
        throw new Error('agent overloaded');
      }
      const id = `native-${state.counter++}`;
      opened.push(id);
      state.efforts[id] = 'default';
      state.selected[id] = modelGate ? ACCOUNT_DEFAULT : target;
      return { sessionId: id, configOptions: configOptions(id) };
    },
    async loadSession(id: string) {
      if (state.efforts[id] === undefined) throw new Error(`no such session: ${id}`);
      return { sessionId: id, configOptions: configOptions(id) };
    },
    async closeSession(id: string) {
      delete state.efforts[id];
      delete state.selected[id];
    },
    async setSessionConfigOption(id: string, configId: string, value: string) {
      sent.push({ session: id, configId, value });
      if (configId === 'thinkingEffort' && faults.effortWrites > 0) {
        faults.effortWrites -= 1;
        throw new Error('option rejected');
      }
      if (configId === 'model') state.selected[id] = value;
      else state.efforts[id] = value;
      return { configOptions: configOptions(id) };
    },
    async *promptStream(id: string, prompt: string) {
      yield {
        sessionId: id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${prompt}` } },
      };
      return 'end_turn';
    },
    cancelSession() {},
  };
  return { client, state, sent, opened, faults };
}

/** The thread store's record of Host-written tiers, by native session, as the pipeline hands it to the provider. */
export type HostAppliedEfforts = Readonly<Record<string, string>>;
/** What the provider confirms to the pipeline for one native session. */
export type HostEffortConfirmation = { nativeSessionId: string; effort: string | null };
