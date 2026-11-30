import type { FirstRunQuestStateV1, IThreadStore } from '../stores/ports/ThreadStore.js';

type QuestThreadStore = Pick<IThreadStore, 'list' | 'create' | 'updateFirstRunQuestState'>;

export function createFirstRunQuestSessions(threadStore: QuestThreadStore) {
  return {
    async findLatest(userId: string) {
      const threads = await threadStore.list(userId);
      const quests = threads.flatMap(({ id, firstRunQuestState: state }) => (state ? [{ threadId: id, state }] : []));
      quests.sort((a, b) => (b.state.startedAt ?? 0) - (a.state.startedAt ?? 0));
      return quests[0] ?? null;
    },

    async create(userId: string, firstCat: Pick<FirstRunQuestStateV1, 'firstCatId' | 'firstCatName'>) {
      const thread = await threadStore.create(userId, '新手教程');
      const state: FirstRunQuestStateV1 = {
        v: 1,
        phase: 'quest-2-cat-intro',
        startedAt: Date.now(),
        firstCatId: firstCat.firstCatId,
        firstCatName: firstCat.firstCatName,
      };
      await threadStore.updateFirstRunQuestState(thread.id, state);
      return { threadId: thread.id, state };
    },
  };
}
