import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import Fastify from 'fastify';
import { MessageSelectionResolver } from '../../../../api/src/domains/cats/services/context/MessageSelectionResolver.js';
import {
  assetMimes,
  listPackages,
  readPackage,
  themeRoots,
} from '../../../../api/src/domains/console-themes/packages.js';
import { registerWorktrees } from '../../../../api/src/domains/workspace/workspace-security.js';
import { workspaceRoutes } from '../../../../api/src/routes/workspace.js';
import { canonicalTestMessageInput } from '../../../../api/test/helpers/message-from-fixtures.js';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export async function startArtifactPreview(port = 0) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'artifact-browser-')));
  const rootsById = { 'thread-fixture': path.join(directory, 'a'), 'other-fixture': path.join(directory, 'b') };
  const priorLinked = process.env.WORKSPACE_LINKED_ROOTS;
  process.env.WORKSPACE_LINKED_ROOTS = 'fixture:' + rootsById['thread-fixture'];
  const document = await readFile(path.join(web, '../../docs/SOP.md'), 'utf8');
  for (const [id, root] of Object.entries(rootsById)) {
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/SOP.md'),
      '# ' + (id === 'thread-fixture' ? 'Conversation A' : 'Wrong workbench B') + '\n\n' + document,
    );
    await writeFile(path.join(root, 'docs/Latest.md'), '# Latest file\n');
  }
  registerWorktrees(Object.entries(rootsById).map(([id, root]) => ({ id, root, branch: 'fixture', head: '' })));
  const owner = 'fixture-owner';
  const thread = { id: 'pdl-test', createdBy: owner, projectPath: rootsById['thread-fixture'] };
  const api = Fastify();
  await api.register(workspaceRoutes, {
    auditLog: {} as never,
    threadStore: { get: (id: string) => (id === thread.id ? (thread as never) : null), list: () => [] },
  });
  api.post('/fixture-quote', async (request) => {
    const { content, quote } = request.body as { content: string; quote: never };
    const message = canonicalTestMessageInput({
      id: 'reply-1',
      threadId: thread.id,
      userId: owner,
      catId: 'codex',
      content,
      mentions: [],
      timestamp: 1,
    });
    const resolver = new MessageSelectionResolver({
      threadStore: { get: async () => thread as never },
      messageStore: { getById: async () => message, getByThreadAfter: async () => [message] },
    });
    return resolver.resolveForAdmission({ sourceThreadId: thread.id, items: [quote] }, { userId: owner });
  });
  await api.ready();
  const bundle = await build({
    entryPoints: [path.join(web, 'test/browser/fixtures/message-artifacts-client.ts')],
    tsconfig: path.join(web, 'tsconfig.json'),
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    define: { 'process.env': '{}', 'process.env.NEXT_PUBLIC_API_URL': '""', 'process.env.NODE_ENV': '"test"' },
  });
  const roots = themeRoots(path.join(web, '.no-fixture-packages'), path.join(web, 'public/pdl/themes'));
  const overlay = { id: 'test-overlay', name: 'Test overlay', version: '1', contractVersion: '0.4.0', builtin: false };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://fixture');
      if (url.pathname === '/') {
        res.setHeader('content-type', 'text/html');
        res.end(
          '<!doctype html><html data-cat-cafe-api-origin="http://' +
            req.headers.host +
            '"><head><meta charset="utf-8"><title>Host pending decisions fixture</title></head><body><div id="app"></div><script type="module" src="/fixture.js"></script></body></html>',
        );
      } else if (url.pathname === '/api/session') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ userId: owner }));
      } else if (url.pathname === '/fixture-paths') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ absolute: path.join(rootsById['thread-fixture'], 'docs/SOP.md') }));
      } else if (url.pathname === '/fixture.js') {
        res.setHeader('content-type', 'text/javascript');
        res.end(bundle.outputFiles[0].contents);
      } else if (url.pathname.startsWith('/api/workspace/') || url.pathname === '/fixture-quote') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const response = await api.inject({
          method: req.method as 'GET' | 'POST',
          url: url.pathname + url.search,
          headers: { 'x-cat-cafe-user': owner, ...(chunks.length ? { 'content-type': 'application/json' } : {}) },
          ...(chunks.length ? { payload: Buffer.concat(chunks).toString() } : {}),
        });
        res.writeHead(response.statusCode, { 'content-type': 'application/json' });
        res.end(response.body);
      } else if (url.pathname === '/api/console-themes/packages') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ packages: [...(await listPackages(roots)), overlay] }));
      } else if (/^\/api\/console-themes\/packages\/default\/assets\/[^/]+$/.test(url.pathname)) {
        const parts = url.pathname.split('/');
        const filename = decodeURIComponent(parts[6]);
        if (filename.includes('/') || filename.includes('..')) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.setHeader('content-type', assetMimes[path.extname(filename)] || 'application/octet-stream');
        res.end(await readFile(path.join(web, 'public/pdl/themes', parts[4], 'assets', filename)));
      } else if (url.pathname === '/api/console-themes/packages/test-overlay') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ...overlay, pdl: {}, components: {}, i18n: {}, assets: {} }));
      } else if (url.pathname === '/api/console-themes/packages/default') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(await readPackage(roots, url.pathname.split('/').pop()!)));
      } else {
        const file = path.resolve(web, 'public', '.' + decodeURIComponent(url.pathname));
        if (!file.startsWith(path.join(web, 'public') + path.sep)) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.setHeader(
          'content-type',
          assetMimes[path.extname(file)] ||
            ({ '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' } as Record<string, string>)[
              path.extname(file)
            ] ||
            'application/octet-stream',
        );
        res.end(await readFile(file));
      }
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      await api.close();
      if (priorLinked === undefined) delete process.env.WORKSPACE_LINKED_ROOTS;
      else process.env.WORKSPACE_LINKED_ROOTS = priorLinked;
      await rm(directory, { recursive: true, force: true });
    },
  };
}
if (process.argv.includes('--serve')) {
  void startArtifactPreview(Number(process.env.ARTIFACT_PREVIEW_PORT || 3289)).then((app) => console.log(app.url));
}
