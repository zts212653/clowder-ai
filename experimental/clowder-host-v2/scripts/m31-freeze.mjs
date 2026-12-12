import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync,mkdirSync,readdirSync,readFileSync,writeFileSync } from 'node:fs';
import { resolve,join,relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
const locks=['package-lock.json','package.json','env.ps1','scripts/m31.ps1','scripts/m31-freeze.mjs',
  'scripts/m31-assets.mjs','scripts/guard.mjs','scripts/build.mjs','scripts/admin.mjs'];
export function fingerprints(root) {
  const files={};
  for (const f of readdirSync(root,{recursive:true,withFileTypes:true})) {
    if (f.isDirectory()) continue;
    assert.ok(f.isFile(),'Untracked link: '+f.name);
    const source=join(f.parentPath,f.name);
    const key=relative(root,source).replaceAll('\\','/');
    files[key]=sha(readFileSync(source));
  }
  return Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0));
}
export function checkHost(dist,label,action='check',step='before') {
  assert.match(label,/^[a-z0-9-]+$/);
  const dir=resolve('reports/m31',label);
  const manifest=join(dir,'host-freeze-manifest.json');
  const files=fingerprints(resolve(dist));
  assert.deepEqual(Object.fromEntries(Object.entries(files).filter(([p])=>p.startsWith('src/')).map(([p,h])=>[p.slice(4),h])),
    fingerprints(resolve('src')),'Distribution differs from checked sources');
  for (const path of ['node.exe','native.json','package.json','src/kernel/schema.mjs','src/host/index.mjs',
    'src/client/operator.mjs','src/web/pdl/themes/default/theme.yaml','src/web/bindings.js','src/web/panel.js',
    'src/plugins/panels.mjs','src/web/frame-channel.js','src/contract.d.ts']) assert.ok(files[path],path);
  const locksByPath=Object.fromEntries(locks.map(name=>[name,sha(readFileSync(name))]));
  const sha256=sha(JSON.stringify({files,locksByPath}));
  if (action==='freeze') {
    mkdirSync(dir,{recursive:true});
    const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{windowsHide:true,encoding:'utf8'}).trim();
    assert.equal(git('status','--porcelain','--','src',...locks),'','Commit product files before freezing');
    const commit=git('rev-parse','HEAD');
    const data={baseline:'v2.1.0',stage:'M3.1b',createdAt:new Date().toISOString(),commit,dist,sha256,locksByPath,files};
    writeFileSync(manifest,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  } else assert.equal(action,'check');
  const pinned=JSON.parse(readFileSync(manifest));
  const delta=(a,b)=>Object.keys({...a,...b}).filter(name=>a[name]!==b[name]);
  const changed=[...delta(pinned.files,files),...delta(pinned.locksByPath,locksByPath)];
  const row={at:new Date().toISOString(),step,sha256,fileCount:Object.keys(files).length,
    entryCount:locks.length,changed,match:sha256===pinned.sha256&&!changed.length};
  if (step!=='read-only') appendFileSync(join(dir,'host-checks.jsonl'),JSON.stringify(row)+'\n');
  assert.ok(row.match,JSON.stringify(row));
  return row;
}
if (import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [action,label,dist,step]=process.argv.slice(2);
  console.log(JSON.stringify(checkHost(dist,label,action,step)));
}
