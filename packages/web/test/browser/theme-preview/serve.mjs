#!/usr/bin/env node
// Look at a theme with demo data: the real web app and the theme files on disk, behind a fixture API.
// No Redis, no agents, no stored conversations. Edit a theme file or the demo data and reload the page.
//   node test/browser/theme-preview/serve.mjs [--theme graphite] [--web 5192] [--api 3192]
import { spawn } from 'node:child_process';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'tsx';

const web = fileURLToPath(new URL('../../..', import.meta.url));
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const webPort = Number(option('web', 5192));
const apiPort = Number(option('api', 3192));
// The running household keeps 3003 / 3004 / 6399; a preview never binds or proxies to them.
for (const port of [webPort, apiPort]) {
  if (!Number.isInteger(port) || [3003, 3004, 6399, 6398, 6397].includes(port))
    throw new Error(`Refusing port ${port}`);
}

const { assetMimes, listPackages, packageDir, readPackage, themeRoots } = await import(
  '../../../../api/src/domains/console-themes/packages.ts'
);
const roots = themeRoots(path.join(tmpdir(), 'clowder-theme-preview'), path.join(web, 'public/pdl/themes'));
let themes = { active: `pkg:${option('theme', 'graphite')}`, customs: [] };
// The demo data is read again when one of its files changes, so editing it needs no restart (the made-up household starts over).
const demoFiles = ['./demo-data.mjs', './demo-pages.mjs', './demo-settings.mjs', './demo-workspace.mjs'];
let demo = null;
let demoStamp = 0;
async function demoApi() {
  const stamps = await Promise.all(demoFiles.map((file) => stat(fileURLToPath(new URL(file, import.meta.url)))));
  const stamp = Math.max(...stamps.map((entry) => entry.mtimeMs));
  if (stamp !== demoStamp) {
    const [data, pages, settings, workspace] = await Promise.all(
      demoFiles.map((file) => import(`${file}?at=${stamp}`)),
    );
    demo = data.createDemoApi(
      Date.now(),
      pages.createDemoPages,
      settings.createDemoSettings,
      workspace.createDemoWorkspace,
    );
    demoStamp = stamp;
  }
  return demo;
}
const unknown = new Set();
const log = path.join(tmpdir(), `clowder-theme-preview-${apiPort}.log`);
const note = (line) => appendFile(log, `${line}\n`).catch(() => {});

async function answer(req, res) {
  const url = new URL(req.url, `http://localhost:${apiPort}`);
  const origin = req.headers.origin;
  const cors = origin
    ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'origin' }
    : {};
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...cors,
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
    });
    return res.end();
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { ...cors, 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };
  try {
    if (url.pathname === '/api/config/console-themes') {
      if (req.method === 'POST') themes = JSON.parse(raw).themes;
      return send(200, JSON.stringify({ themes }));
    }
    if (url.pathname === '/api/console-themes/packages')
      return send(200, JSON.stringify({ packages: await listPackages(roots) }));
    const pack = url.pathname.match(/^\/api\/console-themes\/packages\/([^/]+)(?:\/assets\/([^/]+))?$/);
    if (pack?.[2]) {
      const file = decodeURIComponent(pack[2]);
      const bytes = await readFile(path.join(await packageDir(roots, pack[1]), 'assets', file));
      return send(200, bytes, assetMimes[path.extname(file)]);
    }
    if (pack) return send(200, JSON.stringify(await readPackage(roots, pack[1])));
    const request = {
      method: () => req.method,
      headers: () => req.headers,
      postData: () => raw,
      postDataJSON: () => (raw ? JSON.parse(raw) : null),
      url: () => url.href,
    };
    const result = (await demoApi()).respond(request, url);
    if (result) return send(result.status ?? 200, result.body ?? '', result.contentType ?? 'application/json');
    const key = `${req.method} ${url.pathname}`;
    if (!unknown.has(key)) {
      unknown.add(key);
      note(`404 ${key}${url.search}`);
    }
    return send(404, '{}');
  } catch (error) {
    note(`500 ${req.method} ${url.pathname}${url.search} ${error?.message ?? error}`);
    return send(500, JSON.stringify({ error: String(error?.message ?? error) }));
  }
}
for (const host of ['127.0.0.1', '::1']) createServer(answer).listen(apiPort, host);

const next = spawn(
  process.execPath,
  ['scripts/sync-vendor-assets.mjs', '--watch', '--', 'next', 'dev', '-H', 'localhost', '-p', String(webPort)],
  {
    cwd: web,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${path.join(web, 'node_modules/.bin')}${path.delimiter}${process.env.PATH}`,
      NODE_ENV: 'development',
      NEXT_TELEMETRY_DISABLED: '1',
      API_SERVER_PORT: String(apiPort),
      FRONTEND_PORT: String(webPort),
      NEXT_PUBLIC_API_URL: `http://localhost:${apiPort}`,
    },
  },
);
const stop = () => next.kill('SIGTERM');
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
next.on('exit', (code) => process.exit(code ?? 0));
console.log(`theme preview  web http://localhost:${webPort}  demo api :${apiPort}  unknown requests → ${log}`);
