// The changes panel of the demo project: status, the diff, recent commits, branch health.
import { createHash } from 'node:crypto';
import { MAIN, NOTES, WORKTREES, worktreeOf } from './demo-workspace-files.mjs';
import { CHANGED, marked, NOTE_PATH, TEXTS } from './demo-workspace-texts.mjs';

// One hunk per file, three lines of context around the changed stretch, as `git diff` prints it.
function patch(path, text) {
  const lines = marked(text);
  const changed = lines.flatMap((line, index) => (line[0] === ' ' ? [] : [index]));
  const from = Math.max(0, changed[0] - 3);
  const hunk = lines.slice(from, changed.at(-1) + 4);
  const count = (drop) => hunk.filter((line) => line[0] !== drop).length;
  const range = `@@ -${from + 1},${count('+')} +${from + 1},${count('-')} @@`;
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, range, ...hunk].join('\n');
}
function untracked(path) {
  const lines = TEXTS[path].trimEnd().split('\n');
  const head = [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`];
  return [...head, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n');
}
const DIFF = `${[...CHANGED.map(([path, , text]) => patch(path, text)), untracked(NOTE_PATH)].join('\n')}\n`;

// A member commits under its own git name (breed and model), as the host sets it for each one.
// [short hash, author, hours ago, subject, files as `git show --stat` lists them]
const COMMITS = [
  [
    '8c2f41d7',
    'Ragdoll-Opus-5.5',
    0.5,
    '列表接口加 year 参数，筛选组件先占位',
    ['app/api/books/route.ts | 9 ++++++---', 'app/books/YearFilter.tsx | 13 +++++++++++++'],
  ],
  [
    '5d07be92',
    'Ragdoll-Opus-5.5',
    25,
    '升级 next 到 15.1.3，其余依赖只动小版本',
    ['package.json | 10 +++++-----', 'pnpm-lock.yaml | 148 ++++++++++++++-------------'],
  ],
  [
    'b1e64a03',
    'Siamese-Gemini-3.8',
    72,
    '搜索结果里高亮关键词',
    [
      'app/globals.css | 6 ++++++',
      'app/search/Highlight.tsx | 31 +++++++++++++++++++++++++++++++',
      'app/search/page.tsx | 9 ++++++---',
    ],
  ],
  [
    'e97c3f58',
    'Moonshot-Kimi-k3',
    98,
    '导出接口支持 Markdown',
    [
      'app/api/export/route.ts | 27 ++++++++++++++++++++++-----',
      'lib/export.ts | 44 ++++++++++++++++++++++++++++++++++++++++++++',
    ],
  ],
];

export function git(now) {
  // An author date as `git log --format=%aI` prints it: local time with its offset, no milliseconds.
  const authored = (hours) => `${new Date(now - (hours - 8) * 3_600_000).toISOString().slice(0, 19)}+08:00`;
  const commits = COMMITS.map(([short, author, hours, subject]) => ({
    hash: short + createHash('sha1').update(short).digest('hex').slice(8),
    short,
    author,
    date: authored(hours),
    subject,
  }));
  const status = (worktreeId) => {
    const group = (name) => CHANGED.filter((entry) => entry[1] === name).map(([path]) => ({ status: 'M', path }));
    const dirty = worktreeId === MAIN;
    return {
      worktreeId,
      branch: worktreeOf(worktreeId)?.branch ?? '',
      staged: dirty ? group('staged') : [],
      unstaged: dirty ? group('unstaged') : [],
      untracked: dirty ? [{ status: '??', path: NOTE_PATH }] : [],
    };
  };
  return {
    status,
    // The older history is the same on every reading-notes branch; the newest commit is only on this one.
    log: (worktreeId) => ({
      worktreeId,
      commits: worktreeId === MAIN ? commits : worktreeOf(worktreeId)?.root.startsWith(NOTES) ? commits.slice(1) : [],
    }),
    show: (worktreeId, hash) => ({
      worktreeId,
      hash,
      files: (COMMITS.find(([short]) => hash.startsWith(short))?.[4] ?? []).map((line) => {
        const [path, summary] = line.split(' | ');
        return { path, summary };
      }),
    }),
    health: (worktreeId) => {
      const siblings =
        Object.values(WORKTREES).find((entries) => entries.some((entry) => entry.id === worktreeId)) ?? [];
      const merged = {
        name: 'fix/search-highlight',
        lastCommitDate: authored(72),
        author: COMMITS[2][1],
        mergedInto: 'main',
      };
      return {
        staleBranches: siblings.length > 1 ? [merged] : [],
        worktrees: siblings.map(({ root, branch, head }) => ({ path: root, branch, head, isOrphan: false })),
        runtimeDrift: null,
      };
    },
    diff: (worktreeId, view) => {
      const { staged, unstaged, untracked: fresh } = status(worktreeId);
      const changedFiles = [...staged, ...unstaged, ...fresh].sort((a, b) => a.path.localeCompare(b.path));
      if (view === 'count') return { worktreeId, changedFileCount: changedFiles.length };
      return { worktreeId, changedFiles, diff: view === 'files' || !changedFiles.length ? '' : DIFF };
    },
  };
}
