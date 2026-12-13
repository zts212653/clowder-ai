import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const root='.vendor-plugins-src/m32/packages';
function replace(name,from,to) {
  const path=join(root,'quick-phrases',name);
  const text=readFileSync(path,'utf8');
  const updated=text.replace(from,to);
  assert.notEqual(updated,text,'Upstream source changed: '+name);
  writeFileSync(path,updated);
}
replace('src/phrases.ts',/    if \(method === 'POST' && 'id' in body && 'text' in body\)[\s\S]*?    if \(method === 'POST' && 'id' in body\) \{/,
  "    if (method === 'POST' && 'id' in body && !('text' in body)) {");
replace('src/phrases.ts',/      if \(phrases.some\(\(phrase\) => phrase.text === text\)\) (.*)\n      next = \[\{ id: randomUUID\(\), text, useCount: 0 \}, \.\.\.phrases\];/,
  `      const { id } = body;
      if ('id' in body) {
        if (typeof id !== 'string' || id.length !== 36) return json(400, { error: 'Invalid phrase id' });
        if (!phrases.some((p) => p.id === id)) return json(404, { error: 'Phrase not found' });
        if (phrases.some((p) => p.id !== id && p.text === text)) return json(409, { error: 'Duplicate phrase' });
        next = phrases.map((p) => p.id === id ? { ...p, text } : p);
      } else {
        if (phrases.some((phrase) => phrase.text === text)) $1
        next = [{ id: randomUUID(), text, useCount: 0 }, ...phrases];
      }`);
replace('console/pdl.yaml','  remove:\n    path: phrases',
  '  edit:\n    path: phrases\n    method: POST\n    body:\n      id: "@id"\n      text: "@text"\n  remove:\n    path: phrases');
await import('./m32-frames.mjs');
// Every change to the export recipe produces a distinct local prerelease. Never replace a published digest.
const stamp=createHash('sha256').update(readFileSync(new URL('./m32-frames.mjs',import.meta.url)))
  .update(readFileSync(import.meta.filename)).digest('hex').slice(0,10);
for(const name of ['feedback','quick-phrases','paas-easter-egg']){
  const path=join(root,name);
  const {version}=JSON.parse(readFileSync(join(path,'package.json'),'utf8'));
  const local=version+'.m32.78ebb41b.r'+stamp;
  for(const file of ['plugin.yaml','package.json','npm-shrinkwrap.json']){
    const p=join(path,file);
    writeFileSync(p,readFileSync(p,'utf8').replaceAll(version,local));
  }
}
