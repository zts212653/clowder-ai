import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync,readFileSync,writeFileSync,realpathSync,mkdirSync } from 'node:fs';
import { resolve,join,sep } from 'node:path';

const [action,build,folder,checkLabel] = process.argv.slice(2);
assert.ok(['freeze','verify'].includes(action));
const root=realpathSync('.');
const bundle=realpathSync(build);
assert.ok(bundle.startsWith(join(root,'dist')+sep));
assert.match(folder,/^m3[23](?:\/[a-zA-Z0-9_-]+)*$/);
const out=join(root,'reports',folder);
mkdirSync(out,{recursive:true});
assert.equal(realpathSync(out),out);
const hash=b=>createHash('sha256').update(b).digest('hex');
const item=(path,base=bundle)=>{
  const content=readFileSync(join(base,path));
  return {path,bytes:content.length,sha256:hash(content)};
};
const contents=readdirSync(bundle,{recursive:true,withFileTypes:true}).flatMap(entry=>{
  const path=join(entry.parentPath,entry.name);
  if(entry.isDirectory())return [];
  assert.ok(entry.isFile() && path.startsWith(bundle+sep),'Unsafe artifact');
  return [path.slice(bundle.length+1).replaceAll('\\','/')];
}).sort();
const files=contents.map(p=>item(p));
const wanted=['native.json','node.exe','src/host/index.mjs','src/kernel/index.mjs','src/contract.d.ts','src/web/index.html',
  'src/plugins/native.mjs','src/plugins/index.mjs','scripts/m32-launch.mjs','scripts/m32-mcp/tools.json'];
for(const path of wanted)assert.ok(contents.includes(path),path);
const source=files.filter(e=>e.path.startsWith('src/')||e.path.startsWith('scripts/'));
for(const entry of source)assert.deepEqual(entry,item(entry.path,root),'Source drift: '+entry.path);
const wrapper=item('scripts/v2.ps1',root);
const current={bundle:bundle.slice(root.length+1).replaceAll('\\','/'),sha256:hash(JSON.stringify({files,wrapper})),
  runtime:JSON.parse(readFileSync(join(bundle,'native.json'))),fileCount:files.length,wrapper,files};
const manifest=join(out,'host-freeze-manifest.json');
if(action==='freeze'){
  writeFileSync(manifest,JSON.stringify(current,null,2)+'\n',{flag:'wx'});
} else {
  const sealed=JSON.parse(readFileSync(manifest));
  assert.match(checkLabel,/^[\w-]+$/);
  const before=new Map(sealed.files.map(f=>[f.path,f.sha256]));
  const after=new Map(files.map(f=>[f.path,f.sha256]));
  const changed=[...new Set([...before.keys(),...after.keys()])].filter(p=>before.get(p)!==after.get(p));
  if(sealed.wrapper?.sha256!==wrapper.sha256)changed.push(wrapper.path);
  const result={label:checkLabel,at:new Date().toISOString(),before:sealed.sha256,after:current.sha256,changed,
    status:sealed.sha256===current.sha256&&!changed.length?'PASS':'FAIL'};
  const checks=join(out,'digest');
  mkdirSync(checks,{recursive:true});
  writeFileSync(join(checks,checkLabel+'.json'),JSON.stringify(result,null,2)+'\n');
  assert.equal(result.status,'PASS','Frozen Host changed');
}
console.log(action,current.bundle,current.sha256,current.fileCount);
