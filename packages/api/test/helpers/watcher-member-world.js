import { runWatcherPanelMember } from '../../dist/domains/concierge/watcher/panel/watcher-panel-member.js';
import { watcherWorld } from './watcher-world.js';

export const OWNER = 'watcher-owner';
export const MEMBER = 'gpt52';

export async function memberWorld(stream = () => []) {
  const w = await watcherWorld();
  const [source] = await w.work('把 A 改成了 B');
  const cutoff = await w.messages.getById(source.responseSettlement.messageId);
  const invocations = [];
  const service = {
    watcherMemberCapability: () => ({ supported: true, context: 'ordinary', readOnly: 'tools' }),
    supportsToolExecutionPolicy: (policy) => policy.mode === 'watcher_panel',
    async *invoke(prompt, options) {
      invocations.push({ prompt, options });
      yield { type: 'session_init', catId: MEMBER, sessionId: 'native-1', timestamp: Date.now() };
      for await (const event of stream(cutoff)) yield { catId: MEMBER, timestamp: Date.now(), ...event };
      yield { type: 'text', catId: MEMBER, content: '看完了。', timestamp: Date.now() };
      yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
    },
  };
  const owners = {
    ...w,
    transcript: { appendDurableEvent: async () => {} },
    apiUrl: 'http://127.0.0.1:3102',
    service: (catId) => (catId === MEMBER ? service : undefined),
  };
  const run = (extra = {}) =>
    runWatcherPanelMember(owners, {
      round: {
        roundId: `wpr:${source.invocationId}`,
        userId: OWNER,
        threadId: w.thread.id,
        workerCatId: 'codex',
        cutoffAt: source.responseSettlement.settledAt,
      },
      source,
      cutoff,
      threadTitle: '测试线程',
      catId: MEMBER,
      guidance: { text: '只在有把握时说。', digest: 'sha256:test' },
      signal: new AbortController().signal,
      ...extra,
    });
  return { ...w, source, cutoff, invocations, run, service };
}
