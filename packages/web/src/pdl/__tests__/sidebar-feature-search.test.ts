import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync('public/pdl-app/sidebar.js', 'utf8');
const thread = { id: 'thread_qa_search', title: 'F042 旧会话缓存校验', projectPath: 'C:/qa/project' };
const match = runInNewContext(`${source}\n(thread, query) => sidebarSearchCriteria(query).matches(thread);`, {
  chatDataSnapshot: { project: { board: { items: [{ id: 'work-item', tags: ['f 0042'] }] } } },
}) as (candidate: typeof thread & { backlogItemId?: string }, query: string) => boolean;

describe('sidebar feature search', () => {
  it.each(['F42', 'F042', 'F 042', ' f0042 '])('matches equivalent feature number %s', (query) => {
    expect(match(thread, query)).toBe(true);
    expect(match({ ...thread, title: 'F 42 旧会话缓存校验' }, query)).toBe(true);
    expect(match({ ...thread, title: 'F420 对照' }, query)).toBe(false);
    expect(match({ ...thread, title: 'prefixF042suffix 对照' }, query)).toBe(false);
  });

  it('matches a linked work item with the equivalent feature tag', () => {
    expect(match({ ...thread, title: '关联事项', backlogItemId: 'work-item' }, 'F42')).toBe(true);
    expect(match({ ...thread, title: '无关事项', backlogItemId: 'another-item' }, 'F42')).toBe(false);
  });

  it('keeps non-feature text, thread ID and project-path searches', () => {
    for (const query of ['旧会话缓存', 'thread_qa_search', 'qa/project']) {
      expect(match(thread, query)).toBe(true);
    }
  });
});
