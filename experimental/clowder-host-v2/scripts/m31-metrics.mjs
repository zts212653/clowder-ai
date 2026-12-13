import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync,mkdirSync,readdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'acorn';

import { inventory as pdlInventory } from './m31-assets.mjs';
const pre=process.env.SPIKE_COMPARE_REF;
if(pre)assert.match(pre,/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/);
const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{encoding:'utf8',windowsHide:true,maxBuffer:24<<20});
const manifest=pdlInventory();
mkdirSync('reports/m31',{recursive:true});
const isReuse=p=>p.startsWith('src/web/pdl/');
const group=file=>file.startsWith('test/')?'tests':isReuse(file)?'reused':
  file==='src/kernel/projections.mjs'||file.startsWith('src/web/')?'bindings':'backend';
const lines=value=>value?value.replace(/\r?\n$/,'').split(/\r?\n/):[];
const roots=['src','test'];
const files=roots.flatMap(dir=>readdirSync(dir,{recursive:true,withFileTypes:true}).filter(d=>d.isFile())
  .map(d=>join(d.parentPath,d.name).replaceAll('\\','/'))).sort();
const details=[],sources=new Map(),idTests=[];
const delta=pre?git('diff','--relative','--numstat',pre,'--','src','test').trim().split('\n'):[];
const changes=new Map(delta.filter(Boolean).map(row=>{const [added,deleted,path]=row.split('\t');return [path,{added:+added,deleted:+deleted}]}));
const stats=Object.fromEntries(['backend','bindings','reused','tests'].map(k=>[k,{files:0,physical:0,nonblank:0,base:0,added:0,deleted:0,net:0}]));
for(const file of files) {
  let count,nonblank,base=null,added=null,deleted=null;
  const category=group(file);
  if(category==='reused') {
    const entry=manifest.files.find(x=>file===manifest.out+'/'+x.path);
    assert.ok(entry,'Unpinned PDL: '+file);
    count=entry.lines;
    nonblank=count?lines(readFileSync(file,'utf8')).filter(l=>l.trim()).length:0;
  } else {
    assert.match(file,/\.(?:js|mjs|ts|html|css)$/);
    const text=readFileSync(file,'utf8');
    count=lines(text).length;
    nonblank=lines(text).filter(l=>l.trim()).length;
    if (pre) {
      ({added,deleted}=changes.get(file) ?? {added:0,deleted:0});
      base=count-added+deleted;
    }
    if(category!=='tests') sources.set(file,text);
  }
  details.push({file,category,physical:count,nonblank,base,added,deleted});
  const t=stats[category];
  t.files++;t.physical+=count;t.nonblank+=nonblank;t.base+=base;t.added+=added;t.deleted+=deleted;t.net+=added-deleted;
}
assert.equal(stats.reused.physical,59627);
assert.equal(stats.reused.files,manifest.files.length);
if(!pre) for (const stat of Object.values(stats)) Object.assign(stat,{base:null,added:null,deleted:null,net:null});
const total=stats.backend.physical+stats.bindings.physical;
const sum=fn=>details.filter(x=>fn(x.file)).reduce((s,x)=>s+x.physical,0);
const kernel=sum(p=>p.startsWith('src/kernel/'));
const runtime=sum(p=>p.startsWith('src/plugins/'));
const adapterWide=sum(p=>/^src\/(plugins\/|host\/|client\/|port\.mjs|contract\.d\.ts|web\/(frame-channel|panel)\.js)/.test(p));
for(const [path,text] of sources) {
  if(!path.match(/\.m?js$/))continue;
  function scan(n) {
    if(n===null||typeof n!=='object')return;
    const value=text.slice(n.start,n.end);
    if(n.type==='Literal'&&typeof n.value==='string'&&/official\.|paas[-_.]|agent-(codex|kimi|dsh)|^feedback$/i.test(n.value))
      idTests.push({path,offset:n.start});
    if(['BinaryExpression','SwitchCase','SwitchStatement'].includes(n.type)&&
      /\bpluginId\b/.test(value)&&/['"\x60]/.test(value)) idTests.push({path,offset:n.start});
    Object.values(n).forEach(e=>Array.isArray(e)?e.forEach(scan):scan(e));
  }
  scan(parse(text,{ecmaVersion:'latest',sourceType:'module'}));
}

// Read reference blobs into memory only. Keep hashes/locations of candidate matches,
// never export the old API. Ignore short braces and generic import declarations.
function features(src) {
  const rows=lines(src).map((s,i)=>[s.trim().replace(/\s+/g,''),i+1])
    .filter(([s])=>s.length>=10&&!/^(?:\/\/|\/\*|\*|import\b|import\{)/.test(s));
  const out=[];
  for(let i=0;i<rows.length;i++){
    const [s,line]=rows[i];
    if(s.length>=70)out.push([s,line,line,'long']);
    if(i+4<rows.length)out.push([rows.slice(i,i+5).map(r=>r[0]).join('\n'),line,rows[i+4][1],'block']);
  }
  return out;
}
const index=new Map();
for(const [path,text] of sources)for(const [key,first,last,kind] of features(text)){
  if(!index.has(key))index.set(key,[]);
  index.get(key).push({path,first,last,kind});
}
const old=process.env.SPIKE_REFERENCE_REPO;
const compare=old?(process.env.SPIKE_REFERENCE_REFS || manifest.source).split(','):[];
const blobs=new Map();
for(const commit of compare) {
  assert.match(commit,/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/);
  const inventory=git('-C',old,'ls-tree','-r','-z',commit,'--','packages/api/').split('\0').filter(Boolean);
  for (const row of inventory) {
    const [meta,path]=row.split('\t');
    if(!/\.(?:[mc]?[jt]sx?|sql|css|html)$/.test(path))continue;
    if(/\/(?:node_modules|vendor|dist|test|__tests__|fixtures|coverage|generated)\//.test(path))continue;
    const hash=meta.split(' ')[2];
    blobs.set(hash,path);
  }
}
const hashes=[...blobs.keys()];
const candidates=[];
let oldLines=0;
for(let i=0;i<hashes.length;i+=250){
  const batch=hashes.slice(i,i+250);
  const raw=execFileSync('git',['--no-optional-locks','-C',old,'cat-file','--batch'],
    {input:batch.join('\n')+'\n',maxBuffer:128<<20,windowsHide:true});
  let cursor=0;
  for(const hash of batch) {
    const end=raw.indexOf(10,cursor);
    const [key,type,length]=raw.toString('ascii',cursor,end).split(' ');
    assert.equal(key,hash);assert.equal(type,'blob');
    cursor=end+1;
    const src=raw.toString('utf8',cursor,cursor+Number(length));
    cursor+=Number(length)+1;
    oldLines+=lines(src).length;
    for(const [feature,line] of features(src)) {
      for(const target of index.get(feature)??[])candidates.push({source:blobs.get(hash),line,...target});
    }
  }
}
const report={pre,stats,kernel,runtime,adapterWide,application:total,idTests,
  scan:{performed:compare.length>0,compare,reference:'packages/api',uniqueBlobs:blobs.size,physical:oldLines,algorithm:'Whitespace-normalized runs of five substantive lines or a single line >=70 characters, plus source review',candidates},details};
writeFileSync('reports/m31/code.json',JSON.stringify(report,null,2)+'\n');
console.log({...report,details:undefined,scan:{...report.scan,candidates:candidates.length}});
assert.ok(stats.backend.physical<=40000&&stats.bindings.physical<=13000);
assert.ok(adapterWide<10_000, 'v2.1.0 plugin host budget');
assert.equal(idTests.length,0);

// Keep first-party source, JSON declarations, binaries and vendored runtime bytes distinct.
if (!existsSync('reports/m31/current.txt')) {
  console.log('No local freeze selected. Distribution inventory omitted.');
  process.exit(0);
}
const seal=readFileSync('reports/m31/current.txt','utf8').trim();
const freeze=JSON.parse(readFileSync('reports/m31/'+seal+'/host-freeze-manifest.json'));
const add=(list,key)=>list.reduce((s,r)=>s+r[key],0);
const aggregate=rows=>({files:rows.length,bytes:add(rows,'bytes'),physical:add(rows,'physical')});
const groups=rows=>Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.scope)).map(([key,rows])=>[key,aggregate(rows)]));
const inventory=Object.keys(freeze.files).map(file=>{
  const data=readFileSync(join(freeze.dist,file));
  const asset=manifest.files.find(f=>manifest.out+'/'+f.path===file);
  const scope=asset?asset.lines?'pdlCode':file.endsWith('.json')?'pdlJson':'pdlOther':
    file.startsWith('src/')?group(file):file==='node.exe'?'node':
    file.startsWith('node_modules/')?file.match(/\.m?js$|\.cjs$/)?'dependenciesJs':'dependenciesOther':'packaging';
  const physical=asset?.lines||(['backend','bindings','pdlJson','dependenciesJs','packaging'].includes(scope)?lines(data.toString('utf8')).length:0);
  return {file,scope,bytes:data.length,physical};
});
const shipped=groups(inventory);
assert.equal(shipped.pdlCode.physical,stats.reused.physical);
assert.equal(shipped.backend.physical+shipped.bindings.physical,total);
const sourcesOfStartup=['env.ps1','scripts/m31.ps1','scripts/m31-freeze.mjs'];
const scriptFiles=['env.ps1',...readdirSync('scripts').filter(f=>/\.(ps1|mjs)$/.test(f)).map(f=>'scripts/'+f)];
const originalScripts=new Set(pre?git('ls-tree','-r','--name-only',pre,'--','env.ps1','scripts').trim().split('\n'):[]);
const scripts=scriptFiles.map(file=>{
  const data=readFileSync(file);
  const scope=sourcesOfStartup.includes(file)?'entry':file.startsWith('scripts/m31-')?'m31Tools':'otherTools';
  return {file,scope,bytes:data.length,physical:lines(data.toString('utf8')).length,
    before:pre?(originalScripts.has(file)?lines(git('show',pre+':./'+file)).length:0):null};
});
const scriptGroups=groups(scripts);
const packages=existsSync('reports/m31/plugins.json')?JSON.parse(readFileSync('reports/m31/plugins.json')):null;
const cost={
  seal,sha256:freeze.sha256,shipped,scriptGroups,
  identity:'physical lines including blanks and comments, exclusive file groups. Dependencies and default providers shown separately.',
  hostBytes:add(inventory,'bytes'),
  launchSource:scriptGroups.entry.physical,
  sourceAndDeclarations:total+shipped.pdlCode.physical+shipped.pdlJson.physical,
  includingStartup:total+shipped.pdlCode.physical+shipped.pdlJson.physical+scriptGroups.entry.physical,
  maxBackendWithStartup:stats.backend.physical+scriptGroups.entry.physical,
  testAndEngineering:stats.tests.physical+add(scripts,'physical')-scriptGroups.entry.physical,
  repoSourceWithTests:total+shipped.pdlCode.physical+shipped.pdlJson.physical+stats.tests.physical+add(scripts,'physical'),
  sampleTgz:packages?add(packages,'bytes'):null,fullDefaultDelivery:null,
  comparison:'No full V2 default distribution at this gate. node:sqlite ships in the bundled Node binary.',
};
writeFileSync('reports/m31/footprint.json',JSON.stringify({...cost,scripts,inventory},null,2)+'\n');
console.log(cost);
