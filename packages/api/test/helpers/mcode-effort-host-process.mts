// One Host process of the two-process effort test: production carrier over the serialized fake agent,
// with the thread's persisted record of the Host-written tier read from and written back to the state
// file, the way the invocation pipeline does with the thread store.
import { readFileSync, writeFileSync } from 'node:fs';
import { scriptedAcpMember } from './configured-acp-member.js';
import {
  createFakeMcode,
  type FakeMcodeState,
  type HostAppliedEfforts,
  M4,
  MCODE_LAUNCH,
} from './mcode-effort-fake-agent.js';

interface StateFile {
  agent: FakeMcodeState;
  applied: HostAppliedEfforts | null;
}

const [statePath, phase, resume] = process.argv.slice(2);
if (!statePath || (phase !== 'write' && phase !== 'clear'))
  throw new Error('usage: <state-file> <write|clear> [native-session]');
const file = JSON.parse(readFileSync(statePath, 'utf8')) as StateFile;
const agent = createFakeMcode({ state: file.agent });
const member = scriptedAcpMember({
  config: { id: 'mcode-effort-two-process', clientId: 'acp', defaultModel: M4, mcpSupport: false },
  client: agent.client,
  acpConfig: MCODE_LAUNCH,
  projectRoot: '/tmp',
});
const events: Array<{ type: string }> = [];
try {
  for await (const event of member.invoke('hello', {
    sessionId: resume ?? 'thread-session',
    ...(phase === 'write' ? { reasoningEffortOverride: 'high' } : {}),
    hostAppliedEffort: file.applied && Object.keys(file.applied).length > 0 ? file.applied : undefined,
    recordHostEffortApplied: (nativeSessionId, effort) => {
      const next = { ...(file.applied ?? {}) };
      if (effort === null) delete next[nativeSessionId];
      else next[nativeSessionId] = effort;
      file.applied = Object.keys(next).length > 0 ? next : null;
    },
  }))
    events.push(event);
} finally {
  await member.stop();
  writeFileSync(statePath, JSON.stringify(file satisfies StateFile));
}
process.stdout.write(
  `\n__RESULT__${JSON.stringify({ last: events.at(-1)?.type, sent: agent.sent, applied: file.applied })}\n`,
);
