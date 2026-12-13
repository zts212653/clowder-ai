import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { c } from 'tar';
import assert from 'node:assert/strict';

const root = resolve('.');
assert.equal(resolve(process.env.TEMP),join(root,'.tmp'));
const from = join(root,'packages-local/m32');
const out = from+'-workflow';
mkdirSync(out,{recursive:true});
for (const file of readdirSync(from).filter(name=>/\.(json|tgz)$/.test(name))) {
  copyFileSync(join(from,file),join(out,file));
}
const tmp=mkdtempSync(join(root,'.tmp','fault-packages-'));
const dir=join(tmp,'package');
mkdirSync(dir);
const version='1.0.0';
for (const name of ['base','addon']) {
  const id='fixture.m32-'+name;
  const manifest={
    pluginId:id,version,name:'Extension '+name,contractVersion:'0.4.0-candidate.3',
    runtime:{transport:'builtin',entrypoint:'entry.mjs'},
    dependencies:name==='base'?[]:[{pluginId:'fixture.m32-base',version}],
  };
  writeFileSync(join(dir,'plugin.yaml'),JSON.stringify(manifest));
  writeFileSync(join(dir,'package.json'),JSON.stringify({name:'fixture-'+name,version,type:'module'}));
  const fault = name==='addon' ? `
      const marker=join(host.dataPath,'attempt-1');
      if (!existsSync(marker)) {
        writeFileSync(marker,'failed',{flag:'wx'});
        throw Error('受控启动失败，请重试');
      }` : '';
  writeFileSync(join(dir,'entry.mjs'),`import {existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
export default {create(){return {async start(host){${fault}
      return { actions:{} };
}}}};`);
  const file=id+'.tgz';
  c({cwd:tmp,file:join(out,file),sync:true,gzip:true,noMtime:true,portable:true},['package/entry.mjs','package/plugin.yaml','package/package.json']);
  const bytes=readFileSync(join(out,file));
  const row={id,version,file,optional:true,kind:'extension',bytes:bytes.length,
    sha256:createHash('sha256').update(bytes).digest('hex')};
  writeFileSync(join(out,id+'.json'),JSON.stringify(row)+'\n');
  console.log(row.id,row.sha256);
}
