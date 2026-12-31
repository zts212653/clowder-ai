// SPDX-License-Identifier: MIT
// node tour/build.mjs output.html, Node 24. No external modules or network.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const protocol = ['Protocol', 'Fleet', 'Session'].map(name =>
  read('../client/entry/src/main/ets/' + name + '.ets')
    .replace(/^import [^;]+;\s*/gm, '').replace(/^export /gm, '')).join('\n');
const js = ('(() => {\n' + stripTypeScriptTypes(protocol) + '\n' + read('tour.js') + '\n})();')
  .replaceAll('\r\n', '\n');
const hash = createHash('sha256').update(js).digest('base64');
if (/<\/script/i.test(js)) throw Error('unsafe inline script');
const html = read('tour.html').replace('__HASH__', hash).replace('__SCRIPT__', () => js);
writeFileSync(process.argv[2], html);
