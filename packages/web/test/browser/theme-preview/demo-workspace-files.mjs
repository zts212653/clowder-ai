// The demo projects' checkouts, and what the file tree, a file and a search answer for them.
import { createHash } from 'node:crypto';
import { NOTE_PATH, TEXTS } from './demo-workspace-texts.mjs';

export const NOTES = '/Users/demo/code/reading-notes';
export const MAIN = '4e7a10_reading-notes';
// One checkout per project; reading-notes also has the linked worktree the export document is written in.
export const WORKTREES = {
  [NOTES]: [
    { id: MAIN, root: NOTES, branch: 'feat/year-filter', head: '8c2f41d7' },
    { id: '4e7a10_reading-notes-export', root: `${NOTES}-export`, branch: 'docs/export', head: '5be09a13' },
  ],
  '/Users/demo/code/clowder-ai': [
    { id: 'c93b02_clowder-ai', root: '/Users/demo/code/clowder-ai', branch: 'main', head: 'c40f7e19' },
  ],
  '/Users/demo/code/personal-site': [
    { id: '17d5ae_personal-site', root: '/Users/demo/code/personal-site', branch: 'main', head: '2a6d90b4' },
  ],
};
export const worktreeOf = (id) =>
  Object.values(WORKTREES)
    .flat()
    .find((entry) => entry.id === id);

// Every file of the project; only the ones in TEXTS have their content written out.
const PATHS = [
  ...Object.keys(TEXTS),
  'app/api/export/route.ts',
  'app/books/[id]/page.tsx',
  'app/books/BookList.tsx',
  'app/search/Highlight.tsx',
  'app/search/page.tsx',
  'app/globals.css',
  'app/layout.tsx',
  'app/page.tsx',
  'docs/schema.md',
  'lib/db.ts',
  'lib/export.ts',
  'public/robots.txt',
  'scripts/import-notes.ts',
  'scripts/seed.ts',
  'biome.json',
  'next.config.mjs',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'vitest.config.ts',
].sort();
const MIMES = {
  ts: 'text/typescript',
  tsx: 'text/tsx',
  json: 'application/json',
  md: 'text/markdown',
  css: 'text/css',
};

// Three levels at a time, folders first: a folder on the third level comes without children and is read when opened.
export function tree(paths, base = '', depth = 3) {
  if (depth === 0) return undefined;
  const under = base ? `${base}/` : '';
  const names = new Set(
    paths.filter((path) => path.startsWith(under)).map((path) => path.slice(under.length).split('/')[0]),
  );
  return [...names]
    .map((name) => {
      const path = under + name;
      return paths.includes(path)
        ? { name, path, type: 'file' }
        : { name, path, type: 'directory', children: tree(paths, path, depth - 1) };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
}
export function pathsOf(worktreeId) {
  if (worktreeId === MAIN) return PATHS;
  if (worktreeOf(worktreeId)?.root.startsWith(NOTES))
    return [...PATHS.filter((path) => path !== NOTE_PATH), 'docs/export.md'];
  return ['README.md', 'package.json'];
}
export function file(worktreeId, path) {
  const root = worktreeOf(worktreeId)?.root;
  if (!root || !pathsOf(worktreeId).includes(path)) return null;
  const extension = path.split('.').pop();
  // Only this project's main checkout has its files written out; anywhere else a file says it was not prepared.
  const content =
    (root === NOTES && TEXTS[path]) || (extension === 'json' ? '{}\n' : '演示数据没有准备这份文件的内容。\n');
  return {
    path,
    absolutePath: `${root}/${path}`,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
    size: Buffer.byteLength(content),
    mime: MIMES[extension] ?? 'text/plain',
    truncated: false,
    binary: false,
  };
}
export function search(worktreeId, query, type) {
  const needle = String(query).toLowerCase();
  const paths = pathsOf(worktreeId);
  if (type === 'filename')
    return paths
      .filter((path) => path.toLowerCase().includes(needle))
      .map((path) => ({ path, line: 0, content: '', contextBefore: '', contextAfter: '' }));
  return paths.flatMap((path) => {
    const lines = (file(worktreeId, path)?.content ?? '').split('\n');
    return lines.flatMap((content, index) =>
      content.toLowerCase().includes(needle)
        ? [
            {
              path,
              line: index + 1,
              content,
              contextBefore: lines.slice(Math.max(0, index - 2), index).join('\n'),
              contextAfter: lines.slice(index + 1, index + 3).join('\n'),
            },
          ]
        : [],
    );
  });
}
