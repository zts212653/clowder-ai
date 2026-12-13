import { existsSync,readFileSync,readdirSync,copyFileSync,mkdirSync,writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const source=resolve('packages-local','m32');
const items=readdirSync(source).filter(name=>name.endsWith('.json')).map(name=>{
  const metadata=JSON.parse(readFileSync(join(source,name)));
  const from=join(source,metadata.file);
  assert.equal(createHash('sha256').update(readFileSync(from)).digest('hex'),metadata.sha256);
  return {name,metadata,from};
});
assert.equal(items.filter(({metadata:m})=>m.kind==='client').length,6);
assert.equal(items.filter(({metadata:m})=>m.declaration && !m.uploadOnly).length,4);
for (const flavor of ['panels','setup','slow','timeout','empty']) {
  const folder=source+'-'+flavor;
  mkdirSync(folder,{recursive:true});
  for(const {name,metadata,from} of items) {
    if(flavor==='empty' || flavor==='panels' && metadata.kind==='client') continue;
    const file=join(folder,metadata.file);
    if(!existsSync(file)) copyFileSync(from,file);
    const optional=flavor==='setup' && name==='agent-kimi.json';
    writeFileSync(join(folder,name),JSON.stringify({...metadata,optional},null,2)+'\n');
  }
}
