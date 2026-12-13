import {readdirSync,readFileSync,writeFileSync,appendFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const locks=['env.ps1','scripts/start.ps1','scripts/prepare-clients.mjs','scripts/admin.mjs','scripts/build.mjs','package-lock.json'];
const manifest='reports/host-freeze-manifest.json';

export function fingerprint(dir){
  const files={};
  const paths=readdirSync(dir,{recursive:true,withFileTypes:true}).flatMap(d=>{
    if(d.isDirectory())return [];
    assert.ok(d.isFile(),'Unexpected link or non-file: '+d.name);
    return [join(d.parentPath,d.name).slice(dir.length+1).replaceAll('\\','/')];
  }).sort();
  for(const path of paths)files[path]=sha(readFileSync(join(dir,path)));
  for(const required of ['node.exe','native.json','package.json','src/contract.d.ts','src/host/index.mjs','src/kernel/index.mjs',
    'src/plugins/index.mjs','src/plugins/bridge.mjs','src/plugins/mcp.mjs','src/web/index.html','src/web/panel.js','src/web/app.js','src/web/style.css']){
    assert.ok(files[required],'Missing '+required);
  }
  const launch=Object.fromEntries(locks.map(file=>[file,sha(readFileSync(file))]));
  const source=resolve('src');
  const sourcePaths=readdirSync(source,{recursive:true,withFileTypes:true}).filter(d=>d.isFile())
    .map(d=>'src/'+join(d.parentPath,d.name).slice(source.length+1).replaceAll('\\','/')).sort();
  assert.deepEqual(paths.filter(p=>p.startsWith('src/')),sourcePaths);
  for(const path of sourcePaths){
    const normalized = file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
    assert.equal(sha(normalized(path)),sha(normalized(join(dir,path))),'Source differs: '+path);
  }
  return {files,launch,sha256:sha(JSON.stringify({files,launch}))};
}

export function check(dist,step){
  const expected=JSON.parse(readFileSync(manifest));
  const actual=fingerprint(resolve(dist));
  const changed=Object.keys({...expected.files,...actual.files}).filter(path=>expected.files[path]!==actual.files[path]);
  const modified=locks.filter(path=>expected.launch[path]!==actual.launch[path]);
  const row={step,at:new Date().toISOString(),files:Object.keys(actual.files).length,sha256:actual.sha256,changed,modified};
  const evidence=process.env.SPIKE_EVIDENCE??'reports/evidence/frozen';
  mkdirSync(evidence,{recursive:true});
  appendFileSync(join(evidence,'host-checks.jsonl'),JSON.stringify(row)+'\n');
  console.log(row);
  assert.equal(actual.sha256,expected.sha256,'Frozen Host changed');
  assert.deepEqual(actual.files,expected.files);
  assert.deepEqual(actual.launch,expected.launch);
  return row;
}

if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const [action='check',dist='dist',step='manual']=process.argv.slice(2);
  if(action==='freeze'){
    const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();
    const record={commit,createdAt:new Date().toISOString(),dist,...fingerprint(resolve(dist))};
    mkdirSync('reports',{recursive:true});
    writeFileSync(manifest,JSON.stringify(record,null,2)+'\n',{flag:'wx'});
  }else assert.equal(action,'check');
  check(dist,step);
}
