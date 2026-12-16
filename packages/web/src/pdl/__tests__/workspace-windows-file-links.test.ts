// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

function renderChat(text: string) {
  const read = (path: string) => readFileSync(resolve(process.cwd(), 'public/pdl', path), 'utf8');
  const escapeHtml = read('engine/core.js')
    .split('\n')
    .find((line) => line.startsWith('function h('));
  const markdown = new Function(
    'const MD_REF = {};\n' +
      escapeHtml +
      '\n' +
      read('library/markdown.js').split('function annotationHtml')[0] +
      '\nreturn mdInline;',
  )();
  const host = document.createElement('div');
  host.innerHTML = markdown(text);
  return host;
}

test('chat retains the Windows file target and decodes its href exactly once', () => {
  const host = renderChat(
    '[architecture](/G:/AIwork/docs/agent-access-architecture.html) ' +
      '[encoded](/G:/AIwork/My%20File%2520%26%22.html) ' +
      '[native](<G:/AIwork/My File.html>) [relative](docs/My%20File.md) ' +
      '[external](https://example.com/My%20File.md) ' +
      '[delivery](/api/workspace/file/download?worktreeId=wt&path=docs%2FA+B%2B%2520%26C.md)',
  );
  expect(
    Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-act="fileOpen"]'), (link) => link.dataset.v),
  ).toEqual([
    '/G:/AIwork/docs/agent-access-architecture.html',
    '/G:/AIwork/My File%20&".html',
    '/G:/AIwork/My File.html',
    'docs/My File.md',
    '/api/workspace/file/download?worktreeId=wt&path=docs%2FA+B%2B%2520%26C.md',
  ]);
  expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.com/My%20File.md');
});

test('external links stay external and only workspace file API routes stay file-open', () => {
  const raw = '/api/workspace/file/raw?worktreeId=wt&path=docs%2FMy%20File%23L4%2Bb.md&hint=12:7';
  const download = '/api/workspace/file/download?worktreeId=wt&path=docs%2FMy%20File%2Bb.md';
  const host = renderChat(
    '[http](http://example.com/report.html:12:7#L1-L2) ' +
      '[https](https://example.com/My%20File.md?x=1) ' +
      '[plugin](/api/plugins/official.example/credential/v1?threadId=t1) ' +
      '[status](/api/health) ' +
      `[raw](${raw}) [download](${download}) ` +
      '[unc](file://server/share/My%20File.md#L4-L5)',
  );
  expect(Array.from(host.querySelectorAll<HTMLAnchorElement>('a.md-ext'), (link) => link.getAttribute('href'))).toEqual(
    ['http://example.com/report.html:12:7#L1-L2', 'https://example.com/My%20File.md?x=1', '/api/health'],
  );
  expect(
    Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-act="fileOpen"]'), (link) => link.dataset.v),
  ).toEqual([raw, download, '//server/share/My File.md:4-5']);
  expect(host.querySelector('button[data-act="previewUrl"]')?.getAttribute('data-v')).toBe(
    '/api/plugins/official.example/credential/v1?threadId=t1',
  );
});

test('Markdown file locations keep the line hint without passing it as part of a filename', async () => {
  const raw = '/api/workspace/file/raw?worktreeId=wt&path=a%23L4%2Bb%2520.md&hint=12:7';
  const url = 'https://example.com/report.html:12:7#L12-L13';
  const host = renderChat(
    '[bare](report.md:12:7) [range](docs/report.md:12-13) [relative](./report.docx#L12-L13) ' +
      '[drive](G:/demo/chart.png:12:7) [root](/G:/demo/report.html#L12) [uri](file:///G:/demo/report.html#L1-L3) ' +
      `[fragment](note.md#L7) [literal](./a%23L12) [encoded](./b%2523L12) [raw](${raw}) [external](${url})`,
  );
  expect(host.querySelector('a')?.getAttribute('href')).toBe(url);
  const links = Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-act="fileOpen"]'), (b) => b.dataset.v);
  expect(links).toEqual([
    'report.md:12:7',
    'docs/report.md:12-13',
    './report.docx:12-13',
    '/G:/demo/chart.png:12:7',
    '/G:/demo/report.html:12',
    '/G:/demo/report.html:1-3',
    'note.md:7',
    './a#L12',
    './b%23L12',
    raw,
  ]);

  const script = readFileSync(resolve(process.cwd(), 'public/pdl-app/project.js'), 'utf8');
  const requests: string[] = [];
  const actions = new Function(
    'chatAction',
    'const A={}, S={ws:{wt:"root"}}, workbenchModels=()=>({worktrees:[]}), inlineXlsx=()=>false; ' +
      'const toast=()=>{}, tc=x=>x; let editingOfficeFile;\n' +
      script.slice(script.indexOf('  A.wsFile ='), script.indexOf('  REGION_TABS.panel.afterSwitch =')) +
      '\nreturn A;',
  )(async (_name: string, data: { p: string }) => {
    requests.push(data.p);
    return false;
  });
  for (const v of links) await actions.fileOpen({ v });
  await actions.wsFile({ p: 'tree/literal#L12' });
  expect(requests).toEqual([
    'report.md',
    'docs/report.md',
    'report.docx',
    '/G:/demo/chart.png',
    '/G:/demo/report.html',
    '/G:/demo/report.html',
    'note.md',
    'a#L12',
    'b%23L12',
    raw,
    'tree/literal#L12',
  ]);
});

test('one workspace file model keeps the same local actions through HTML, source and Office tabs', () => {
  const scripts = readFileSync(resolve(process.cwd(), 'public/pdl-app/workbench-data.js'), 'utf8');
  const root = { ws: { fileMode: 'render' } };
  const file = { path: 'design/My File%20.html', content: '<h1>Document</h1>', binary: false, mime: 'text/html' };
  const snapshot = {
    opened: { worktreeId: 'tree', file },
    htmlPreview: { load: '', document: '/api/workspace/html-preview/grant/document.html' },
    workspace: { worktrees: [{ id: 'tree' }] },
    fileEdits: {},
    editing: {},
    fileInfo: {
      scope: JSON.stringify(['tree', file.path]),
      info: {
        local: true,
        canOpen: true,
        canOpenWith: true,
        canReveal: true,
        desktopPlatform: 'win32',
        defaultApplication: 'Chrome',
        noDefaultApplication: false,
        path: 'G:\\design\\My File%20.html',
      },
    },
  };
  const model = new Function('projectData', 'S', 'api', scripts + '\nreturn workbenchModels();')(() => snapshot, root, {
    file: (path: string) => path,
  });
  const expected = snapshot.htmlPreview.document;
  expect(model.filePage).toMatchObject({
    documentFrame: expected,
    htmlPreview: true,
    mode: 'render',
    copyPath: snapshot.fileInfo.info.path,
    actions: {
      canOpen: true,
      openAction: 'open',
      openLabel: { t: 'workbench.file.openLocalWithName', args: ['Chrome'] },
      revealLabel: { t: 'workbench.file.revealWindows' },
    },
  });
  root.ws.fileMode = 'src';
  snapshot.fileInfo.info.noDefaultApplication = true;
  expect(model.filePage).toMatchObject({
    documentFrame: null,
    htmlPreview: false,
    mode: 'src',
    actions: { canOpen: true, openAction: 'open-with', noDefaultApplication: true },
  });
  expect(model.filePage.body).toBe('<h1>Document</h1>');
  file.path = 'pdf notes.pdf';
  file.binary = true;
  file.mime = 'application/pdf';
  snapshot.fileInfo.scope = JSON.stringify(['tree', file.path]);
  expect(model.filePage).toMatchObject({
    documentFrame: '/workspace-document?worktreeId=tree&path=pdf+notes.pdf',
    actions: { canOpen: true, openAction: 'open-with' },
  });
});
