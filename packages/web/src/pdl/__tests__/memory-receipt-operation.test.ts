import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { scriptSources } from '../runtime';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const DEFAULT_THEME_DIR = path.join(PUBLIC_DIR, 'pdl/themes/default');

function bootMemoryReceiptPdl() {
  const sandbox: Record<string, unknown> = {
    window,
    document,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    URL,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: window.ResizeObserver,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const source of scriptSources) {
    const full = path.join(PUBLIC_DIR, source.replace(/^\/+/, ''));
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }

  for (const lang of ['zh', 'en'] as const) {
    const dir = path.join(DEFAULT_THEME_DIR, 'i18n', lang);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      (sandbox as Record<string, unknown>).__i18n = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      vm.runInContext(`defineI18n(${JSON.stringify(lang)}, __i18n);`, ctx);
    }
  }

  const theme = parseYaml(readFileSync(path.join(DEFAULT_THEME_DIR, 'theme.yaml'), 'utf8')) as {
    pdl: Record<string, unknown>;
  };
  const { pdl, ...manifest } = theme;
  (sandbox as Record<string, unknown>).__pdl = pdl;
  (sandbox as Record<string, unknown>).__manifest = manifest;
  vm.runInContext(`pdlThemeLoad(__pdl, __manifest);`, ctx);

  const themeScript = path.join(DEFAULT_THEME_DIR, 'components/yukis-nest/pending-decisions.js');
  vm.runInContext(readFileSync(themeScript, 'utf8'), ctx, { filename: themeScript });

  vm.runInContext(
    `S.lang = 'zh';
     pdlReads('who', {
       members: function () { return [{ id: 'cat-1', name: 'Mochi', handle: '@mochi' }]; },
       member: function (id) { return { id: id, name: 'Mochi', handle: '@mochi' }; },
       me: function () { return { name: 'You', handle: '@you', timeZone: 'UTC' }; },
     });
     WHO_DATA.me = function () { return { name: 'You', handle: '@you', timeZone: 'UTC' }; };
     WHO_DATA.member = function (id) { return { id: id, name: 'Mochi', handle: '@mochi' }; };
     ioNow = function () { return Date.parse('2026-12-12T12:00:00.000Z'); };`,
    ctx,
  );

  return ctx;
}

function makeEntry(entryId: string, summary: string) {
  return {
    entryId,
    status: 'active',
    sourceStatus: 'current',
    quote: '',
    summary,
    summaryAuthor: { kind: 'agent', catId: 'cat-1' },
    attribution: 'inferred',
    recordedAt: Date.parse('2026-12-12T10:00:00.000Z'),
    source: {
      kind: 'message',
      origin: 't-1#m-0',
      threadId: 't-1',
      messageId: 'm-0',
      author: { kind: 'user', userId: 'u-1' },
      timestamp: Date.parse('2026-12-12T09:59:00.000Z'),
    },
  };
}

function makeMatterRead(options: {
  itemId: string;
  operation: 'create' | 'append' | 'edit' | 'correct' | 'retire_entry' | 'retire' | 'forget';
  revision: number;
  matterTitle: string;
  status?: string;
  titleChange?: { before: string; after: string };
  descriptionChange?: { before: string; after: string };
  entries?: ReturnType<typeof makeEntry>[];
  writeError?: string;
}) {
  const row = {
    itemId: options.itemId,
    target: 'matter',
    statusCode: options.operation === 'create' ? 201 : 200,
    resultRef: 'matter-1',
    status: options.status ?? (options.operation === 'forget' ? 'forgotten' : 'applied'),
    matterWriteRef: {
      actorKey: 'cat-1',
      requestId: `req-${options.revision}`,
      operation: options.operation,
      revision: options.revision,
    },
  };
  return {
    block: {
      kind: 'card',
      v: 1,
      id: `remember_${options.revision}`,
      title: '这次记忆提交结果',
      meta: {
        kind: 'memory_group',
        memoryGroup: { v: 1, groupId: `remember_${options.revision}`, rows: [row] },
      },
    },
    read: {
      rows: [
        {
          row,
          write: options.writeError
            ? { error: options.writeError }
            : {
                operation: options.operation,
                matter: { matterId: 'matter-1', title: options.matterTitle, revision: options.revision },
                recordedAt: Date.parse('2026-12-12T10:00:00.000Z'),
                ...(options.titleChange ? { titleChange: options.titleChange } : {}),
                ...(options.descriptionChange ? { descriptionChange: options.descriptionChange } : {}),
                entries: options.entries ?? [],
              },
        },
      ],
    },
  };
}

function renderRowSummary(ctx: vm.Context, html: string) {
  const host = document.createElement('div');
  host.innerHTML = html;
  const title = host.querySelector('.lr-title')?.textContent?.trim() ?? '';
  const sub = host.querySelector('.lr-sub')?.textContent?.trim() ?? '';
  void ctx;
  return { title, sub, html };
}

describe('Memory receipt collapsed operation distinction (#2275)', () => {
  it('projects distinct writeOp, writeRevision, and writeSummary in memoryGroupVM for edit, append, create, forget, and fallback cases', () => {
    const ctx = bootMemoryReceiptPdl();
    const editCase = makeMatterRead({
      itemId: 'edit-1',
      operation: 'edit',
      revision: 98,
      matterTitle: '新事项标题',
      titleChange: { before: '旧事项标题', after: '新事项标题' },
    });
    const appendCase = makeMatterRead({
      itemId: 'append-1',
      operation: 'append',
      revision: 99,
      matterTitle: '新事项标题',
      entries: [makeEntry('e-1', '补充了验证结论')],
    });
    const createCase = makeMatterRead({
      itemId: 'create-1',
      operation: 'create',
      revision: 1,
      matterTitle: '新事项标题',
      entries: [makeEntry('e-0', '初始立项说明')],
    });
    const appendManyCase = makeMatterRead({
      itemId: 'append-2',
      operation: 'append',
      revision: 100,
      matterTitle: '新事项标题',
      entries: [makeEntry('e-2', '第一条进展'), makeEntry('e-3', '第二条进展')],
    });
    const appendJoinedCase = makeMatterRead({
      itemId: 'append-joined',
      operation: 'append',
      revision: 101,
      matterTitle: '新事项标题',
      entries: [],
    });
    const editBothCase = makeMatterRead({
      itemId: 'edit-both',
      operation: 'edit',
      revision: 102,
      matterTitle: '新事项标题',
      titleChange: { before: '旧事项标题', after: '新事项标题' },
      descriptionChange: { before: '旧说明', after: '新说明' },
    });
    const forgetCase = makeMatterRead({
      itemId: 'forget-1',
      operation: 'forget',
      revision: 103,
      matterTitle: '',
    });
    const unreadableCase = makeMatterRead({
      itemId: 'unreadable-1',
      operation: 'edit',
      revision: 98,
      matterTitle: '新事项标题',
      writeError: 'unavailable',
    });

    const runVM = (fixture: ReturnType<typeof makeMatterRead>, key: string) => {
      (ctx as Record<string, unknown>).__block = fixture.block;
      (ctx as Record<string, unknown>).__read = fixture.read;
      return vm.runInContext(`memoryGroupVM(__block, __read, 't-1', ${JSON.stringify(key)})`, ctx) as {
        rows: Array<{
          title: string;
          state: string;
          unreadable: boolean;
          writeOp: string;
          writeRevision: number | null;
          writeCount: number;
          writeSummary: string;
          write: { op: string; revision: number; joined: boolean } | null;
        }>;
      };
    };

    const editRow = runVM(editCase, 'm1:r98').rows[0];
    const appendRow = runVM(appendCase, 'm2:r99').rows[0];
    const createRow = runVM(createCase, 'm0:r1').rows[0];
    const appendManyRow = runVM(appendManyCase, 'm3:r100').rows[0];
    const appendJoinedRow = runVM(appendJoinedCase, 'm4:r101').rows[0];
    const editBothRow = runVM(editBothCase, 'm5:r102').rows[0];
    const forgetRow = runVM(forgetCase, 'm6:r103').rows[0];
    const unreadableRow = runVM(unreadableCase, 'm7:r98').rows[0];

    expect(editRow.title).toBe('新事项标题');
    expect(appendRow.title).toBe('新事项标题');
    expect(createRow.title).toBe('新事项标题');

    expect(editRow).toMatchObject({
      state: 'applied',
      writeOp: 'edit_title',
      writeRevision: 98,
      writeCount: 0,
      writeSummary: '旧事项标题 → 新事项标题',
    });
    expect(appendRow).toMatchObject({
      state: 'applied',
      writeOp: 'append_one',
      writeRevision: 99,
      writeCount: 1,
      writeSummary: '补充了验证结论',
    });
    expect(createRow).toMatchObject({
      state: 'applied',
      writeOp: 'create',
      writeRevision: 1,
      writeCount: 1,
      writeSummary: '初始立项说明',
    });
    expect(appendManyRow).toMatchObject({
      writeOp: 'append_many',
      writeRevision: 100,
      writeCount: 2,
      writeSummary: '第一条进展',
    });
    expect(appendJoinedRow).toMatchObject({
      writeOp: 'append_joined',
      writeRevision: 101,
      writeCount: 0,
      writeSummary: '',
    });
    expect(appendJoinedRow.write?.joined).toBe(true);
    expect(editBothRow).toMatchObject({
      writeOp: 'edit_both',
      writeRevision: 102,
      writeSummary: '旧事项标题 → 新事项标题 · 新说明',
    });
    expect(forgetRow).toMatchObject({
      state: 'forgotten',
      writeOp: 'forget',
      writeRevision: 103,
      writeSummary: '',
    });
    expect(unreadableRow).toMatchObject({
      unreadable: true,
      write: null,
      writeOp: 'edit',
      writeRevision: 98,
      writeSummary: '',
    });

    // Refused and legacy rows do not claim a write operation.
    (ctx as Record<string, unknown>).__refusedBlock = {
      kind: 'card',
      v: 1,
      id: 'remember_refused',
      title: '这次记忆提交结果',
      meta: { kind: 'memory_group', memoryGroup: { v: 1, groupId: 'remember_refused', rows: [] } },
    };
    (ctx as Record<string, unknown>).__refusedRead = {
      rows: [
        {
          row: { itemId: 'bad', target: 'matter', statusCode: 422, error: 'conflict' },
        },
        {
          row: { itemId: 'legacy', target: 'matter', statusCode: 200, status: 'saved', resultRef: 'matter-1' },
          matter: { matter: { matterId: 'matter-1', title: '旧版事项', description: '说明' }, entries: [] },
        },
      ],
    };
    const misc = vm.runInContext(`memoryGroupVM(__refusedBlock, __refusedRead, 't-1', 'm8:misc')`, ctx) as {
      rows: Array<{
        state: string;
        writeOp: string;
        writeRevision: number | null;
        writeSummary: string;
        legacy: boolean;
      }>;
    };
    expect(misc.rows[0]).toMatchObject({ state: 'refused', writeOp: '', writeRevision: null, writeSummary: '' });
    expect(misc.rows[1]).toMatchObject({
      state: 'saved',
      legacy: true,
      writeOp: '',
      writeRevision: null,
      writeSummary: '',
    });
  });

  it('renders distinct collapsed rows in CHAT_RICH (Host base template) across zh and en', () => {
    const ctx = bootMemoryReceiptPdl();
    const editFixture = makeMatterRead({
      itemId: 'edit-1',
      operation: 'edit',
      revision: 98,
      matterTitle: 'Unified Title',
      titleChange: { before: 'Old Title', after: 'Unified Title' },
    });
    const appendFixture = makeMatterRead({
      itemId: 'append-1',
      operation: 'append',
      revision: 99,
      matterTitle: 'Unified Title',
      entries: [makeEntry('e-1', 'Appended progress note')],
    });
    const createFixture = makeMatterRead({
      itemId: 'create-1',
      operation: 'create',
      revision: 1,
      matterTitle: 'Unified Title',
      entries: [makeEntry('e-0', 'Initial matter scope')],
    });
    const appendManyFixture = makeMatterRead({
      itemId: 'append-2',
      operation: 'append',
      revision: 100,
      matterTitle: 'Unified Title',
      entries: [makeEntry('e-2', 'First update'), makeEntry('e-3', 'Second update')],
    });
    const forgetFixture = makeMatterRead({
      itemId: 'forget-1',
      operation: 'forget',
      revision: 101,
      matterTitle: '',
    });

    const renderHostBase = (fixture: ReturnType<typeof makeMatterRead>, key: string, lang: 'zh' | 'en') => {
      (ctx as Record<string, unknown>).__block = fixture.block;
      (ctx as Record<string, unknown>).__read = fixture.read;
      const html = vm.runInContext(
        `S.lang = ${JSON.stringify(lang)};
         (function () {
           var group = memoryGroupVM(__block, __read, 't-1', ${JSON.stringify(key)});
           var scope = { rich: { rk: 'card', type: 'card.memory_group', title: __block.title, group: group } };
           return pvBlocks([__pdl.frags.CHAT_RICH], scope, scope);
         })();`,
        ctx,
      ) as string;
      return renderRowSummary(ctx, html);
    };

    const zhEdit = renderHostBase(editFixture, 'm1:r98', 'zh');
    const zhAppend = renderHostBase(appendFixture, 'm2:r99', 'zh');
    const zhCreate = renderHostBase(createFixture, 'm0:r1', 'zh');
    const zhAppendMany = renderHostBase(appendManyFixture, 'm3:r100', 'zh');
    const zhForget = renderHostBase(forgetFixture, 'm4:r101', 'zh');

    expect(zhEdit.title).toBe('Unified Title');
    expect(zhAppend.title).toBe('Unified Title');
    expect(zhCreate.title).toBe('Unified Title');
    expect(zhEdit.sub).toBe('修改标题 · 第 98 版 · Old Title → Unified Title');
    expect(zhAppend.sub).toBe('追加 1 条进展 · 第 99 版 · Appended progress note');
    expect(zhCreate.sub).toBe('新建事情页 · 第 1 版 · Initial matter scope');
    expect(zhAppendMany.sub).toBe('追加 2 条进展 · 第 100 版 · First update');
    expect(zhForget.sub).toBe('遗忘事情页 · 第 101 版');
    expect(new Set([zhEdit.sub, zhAppend.sub, zhCreate.sub]).size).toBe(3);

    const enEdit = renderHostBase(editFixture, 'm1:r98', 'en');
    const enAppend = renderHostBase(appendFixture, 'm2:r99', 'en');
    const enCreate = renderHostBase(createFixture, 'm0:r1', 'en');
    const enAppendMany = renderHostBase(appendManyFixture, 'm3:r100', 'en');
    const enForget = renderHostBase(forgetFixture, 'm4:r101', 'en');

    expect(enEdit.sub).toBe('Updated title · v98 · Old Title → Unified Title');
    expect(enAppend.sub).toBe('Appended 1 update · v99 · Appended progress note');
    expect(enCreate.sub).toBe('Created matter · v1 · Initial matter scope');
    expect(enAppendMany.sub).toBe('Appended 2 updates · v100 · First update');
    expect(enForget.sub).toBe('Forgot matter · v101');
    for (const rendered of [enEdit, enAppend, enCreate, enAppendMany, enForget]) {
      expect(rendered.html).not.toContain('memoryGroup.');
    }
  });

  it('renders distinct collapsed rows in chat.rich/card.memory_group both via ynChatStream and without ynReceiptTitle (e.g. threadExport) in zh and en', () => {
    const ctx = bootMemoryReceiptPdl();
    const editFixture = makeMatterRead({
      itemId: 'edit-1',
      operation: 'edit',
      revision: 98,
      matterTitle: '项目收尾',
      titleChange: { before: '项目推进', after: '项目收尾' },
    });
    const appendFixture = makeMatterRead({
      itemId: 'append-1',
      operation: 'append',
      revision: 99,
      matterTitle: '项目收尾',
      entries: [makeEntry('e-1', '已核对发布清单')],
    });
    const createFixture = makeMatterRead({
      itemId: 'create-1',
      operation: 'create',
      revision: 1,
      matterTitle: '项目收尾',
      entries: [makeEntry('e-0', '建立跟踪页')],
    });
    const forgetFixture = makeMatterRead({
      itemId: 'forget-1',
      operation: 'forget',
      revision: 100,
      matterTitle: '',
    });

    const renderTypedCard = (
      fixture: ReturnType<typeof makeMatterRead>,
      key: string,
      lang: 'zh' | 'en',
      decoratedByStream: boolean,
    ) => {
      (ctx as Record<string, unknown>).__block = fixture.block;
      (ctx as Record<string, unknown>).__read = fixture.read;
      const html = vm.runInContext(
        `S.lang = ${JSON.stringify(lang)};
         (function () {
           var group = memoryGroupVM(__block, __read, 't-1', ${JSON.stringify(key)});
           var item = {
             mid: ${JSON.stringify(key)},
             kind: 'cat',
             embeds: [{ key: ${JSON.stringify(key)}, blockId: __block.id, rich: { rk: 'card', type: 'card.memory_group', title: __block.title, group: group } }],
           };
           var rich = item.embeds[0].rich;
           if (${JSON.stringify(decoratedByStream)}) {
             var orig = VM.chatStream;
             VM.chatStream = function () { return { items: [item] }; };
             try {
               rich = VM.ynChatStream().items[0].embeds[0].rich;
             } finally {
               VM.chatStream = orig;
             }
           }
           var node = pdlTyped('chat.rich', 'card.memory_group');
           return pvBlocks(node.blocks, rich, rich);
         })();`,
        ctx,
      ) as string;
      return renderRowSummary(ctx, html);
    };

    // 1. Default chat stream (ynChatStream + chat.rich/card.memory_group) in zh.
    const streamZhEdit = renderTypedCard(editFixture, 'm1:r98', 'zh', true);
    const streamZhAppend = renderTypedCard(appendFixture, 'm2:r99', 'zh', true);
    const streamZhCreate = renderTypedCard(createFixture, 'm0:r1', 'zh', true);
    const streamZhForget = renderTypedCard(forgetFixture, 'm3:r100', 'zh', true);
    expect(streamZhEdit.title).toBe('标题已更新 · v98');
    expect(streamZhEdit.sub).toContain('项目推进 → 项目收尾');
    expect(streamZhEdit.sub).toContain('项目收尾');
    expect(streamZhAppend.title).toBe('已追加 1 条进展 · v99');
    expect(streamZhAppend.sub).toContain('已核对发布清单');
    expect(streamZhCreate.title).toBe('已创建事情 · v1');
    expect(streamZhForget.title).toBe('事情已遗忘 · v100');

    // 2. Default chat stream in en: localized English labels (no hardcoded Chinese).
    const streamEnEdit = renderTypedCard(editFixture, 'm1:r98', 'en', true);
    const streamEnAppend = renderTypedCard(appendFixture, 'm2:r99', 'en', true);
    const streamEnCreate = renderTypedCard(createFixture, 'm0:r1', 'en', true);
    const streamEnForget = renderTypedCard(forgetFixture, 'm3:r100', 'en', true);
    expect(streamEnEdit.title).toBe('Updated title · v98');
    expect(streamEnAppend.title).toBe('Appended 1 update · v99');
    expect(streamEnCreate.title).toBe('Created matter · v1');
    expect(streamEnForget.title).toBe('Forgot matter · v100');
    for (const rendered of [streamEnEdit, streamEnAppend, streamEnCreate, streamEnForget]) {
      expect(rendered.title).not.toMatch(/[\u4e00-\u9fff]/);
    }

    // 3. Fallback path without ynReceiptTitle (e.g. threadExport / replay theater) in zh and en.
    const exportZhEdit = renderTypedCard(editFixture, 'm1:r98', 'zh', false);
    const exportZhAppend = renderTypedCard(appendFixture, 'm2:r99', 'zh', false);
    const exportZhCreate = renderTypedCard(createFixture, 'm0:r1', 'zh', false);
    expect(exportZhEdit.title).toBe('项目收尾');
    expect(exportZhAppend.title).toBe('项目收尾');
    expect(exportZhEdit.sub).toBe('修改标题 · 第 98 版 · 项目推进 → 项目收尾');
    expect(exportZhAppend.sub).toBe('追加 1 条进展 · 第 99 版 · 已核对发布清单');
    expect(exportZhCreate.sub).toBe('新建事情页 · 第 1 版 · 建立跟踪页');
    expect(exportZhEdit.sub).not.toBe(exportZhAppend.sub);

    const exportEnEdit = renderTypedCard(editFixture, 'm1:r98', 'en', false);
    const exportEnAppend = renderTypedCard(appendFixture, 'm2:r99', 'en', false);
    expect(exportEnEdit.sub).toBe('Updated title · v98 · 项目推进 → 项目收尾');
    expect(exportEnAppend.sub).toBe('Appended 1 update · v99 · 已核对发布清单');
    expect(exportEnEdit.sub).not.toBe(exportEnAppend.sub);

    // 4. Unreadable write-receipt fallback still distinguishes edit (rev 98) vs append (rev 99) via matterWriteRef.
    const unreadableEdit = makeMatterRead({
      itemId: 'unreadable-edit',
      operation: 'edit',
      revision: 98,
      matterTitle: '项目收尾',
      writeError: 'unavailable',
    });
    const unreadableAppend = makeMatterRead({
      itemId: 'unreadable-append',
      operation: 'append',
      revision: 99,
      matterTitle: '项目收尾',
      writeError: 'unavailable',
    });
    const unreadableZhEdit = renderTypedCard(unreadableEdit, 'm4:r98', 'zh', true);
    const unreadableZhAppend = renderTypedCard(unreadableAppend, 'm5:r99', 'zh', true);
    expect(unreadableZhEdit.sub).toBe('修改说明或标题 · 第 98 版');
    expect(unreadableZhAppend.sub).toBe('追加 · 第 99 版');
    expect(unreadableZhEdit.sub).not.toBe(unreadableZhAppend.sub);

    const unreadableEnEdit = renderTypedCard(unreadableEdit, 'm4:r98', 'en', true);
    const unreadableEnAppend = renderTypedCard(unreadableAppend, 'm5:r99', 'en', true);
    expect(unreadableEnEdit.sub).toBe('Updated matter · v98');
    expect(unreadableEnAppend.sub).toBe('Appended · v99');
    expect(unreadableEnEdit.sub).not.toBe(unreadableEnAppend.sub);

    // 5. Refused and legacy rows preserve their existing status badges without claiming a write operation.
    (ctx as Record<string, unknown>).__miscBlock = {
      kind: 'card',
      v: 1,
      id: 'remember_misc',
      title: '这次记忆提交结果',
      meta: { kind: 'memory_group', memoryGroup: { v: 1, groupId: 'remember_misc', rows: [] } },
    };
    (ctx as Record<string, unknown>).__miscRead = {
      rows: [
        { row: { itemId: 'refused-1', target: 'matter', statusCode: 422, error: 'stale_revision' } },
        {
          row: { itemId: 'legacy-1', target: 'matter', statusCode: 200, status: 'saved', resultRef: 'matter-1' },
          matter: { matter: { matterId: 'matter-1', title: 'Legacy Matter', description: 'Body' }, entries: [] },
        },
      ],
    };
    const miscHtml = vm.runInContext(
      `S.lang = 'en';
       (function () {
         var group = memoryGroupVM(__miscBlock, __miscRead, 't-1', 'm6:misc');
         var rich = { rk: 'card', type: 'card.memory_group', title: __miscBlock.title, group: group };
         var node = pdlTyped('chat.rich', 'card.memory_group');
         return pvBlocks(node.blocks, rich, rich);
       })();`,
      ctx,
    ) as string;
    const miscHost = document.createElement('div');
    miscHost.innerHTML = miscHtml;
    const miscSubs = Array.from(miscHost.querySelectorAll('.lr-sub'), (el) => el.textContent?.trim() ?? '');
    expect(miscSubs).toEqual(['Not saved stale_revision', 'Saved']);
    expect(miscHtml).not.toContain('memoryGroup.');
  });
});
