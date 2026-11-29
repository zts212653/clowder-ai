import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';
import { saveThreadAttentionPreference } from '../dist/config/user-preferences-thread-attention.js';
import { createProposalTestContext } from './helpers/proposal-test-harness.js';

test('an ungrouped source suggests an exact title feature match and respects an explicit opt-out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proposal-group-suggestion-'));
  const ctx = await createProposalTestContext({ projectRoot: root });
  try {
    const source = ctx.threadStore.create('alice', '每日漫谈');
    const members = [ctx.threadStore.create('alice', '建模'), ctx.threadStore.create('alice', '地形')];
    for (const [order, thread] of members.entries())
      await ctx.threadStore.atomicMergeThreadMetadata(thread.id, {
        attentionGroup: { v: 1, groupId: 'attention_planet', order },
      });
    saveThreadAttentionPreference(root, { anchor: 'group:attention_planet', alias: 'F329「猫猫星球」游戏' });
    for (const [body, group, reason] of [
      [{ title: 'F329 溪村地形第二轮' }, 'attention_planet', 'feature-title'],
      [{ title: 'F3290 另一个项目' }, undefined, 'none'],
      [{ title: 'F329 溪村地形第二轮', suggestedGroupId: null }, undefined, 'none'],
    ]) {
      const response = await ctx.propose({ userId: 'alice', threadId: source.id, body });
      assert.equal(response.statusCode, 200, response.body);
      const proposal = await ctx.proposalStore.get(response.json().proposalId);
      assert.equal(proposal.suggestedGroupId, group);
      assert.equal(proposal.groupSuggestionReason, reason);
    }
    assert.equal(ctx.threadStore.list('alice').length, 3, 'suggestions do not create or move conversations');
  } finally {
    await ctx.app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('grouped source thread prefers matching title F-number group before falling back to source group', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proposal-group-f-priority-'));
  const ctx = await createProposalTestContext({ projectRoot: root });
  try {
    const addGroup = async (groupId, titles, alias) => {
      const threads = titles.map((title) => ctx.threadStore.create('alice', title));
      for (const [order, thread] of threads.entries())
        await ctx.threadStore.atomicMergeThreadMetadata(thread.id, {
          attentionGroup: { v: 1, groupId, order },
        });
      if (alias !== undefined) saveThreadAttentionPreference(root, { anchor: `group:${groupId}`, alias });
      return threads;
    };

    const [memorySource] = await addGroup(
      'attention_9fca61da',
      ['F321 记忆主动性', '「指挥」「记忆」记忆系统四条线'],
      '「记忆」',
    );
    await addGroup('attention_0001aaaa', ['欢迎新成员 F319 与 F320 讨论', '日常闲聊']);
    await addGroup('attention_013f522e', ['F320 · 多账号接入', 'F320 多账号 OAuth'], 'F320 多oauth账号管理');
    await addGroup('attention_ed767478', ['能力进化主线', '自进化实验'], '311 CEW RSI 自进化');
    await addGroup('attention_c7aa5221', ['服务重连排查', '心跳恢复'], 'f306 App Server');
    await addGroup('attention_06f0aba3', ['F293 路由整改', 'F293 团队档案'], 'F293 团队画像');
    await addGroup('attention_3d09a3b9', ['F336 角色动画接缝', 'F336 纸团互动']);
    const ungrouped = ctx.threadStore.create('alice', '未分组对话');

    for (const [threadId, body, group, reason] of [
      [memorySource.id, { title: 'F320 bugfix：账户与登录页菜单' }, 'attention_013f522e', 'feature-title'],
      [memorySource.id, { title: 'F311 spike：能力进化对照实验' }, 'attention_ed767478', 'feature-title'],
      [memorySource.id, { title: 'f306 bugfix：连接重连恢复' }, 'attention_c7aa5221', 'feature-title'],
      [memorySource.id, { title: 'F336 bugfix：动作接缝闪烁' }, 'attention_3d09a3b9', 'feature-title'],
      [memorySource.id, { title: 'F319 spike：中间提到的无别名组不冒充归属' }, 'attention_9fca61da', 'source-thread'],
      [memorySource.id, { title: 'F999 spike：等 F320 合入后探索' }, 'attention_9fca61da', 'source-thread'],
      [memorySource.id, { title: '记忆系统：顺带参考 F320 整理错题本归档' }, 'attention_9fca61da', 'source-thread'],
      [
        memorySource.id,
        { title: 'F320 bugfix：账户与登录页菜单', suggestedGroupId: 'attention_9fca61da' },
        'attention_9fca61da',
        'explicit',
      ],
      [memorySource.id, { title: 'F320 bugfix：账户与登录页菜单', suggestedGroupId: null }, undefined, 'none'],
      [ungrouped.id, { title: 'F321 bugfix：已改名为记忆的组不按旧成员标题匹配' }, undefined, 'none'],
    ]) {
      const response = await ctx.propose({ userId: 'alice', threadId, body });
      assert.equal(response.statusCode, 200, response.body);
      const proposal = await ctx.proposalStore.get(response.json().proposalId);
      assert.equal(proposal.suggestedGroupId, group, `title=${body.title}`);
      assert.equal(proposal.groupSuggestionReason, reason, `title=${body.title}`);
    }
  } finally {
    await ctx.app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-feature title matches only the leading F-number regardless of group list order', async () => {
  for (const [f277GroupId, f284GroupId] of [
    ['attention_a_f277', 'attention_z_f284'],
    ['attention_z_f277', 'attention_a_f284'],
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'proposal-group-leading-f-'));
    const ctx = await createProposalTestContext({ projectRoot: root });
    try {
      const source = ctx.threadStore.create('alice', '日常指挥台');
      for (const [groupId, alias, titles] of [
        [f277GroupId, 'F277 注意力导航', ['F277 侧栏分组', 'F277 卡片改版']],
        [f284GroupId, 'F284 前端交互重构', ['F284 布局探索', 'F284 视觉对齐']],
      ]) {
        const threads = titles.map((title) => ctx.threadStore.create('alice', title));
        for (const [order, thread] of threads.entries())
          await ctx.threadStore.atomicMergeThreadMetadata(thread.id, {
            attentionGroup: { v: 1, groupId, order },
          });
        saveThreadAttentionPreference(root, { anchor: `group:${groupId}`, alias });
      }
      const response = await ctx.propose({
        userId: 'alice',
        threadId: source.id,
        body: { title: 'F277 thread-graph F284 前端设计重构' },
      });
      assert.equal(response.statusCode, 200, response.body);
      const proposal = await ctx.proposalStore.get(response.json().proposalId);
      assert.equal(proposal.suggestedGroupId, f277GroupId);
      assert.equal(proposal.groupSuggestionReason, 'feature-title');
    } finally {
      await ctx.app.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('trailing F-numbers in group aliases or unnamed root titles never impersonate another feature group', async () => {
  for (const mode of ['aliased', 'unnamed']) {
    for (const [f277GroupId, f284GroupId] of [
      ['attention_a', 'attention_z'],
      ['attention_z', 'attention_a'],
    ]) {
      const root = await mkdtemp(join(tmpdir(), `proposal-group-anchor-${mode}-`));
      const ctx = await createProposalTestContext({ projectRoot: root });
      try {
        const addGroup = async (groupId, titles, alias) => {
          const threads = titles.map((title) => ctx.threadStore.create('alice', title));
          for (const [order, thread] of threads.entries())
            await ctx.threadStore.atomicMergeThreadMetadata(thread.id, {
              attentionGroup: { v: 1, groupId, order },
            });
          if (alias !== undefined) saveThreadAttentionPreference(root, { anchor: `group:${groupId}`, alias });
          return threads;
        };

        const [memorySource] = await addGroup('attention_memory', ['记忆整理主线', '记忆检索支线'], '「记忆」');
        await addGroup(
          f277GroupId,
          ['F277 thread-graph F284 前端设计重构', 'F277 侧栏分组'],
          mode === 'aliased' ? 'F277 thread-graph F284 前端设计重构' : undefined,
        );
        await addGroup(
          f284GroupId,
          ['F284 前端交互重构', 'F284 视觉对齐'],
          mode === 'aliased' ? 'F284 前端交互重构' : undefined,
        );

        for (const [body, expectedGroup, expectedReason] of [
          [{ title: 'F284 bugfix：前端显示' }, f284GroupId, 'feature-title'],
          [{ title: 'F284 bugfix：前端显示', suggestedGroupId: 'attention_memory' }, 'attention_memory', 'explicit'],
          [{ title: 'F284 bugfix：前端显示', suggestedGroupId: null }, undefined, 'none'],
        ]) {
          const response = await ctx.propose({ userId: 'alice', threadId: memorySource.id, body });
          assert.equal(response.statusCode, 200, response.body);
          const proposal = await ctx.proposalStore.get(response.json().proposalId);
          assert.equal(proposal.suggestedGroupId, expectedGroup, `${mode} ${f277GroupId}/${f284GroupId}`);
          assert.equal(proposal.groupSuggestionReason, expectedReason, `${mode} ${f277GroupId}/${f284GroupId}`);
        }
      } finally {
        await ctx.app.close();
        await rm(root, { recursive: true, force: true });
      }
    }

    const fallbackRoot = await mkdtemp(join(tmpdir(), `proposal-group-fallback-${mode}-`));
    const fallbackCtx = await createProposalTestContext({ projectRoot: fallbackRoot });
    try {
      const addGroup = async (groupId, titles, alias) => {
        const threads = titles.map((title) => fallbackCtx.threadStore.create('alice', title));
        for (const [order, thread] of threads.entries())
          await fallbackCtx.threadStore.atomicMergeThreadMetadata(thread.id, {
            attentionGroup: { v: 1, groupId, order },
          });
        if (alias !== undefined) saveThreadAttentionPreference(fallbackRoot, { anchor: `group:${groupId}`, alias });
        return threads;
      };

      const [memorySource] = await addGroup('attention_memory', ['记忆整理主线', '记忆检索支线'], '「记忆」');
      const ungrouped = fallbackCtx.threadStore.create('alice', '未分组对话');
      await addGroup(
        'attention_a',
        ['F277 thread-graph F284 前端设计重构', 'F277 侧栏分组'],
        mode === 'aliased' ? 'F277 thread-graph F284 前端设计重构' : undefined,
      );

      for (const [threadId, expectedGroup, expectedReason] of [
        [memorySource.id, 'attention_memory', 'source-thread'],
        [ungrouped.id, undefined, 'none'],
      ]) {
        const response = await fallbackCtx.propose({
          userId: 'alice',
          threadId,
          body: { title: 'F284 bugfix：前端显示' },
        });
        assert.equal(response.statusCode, 200, response.body);
        const proposal = await fallbackCtx.proposalStore.get(response.json().proposalId);
        assert.equal(proposal.suggestedGroupId, expectedGroup, `fallback ${mode} thread=${threadId}`);
        assert.equal(proposal.groupSuggestionReason, expectedReason, `fallback ${mode} thread=${threadId}`);
      }
    } finally {
      await fallbackCtx.app.close();
      await rm(fallbackRoot, { recursive: true, force: true });
    }
  }
});
