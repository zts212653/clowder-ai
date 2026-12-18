import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const tree = path.resolve(web, '../..');
const port = Number(process.env.MCODE_COMPACT_UI_PORT ?? 5418);
const base = `http://127.0.0.1:${port}`;
const evidence = path.join(tree, 'assets/screenshots/mcode-native-compact');
const scenarios = ['observed', 'not_needed', 'failed', 'unsupported', 'unknown', 'usage_unavailable'];

if (process.argv[2] === 'serve') {
  const { build } = await import('../../node_modules/esbuild/lib/main.js').catch(
    () => import('../../../api/node_modules/esbuild/lib/main.js'),
  );
  const directory = await mkdtemp(path.join(tmpdir(), 'mcode-compact-ui-'));
  const bundle = path.join(directory, 'app.js');
  await build({
    absWorkingDir: web,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: bundle,
    tsconfig: path.join(web, 'tsconfig.json'),
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"' },
    stdin: {
      resolveDir: web,
      loader: 'tsx',
      contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { SessionChainPanel } from './src/components/SessionChainPanel';
      import { SessionRowV2 } from './src/components/workspace-status/SessionRowV2';
      import './src/app/theme-tokens.css'; import './src/components/workspace-status/status-v2.css';
      const query=new URLSearchParams(location.search), scenario=query.get('scenario')||'not_needed';
      const classic=query.get('mode')==='classic';
      function Fixture(){return <main><h1>米可原生压缩 · 组件浏览器验收</h1>
        <p>真实 SessionChainPanel / SessionRowV2；API 为隔离受控 fixture。当前：{scenario}</p>
        <nav>${scenarios.map((scenario) => `<a href="?scenario=${scenario}">${scenario}</a>`).join(' · ')}</nav>
        <div className="status-v2"><SessionChainPanel threadId={scenario} catInvocations={{}}
          renderProjection={classic ? undefined : owner=><><div>{owner.actionError}</div>{owner.sessions.map(session=>
            <SessionRowV2 key={session.id} session={session} owner={owner} threadId={scenario} onView={()=>{}} />)}</>} /></div>
      </main>}; createRoot(document.getElementById('root')).render(<Fixture />);
    `,
    },
    plugins: [
      {
        name: 'isolated-context-dependencies',
        setup(builder) {
          builder.onResolve({ filter: /^@\/utils\/api-client$/ }, () => ({ path: 'api', namespace: 'fixture' }));
          builder.onResolve({ filter: /^@\/hooks\/useCatData$/ }, () => ({ path: 'cats', namespace: 'fixture' }));
          builder.onResolve({ filter: /(?:CloudConversationLink|BindNewSessionSection)$/ }, () => ({
            path: 'extra',
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: dependency }) => ({
            contents:
              dependency === 'api'
                ? 'export const apiFetch=(...args)=>fetch(...args);'
                : dependency === 'cats'
                  ? 'const cat={id:"mcode-m3",displayName:"米可 3",color:{primary:"#5b8c5a",secondary:"#d4e6d3"}};export const useCatData=()=>({getCatById:()=>cat,cats:[cat]});export const formatCatName=c=>c.displayName;'
                  : 'export const CloudConversationLink=()=>null;export const BindNewSessionSection=()=>null;',
            loader: 'js',
          }));
        },
      },
    ],
  });
  const { createMcodeCompactionApiFixture } = await import(
    '../../../api/test/helpers/mcode-compaction-api-fixture.mjs'
  );
  const native = await createMcodeCompactionApiFixture();
  const counts = new Map();
  const html =
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>米可原生压缩验收</title><link rel="stylesheet" href="/app.css"><style>body{margin:0;padding:32px;background:#fffbf6;color:#141413;font:14px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}main{max-width:600px;margin:auto}h1{font-size:22px;font-weight:500}nav{margin:20px 0}a{color:inherit}.status-v2{border:1px solid #e5dfd5;border-radius:12px;background:#fcf7f0;--console-font-xs:13px;--console-card-bg:#fffbf6;--console-border-soft:#e5dfd5;--shell-body:#3d3d3a;--console-shell-bg:#fcf7f0;--cafe-text:#141413;--cafe-muted:#5f5d57}button{font:inherit;cursor:pointer}button:disabled{cursor:not-allowed;opacity:.5}</style><div id="root"></div><script type="module" src="/app.js"></script></html>';
  createServer(async (request, response) => {
    const url = new URL(request.url, base);
    const send = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    try {
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        response.writeHead(200, { 'Content-Type': url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' });
        response.end(await readFile(path.join(directory, url.pathname.slice(1))));
        return;
      }
      if (url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(html);
        return;
      }
      const parts = url.pathname.split('/'),
        scenario = parts[3];
      if (!scenarios.includes(scenario)) return send(404, { error: 'Unknown fixture' });
      if (
        scenario === 'usage_unavailable' &&
        (request.method === 'POST' || url.pathname.endsWith('/native-compaction-capabilities'))
      ) {
        let payload = '';
        for await (const chunk of request) payload += chunk;
        const result = await native.app.inject({
          method: request.method,
          url: url.pathname,
          headers: native.headers,
          ...(payload ? { payload: JSON.parse(payload) } : {}),
        });
        return send(result.statusCode, result.json());
      }
      if (url.pathname.endsWith('/native-compaction-capabilities'))
        return send(scenario === 'unknown' ? 503 : 200, { catIds: scenario === 'unsupported' ? [] : ['mcode-m3'] });
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        assert.equal(JSON.parse(body).sessionId, 'native-mcode-fixture');
        if (scenario === 'failed')
          return send(502, { code: 'NATIVE_COMPACTION_FAILED', error: 'Provider compaction failed' });
        if (scenario === 'observed') counts.set(scenario, 1);
        return send(200, { outcome: scenario, cursorState: 'preserved' });
      }
      return send(200, {
        sessions: [
          {
            id: 'same-session',
            cliSessionId: 'native-mcode-fixture',
            catId: 'mcode-m3',
            seq: 0,
            status: 'active',
            createdAt: Date.now() - 60000,
            messageCount: 10,
            compressionCount:
              scenario === 'usage_unavailable'
                ? native.store.get(native.session.id).compressionCount
                : counts.get(scenario) || 0,
          },
        ],
      });
    } catch (error) {
      return send(500, { error: error.message });
    }
  }).listen(port, '127.0.0.1', () => console.log(`mcode UI fixture ready ${base}`));
} else {
  test('native compaction browser interaction with isolated API fixture', { timeout: 45000 }, async () => {
    const { chromium } = await import('../../node_modules/playwright/index.mjs');
    await mkdir(evidence, { recursive: true });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 760 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const results = [];
      for (const scenario of scenarios) {
        await page.goto(`${base}/?scenario=${scenario}`, { waitUntil: 'networkidle' });
        const button = page.getByTestId('compact-native-session-same-session');
        await button.waitFor();
        if (scenario === 'unknown' || scenario === 'unsupported') assert.equal(await button.isDisabled(), true);
        else {
          assert.equal(await button.isEnabled(), true);
          await button.click();
          await page
            .getByText(
              scenario === 'usage_unavailable'
                ? '上下文已压缩，可以继续原会话 · 用量暂未更新'
                : scenario === 'observed'
                  ? '上下文已压缩，可以继续原会话'
                  : scenario === 'not_needed'
                    ? '当前无需压缩，可以继续原会话'
                    : 'Provider compaction failed',
              { exact: true },
            )
            .waitFor();
          assert.equal(await page.locator('[data-session-id="same-session"]').count(), 1);
          if (scenario === 'usage_unavailable') await page.getByText(/已压缩 1 次/).waitFor();
        }
        await page.screenshot({ path: path.join(evidence, `${scenario}.png`), fullPage: true });
        results.push({ scenario, outcome: 'passed' });
      }
      assert.deepEqual(errors, []);
      await writeFile(
        path.join(evidence, 'result.json'),
        JSON.stringify(
          {
            boundary:
              'Production React components; usage_unavailable exercises real Fastify handler, compact controller and in-memory stores with scripted ACP replies; other API responses controlled; no native model invocation',
            base,
            results,
            pageErrors: errors,
          },
          null,
          2,
        ),
      );
      console.log(JSON.stringify({ evidence, results }));
    } finally {
      await browser.close();
    }
  });
}
