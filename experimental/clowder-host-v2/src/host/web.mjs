import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Build the public namespace from regular files in the frozen shell, never from the URL.
const root = fileURLToPath(new URL('../web/', import.meta.url));
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.json': 'application/json', '.yaml': 'application/yaml',
  '.png': 'image/png', '.webp': 'image/webp',
};
const web = new Map();
for (const file of readdirSync(root, { recursive:true, withFileTypes:true })) {
  const mime = types[extname(file.name)];
  if (!file.isFile() || !mime) continue;
  const source = join(file.parentPath,file.name);
  const url = '/' + relative(root,source).split(sep).join('/');
  web.set(url,{ source, mime });
}
web.set('/',web.get('/index.html'));
// Only this stateless text module is shared with the browser.
web.set('/kernel/assistant-prose.js', {
  source: fileURLToPath(new URL('../kernel/assistant-prose.js', import.meta.url)), mime: types['.js'],
});

let theme;
export function serveWeb(path, res) {
  if (path === '/api/theme/default') {
    theme ??= JSON.stringify(parse(readFileSync(web.get('/pdl/themes/default/theme.yaml').source, 'utf8')));
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
    res.end(theme);
    return true;
  }
  const asset = web.get(path);
  if (!asset) return false;
  res.writeHead(200,{'Content-Type':asset.mime + (asset.mime.startsWith('text/') ? '; charset=utf-8' : '')});
  res.end(readFileSync(asset.source));
  return true;
}
