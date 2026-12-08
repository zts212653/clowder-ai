// What is written in the demo project: the four files this conversation changed, its note, and the files
// anyone opens first. Made up; no file on this machine is read.

// A changed file is written once: its whole text with a mark in the first column (' ' kept, '+' added, '-' removed;
// an empty line is a kept blank line). The file view and the diff are both read from it, so they cannot disagree.
const YEAR_FILTER = `
 'use client';

-import { useRouter } from 'next/navigation';
+import { usePathname, useRouter, useSearchParams } from 'next/navigation';
+import { useState } from 'react';

 interface YearFilterProps {
   years: number[];
 }

+/** 年份筛选：桌面端是一排年份，手机上收进底部抽屉。选中的年份写在地址里，刷新不丢。 */
 export function YearFilter({ years }: YearFilterProps) {
   const router = useRouter();
-  // TODO: 先占位，等接口支持 year 参数
-  return <span className="year-filter">{years.length} 个年份</span>;
+  const pathname = usePathname();
+  const params = useSearchParams();
+  // 手机上年份多，横滑要滑很久；抽屉一屏放得下十几年
+  const [open, setOpen] = useState(false);
+  const current = params.get('year');
+
+  const choose = (year: number | null) => {
+    const next = new URLSearchParams(params);
+    if (year === null) next.delete('year');
+    else next.set('year', String(year));
+    router.replace(pathname + '?' + next, { scroll: false });
+    setOpen(false);
+  };
+
+  const options = [null, ...years].map((year) => (
+    <button
+      key={year ?? 'all'}
+      type="button"
+      aria-pressed={current === (year === null ? null : String(year))}
+      onClick={() => choose(year)}
+    >
+      {year ?? '全部'}
+    </button>
+  ));
+
+  return (
+    <div className="year-filter">
+      <div className="year-filter-tabs">{options}</div>
+      <button type="button" className="year-filter-toggle" onClick={() => setOpen(true)}>
+        {current ?? '全部年份'}
+      </button>
+      {open && (
+        <div className="year-filter-drawer" role="dialog" aria-label="按年份筛选">
+          <p className="year-filter-title">按年份筛选</p>
+          {options}
+        </div>
+      )}
+    </div>
+  );
 }
`;
const ROUTE = `
 import { NextResponse } from 'next/server';
 import { openDb } from '@/lib/db';

 interface BookRow {
   id: number;
   title: string;
   author: string;
   year: number;
   finished_at: string;
   rating: number | null;
   note_count: number;
 }

 export interface Book {
   id: number;
   title: string;
   author: string;
   year: number;
   finishedAt: string;
   rating: number | null;
   noteCount: number;
 }

 function toBook(row: BookRow): Book {
   return {
     id: row.id,
     title: row.title,
     author: row.author,
     year: row.year,
     finishedAt: row.finished_at,
     rating: row.rating,
     noteCount: row.note_count,
   };
 }

+/** 只接受四位数字的年份；别的值一律当作没传，回落到「全部」。 */
+function parseYear(value: string | null): number | null {
+  if (!value || !/^\\d{4}$/.test(value)) return null;
+  return Number(value);
+}
+
 export async function GET(request: Request) {
   const { searchParams } = new URL(request.url);
-  const year = searchParams.get('year');
+  const year = parseYear(searchParams.get('year'));
   const db = await openDb();
   const rows = year
-    ? await db.all('SELECT * FROM books WHERE year = ' + year + ' ORDER BY finished_at DESC')
+    ? await db.all('SELECT * FROM books WHERE year = ? ORDER BY finished_at DESC', [year])
     : await db.all('SELECT * FROM books ORDER BY finished_at DESC');
   return NextResponse.json({ books: rows.map(toBook), year });
 }
`;
const ROUTE_TEST = `
 import { describe, expect, it } from 'vitest';
 import { GET } from './route';

 const get = (query = '') => GET(new Request('http://localhost/api/books' + query));

 describe('GET /api/books', () => {
   it('不带参数时返回全部，按读完的日期倒序', async () => {
     const { books } = await (await get()).json();
     expect(books.length).toBeGreaterThan(1);
     expect(books[0].finishedAt >= books[1].finishedAt).toBe(true);
   });

   it('year 为空时回落到全部', async () => {
     const { books, year } = await (await get('?year=')).json();
     expect(year).toBeNull();
     expect(books.length).toBeGreaterThan(1);
   });
+
+  it('只返回指定年份读完的书', async () => {
+    const { books, year } = await (await get('?year=2025')).json();
+    expect(year).toBe(2025);
+    expect(books.every((book: { year: number }) => book.year === 2025)).toBe(true);
+  });
+
+  it('year 不是四位数字时当作没传，不会进到查询里', async () => {
+    const { books, year } = await (await get('?year=2025%20OR%201=1')).json();
+    expect(year).toBeNull();
+    expect(books.length).toBeGreaterThan(1);
+  });
 });
`;
const PAGE = `
 import type { Book } from '../api/books/route';
 import { BookList } from './BookList';
+import { YearFilter } from './YearFilter';

 const API = process.env.NOTES_API ?? 'http://localhost:3000';
+const FIRST_YEAR = 2019;

-async function loadBooks(): Promise<Book[]> {
-  const response = await fetch(API + '/api/books', { cache: 'no-store' });
+async function loadBooks(year?: string): Promise<Book[]> {
+  const query = year ? '?year=' + encodeURIComponent(year) : '';
+  const response = await fetch(API + '/api/books' + query, { cache: 'no-store' });
   if (!response.ok) throw new Error('读书记录没取回来');
   const { books } = await response.json();
   return books;
 }

-export default async function BooksPage() {
-  const books = await loadBooks();
-  const sorted = [...books].sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
+export default async function BooksPage({ searchParams }: { searchParams: Promise<{ year?: string }> }) {
+  const { year } = await searchParams;
+  const books = await loadBooks(year);
+  const thisYear = new Date().getFullYear();
+  const years = Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, index) => thisYear - index);
   return (
     <main className="books">
-      <h1>读过的书</h1>
-      <BookList books={sorted} />
+      <header className="books-head">
+        <h1>读过的书</h1>
+        <YearFilter years={years} />
+      </header>
+      <BookList books={books} />
     </main>
   );
 }
`;
// [path, where it sits in the status, marked text]
export const CHANGED = [
  ['app/api/books/route.ts', 'staged', ROUTE],
  ['app/books/YearFilter.tsx', 'staged', YEAR_FILTER],
  ['app/api/books/route.test.ts', 'unstaged', ROUTE_TEST],
  ['app/books/page.tsx', 'unstaged', PAGE],
];
export const NOTE_PATH = 'docs/year-filter.md';
export const TEXTS = {
  [NOTE_PATH]: `# 年份筛选

列表页按读完的年份筛选。选中的年份写在地址里（\`/books?year=2025\`），刷新和分享都不丢。

## 桌面端

标题右边一排年份，点一下切换，点「全部」取消。

## 手机

对比了两种做法：

| | 横滑标签 | 底部抽屉 |
| --- | --- | --- |
| 年份多的时候 | 要滑很久 | 一屏放得下十几年 |
| 单手操作 | 够得到 | 够得到 |
| 占的位置 | 标题下面一整行 | 只有一个按钮 |

倾向底部抽屉，等确认。

## 接口

\`GET /api/books?year=2025\`。\`year\` 只接受四位数字，别的值当作没传。
`,
  'README.md': `# 读书笔记

自己用的读书记录：读过哪些书、哪天读完、每本书记了什么。

## 跑起来

\`\`\`bash
pnpm install
pnpm seed      # 往本地数据库里放几本示例书
pnpm dev       # http://localhost:3000
\`\`\`

## 目录

- \`app/\`：页面和接口。列表在 \`app/books\`，搜索在 \`app/search\`
- \`lib/\`：数据库连接、导出
- \`scripts/\`：导入旧笔记、放示例数据
- \`docs/\`：表结构和各功能的说明

## 测试

\`\`\`bash
pnpm test          # 全部
pnpm test books    # 只跑列表接口
\`\`\`
`,
  'package.json': `{
  "name": "reading-notes",
  "version": "0.4.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "test": "vitest run",
    "seed": "tsx scripts/seed.ts",
    "check": "biome check ."
  },
  "dependencies": {
    "next": "15.1.3",
    "react": "19.0.0",
    "react-dom": "19.0.0",
    "sqlite": "5.1.1",
    "sqlite3": "5.1.7"
  },
  "devDependencies": {
    "@biomejs/biome": "2.4.1",
    "@types/react": "19.0.2",
    "tsx": "4.19.2",
    "typescript": "5.7.2",
    "vitest": "2.1.8"
  }
}
`,
};
export const marked = (text) =>
  text
    .slice(1, -1)
    .split('\n')
    .map((line) => line || ' ');
const kept = (text, drop) => marked(text).filter((line) => line[0] !== drop);
for (const [path, , text] of CHANGED)
  TEXTS[path] = `${kept(text, '-')
    .map((line) => line.slice(1))
    .join('\n')}\n`;
