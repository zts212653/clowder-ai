import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankChineseDocumentRows } from '../../dist/domains/memory/document-lexical-recall.js';

function row(anchor, title, summary, kind = 'lesson') {
  return {
    anchor,
    title,
    summary,
    kind,
    authority: kind === 'lesson' ? 'constitutional' : 'observed',
    keywords: null,
    updated_at: '2026-12-01',
    superseded_by: null,
    source_path: 'docs/lessons.md',
    provenance_tier: 'authoritative',
  };
}
test('two technical clues in a lesson title survive a rare conversational prefix in another summary', () => {
  const target = row('target', '使用 git commit 明确指定文件', '多个任务共用工作目录');
  const incidental = row('incidental', '另一件教训', '我在做准备');
  const background = Array.from({ length: 20 }, (_, i) => row(`doc-${i}`, 'git commit 日常记录', '', 'discussion'));
  const result = rankChineseDocumentRows([incidental, ...background, target], ['我在', 'git', 'commit']);
  assert.ok(result.slice(0, 5).some((item) => item.anchor === 'target'));
});

test('a single title clue can identify a curated lesson among incidental conversational matches', () => {
  const target = row('target', 'ADR 漂移与知识维护', '结束功能时检查旧约定');
  const docs = Array.from({ length: 20 }, (_, i) =>
    row(`doc-${i}`, 'ADR 工作记录', '这个可以以前说的做法', 'discussion'),
  );
  const result = rankChineseDocumentRows([...docs, target], ['这个', '可以', '以前', '说的', '做法', 'adr']);
  assert.ok(result.slice(0, 5).some((item) => item.anchor === 'target'));
});

test('observed verdicts with a passing English pair cannot occupy the curated lesson lane', () => {
  const target = row('target', '外部基础设施的处理边界', '同步失败与配置停跑已有结论');
  const evidence = [
    ...Array.from({ length: 12 }, (_, i) => ({
      ...row(`verdict-${i}`, 'PR review evaluation', '同步失败', 'lesson'),
      authority: 'observed',
    })),
    ...Array.from({ length: 10 }, (_, i) => row(`doc-${i}`, '同步失败的配置处理', '', 'discussion')),
    target,
  ];
  for (const words of [
    ['同步失败', '配置'],
    ['同步失败', '配置', 'pr', 'review'],
  ]) {
    const result = rankChineseDocumentRows(evidence, words);
    assert.ok(result.slice(0, 5).some((item) => item.anchor === 'target'));
    assert.ok(
      result.some((item) => item.anchor === 'verdict-0'),
      'ordinary results keep observed evidence',
    );
  }
});

test('several independent summary clues outweigh a smaller cluster of title clues', () => {
  const facts = ['alpha', 'beta', 'gamma', 'zeta', 'theta'];
  const pairs = [
    ['delta', 'epsilon'],
    ['iota', 'kappa'],
    ['lambda', 'omega'],
    ['sigma', 'tau'],
  ];
  const target = row('target', '已有结论', facts.join(' '));
  const decoys = pairs.map((pair, i) => row(`other-${i}`, pair.join(' '), 'alpha'));
  const docs = Array.from({ length: 20 }, (_, i) => row(`doc-${i}`, '记录', facts.join(' '), 'discussion'));
  const result = rankChineseDocumentRows([...decoys, ...docs, target], [...facts, ...pairs.flat(), '记录']);
  assert.ok(result.slice(0, 5).some((item) => item.anchor === 'target'));
});
test('English-only clue matches qualify for the lesson lane inside a Chinese query', () => {
  const target = row('target', 'runtime contract passive', '执行边界');
  const docs = Array.from({ length: 15 }, (_, i) => row(`doc-${i}`, 'runtime contract passive', '我在', 'discussion'));
  const result = rankChineseDocumentRows([...docs, target], ['我在', 'runtime', 'contract', 'passive']);
  assert.ok(result.slice(0, 5).some((item) => item.anchor === 'target'));
});

test('excluding weak singleton admissions preserves the frequency evidence for corroborated title clues', () => {
  const target = row('target', 'force worktree', '');
  const competitor = row('competitor', '我在 worktree', 'force');
  const weak = Array.from({ length: 20 }, (_, i) => row(`weak-${i}`, '我在', ''));
  const technical = Array.from({ length: 10 }, (_, i) => row(`technical-${i}`, 'worktree', ''));
  const background = Array.from({ length: 40 }, (_, i) => ({
    ...row(`doc-${i}`, 'force worktree', '我在', 'discussion'),
    keywords: JSON.stringify(['force', 'worktree']),
  }));
  const result = rankChineseDocumentRows(
    [...background, competitor, target, ...weak, ...technical],
    ['force', 'worktree', '我在'],
  );
  assert.ok(result.slice(0, 2).some((item) => item.anchor === 'target'));
});
