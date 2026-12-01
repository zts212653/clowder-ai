import type { WorkTopic, WorkTopicDetailResponse } from '@cat-cafe/shared';
import { describe, expect, it } from 'vitest';
import {
  availabilityLabel,
  buildWorkTopicDetailModel,
  buildWorkTopicListModel,
  readWorkTopicRoute,
  workTopicDeepLink,
  workTopicErrorMessage,
} from '../work-topic-models';

const topic = (overrides: Partial<WorkTopic> = {}): WorkTopic => ({
  id: 'wtopic_1',
  ownerUserId: 'user-a',
  title: '主题一',
  objective: '目标',
  status: 'active',
  membershipVersion: 1,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

describe('work topic routes', () => {
  it('builds a stable deep link from the id only', () => {
    expect(workTopicDeepLink('wtopic_1')).toBe('#topic/wtopic_1');
    expect(readWorkTopicRoute('#topic/wtopic_1')).toBe('wtopic_1');
    expect(readWorkTopicRoute('#topic/wtopic%2F1')).toBe('wtopic/1');
  });

  it('accepts the path form and rejects unrelated routes', () => {
    expect(readWorkTopicRoute('', '/topics/wtopic_9')).toBe('wtopic_9');
    expect(readWorkTopicRoute('#inbox', '/thread/abc')).toBeNull();
    expect(readWorkTopicRoute('#topic/', '/')).toBeNull();
  });
});

describe('work topic model projection', () => {
  it('lists topics with summaries and archive state', () => {
    const rows = buildWorkTopicListModel([
      { topic: topic(), threadCount: 3, directoryCount: 2 },
      { topic: topic({ id: 'wtopic_2', status: 'archived' }), threadCount: 0, directoryCount: 1 },
    ]);
    expect(rows[0]).toMatchObject({
      id: 'wtopic_1',
      title: '主题一',
      objective: '目标',
      archived: false,
      memberCount: 3,
      directoryCount: 2,
      href: '#topic/wtopic_1',
    });
    expect(rows[1]?.archived).toBe(true);
  });

  it('projects directories with availability labels and the private root', () => {
    const detail: WorkTopicDetailResponse = {
      topic: topic({
        topicDir: {
          rootKind: 'persistent-workspace',
          relativePath: 'topics/wtopic_1',
          canonicalPath: '/ws/topics/wtopic_1',
        },
      }),
      directories: [
        {
          binding: {
            bindingId: 'wtbind_1',
            topicId: 'wtopic_1',
            label: 'repo',
            canonicalPath: '/ws/repo',
            createdAt: 1,
            updatedAt: 1,
          },
          isDefaultForNewThreads: true,
          canStartThread: true,
          canBrowseFiles: true,
        },
        {
          binding: {
            bindingId: 'wtbind_2',
            topicId: 'wtopic_1',
            label: 'gone',
            canonicalPath: '/ws/gone',
            createdAt: 1,
            updatedAt: 1,
          },
          isDefaultForNewThreads: false,
          canStartThread: false,
          startThreadReason: 'missing',
          canBrowseFiles: false,
        },
      ],
      threadIds: ['thread-a'],
      topicDirectory: { available: true, path: '/ws/topics/wtopic_1' },
    };
    const model = buildWorkTopicDetailModel(detail);
    expect(model.directories[0]).toMatchObject({ isDefault: true, availability: 'ready', availabilityLabel: '可用' });
    expect(model.directories[1]).toMatchObject({ isDefault: false, availabilityLabel: '目录不存在' });
    expect(model.threadIds).toEqual(['thread-a']);
    expect(model.privateDirectory).toEqual({ available: true, reason: '/ws/topics/wtopic_1' });
  });

  it('maps known failure codes to actionable Chinese messages', () => {
    expect(workTopicErrorMessage('SOURCE_LOOKUP_INCOMPLETE', 'raw')).toContain('未写入台账');
    expect(workTopicErrorMessage('FILE_EXISTS', 'raw')).toContain('同名文件');
    expect(workTopicErrorMessage(undefined, 'raw fallback')).toBe('raw fallback');
    expect(availabilityLabel('unknown_reason')).toBe('unknown_reason');
  });
});
