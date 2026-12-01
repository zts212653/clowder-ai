import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  availabilityLabel,
  buildWorkTopicDetailModel,
  buildWorkTopicListModel,
  readWorkTopicRoute,
  workTopicDeepLink,
  workTopicDetailRequest,
  workTopicErrorMessage,
  workTopicListRequest,
  workTopicPageLink,
  workTopicWorksPageRequest,
} from '../src/pdl/work-topic-models.js';

describe('work topic PDL models', () => {
  it('builds and reads the stable deep link', () => {
    assert.equal(workTopicDeepLink('wtopic_1'), '#topic/wtopic_1');
    assert.equal(workTopicPageLink('wtopic/1'), '/topics/wtopic%2F1');
    assert.equal(readWorkTopicRoute('#topic/wtopic_1'), 'wtopic_1');
    assert.equal(readWorkTopicRoute('', '/topics/wtopic_9'), 'wtopic_9');
    assert.equal(readWorkTopicRoute('#inbox', '/thread/abc'), null);
    assert.equal(readWorkTopicRoute('#topic/', '/'), null);
  });

  it('issues only owner-scoped REST paths', () => {
    assert.equal(workTopicListRequest(), '/api/work-topics?status=all');
    assert.equal(workTopicDetailRequest('wtopic/1'), '/api/work-topics/wtopic%2F1');
    assert.equal(workTopicWorksPageRequest('wtopic_1'), '/api/artifacts?view=works&read=pages&workTopicId=wtopic_1');
    assert.equal(
      workTopicWorksPageRequest('wtopic_1', 'cursor-a'),
      '/api/artifacts?view=works&read=pages&workTopicId=wtopic_1&cursor=cursor-a',
    );
  });

  it('projects list and detail rows without leaking business state', () => {
    const rows = buildWorkTopicListModel([
      {
        topic: {
          id: 'wtopic_1',
          ownerUserId: 'user-a',
          title: '主题一',
          objective: '目标',
          status: 'active',
          membershipVersion: 1,
          createdAt: 1,
          updatedAt: 2,
        },
        threadCount: 2,
        directoryCount: 1,
      },
    ]);
    assert.deepEqual(rows[0], {
      id: 'wtopic_1',
      title: '主题一',
      objective: '目标',
      status: 'active',
      archived: false,
      memberCount: 2,
      directoryCount: 1,
      href: '#topic/wtopic_1',
    });

    const detail = buildWorkTopicDetailModel({
      topic: {
        id: 'wtopic_1',
        ownerUserId: 'user-a',
        title: '主题一',
        status: 'active',
        membershipVersion: 1,
        createdAt: 1,
        updatedAt: 2,
      },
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
    });
    assert.deepEqual(detail.directories[0], {
      bindingId: 'wtbind_1',
      label: 'repo',
      canonicalPath: '/ws/repo',
      subPath: '',
      isDefault: true,
      canStartThread: true,
      canBrowseFiles: true,
      availability: 'ready',
      availabilityLabel: '可用',
    });
    assert.equal(detail.directories[1]?.availabilityLabel, '目录不存在');
    assert.deepEqual(detail.threadIds, ['thread-a']);
    assert.deepEqual(detail.privateDirectory, { available: true, reason: '/ws/topics/wtopic_1' });
  });

  it('maps typed failures to actionable messages', () => {
    assert.match(workTopicErrorMessage('SOURCE_LOOKUP_INCOMPLETE', 'raw'), /未写入台账/);
    assert.match(workTopicErrorMessage('FILE_EXISTS', 'raw'), /同名文件/);
    assert.equal(workTopicErrorMessage(undefined, 'fallback'), 'fallback');
    assert.equal(availabilityLabel('custom_reason'), 'custom_reason');
  });
});
