import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { parse } from 'acorn';
const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{encoding:'utf8',windowsHide:true,maxBuffer:45<<20});
const sha=v=>createHash('sha256').update(v).digest('hex');
const manifest=JSON.parse(readFileSync('reports/m31/pdl-assets.json'));
const phase=process.argv[2];
assert.ok(['m32','m33'].includes(phase));
const out='reports/'+phase+'/';
const reference=process.env.V2_ARCHIVE_GIT;
assert.ok(reference,'Set V2_ARCHIVE_GIT to a read-only offline Git checkout of the incubation archive');
process.env.GIT_NO_LAZY_FETCH='1';
const ref=process.env.V2_ARCHIVE_REV || '8898579cf08f0a0266c4215176063ecf2cc7f554';
assert.match(ref,/^[a-f0-9]{40}$/);
const pre=ref;
const lines=value=>value?value.replace(/\r?\n$/,'').split(/\r?\n/):[];
const projected=p=>p==='src/kernel/projections.mjs' || p==='src/kernel/progress-projections.mjs';
const group=p=>p.startsWith('src/web/pdl/')?'reused':p.startsWith('src/web/')||projected(p)?'bindings':p.startsWith('src/')?'backend':p.startsWith('test/')?'tests':p==='scripts/m32-launch.mjs'?'launcher':p.startsWith('scripts/m32-mcp/')?'externalMcp':p.startsWith('scripts/')?'scripts':'config';
const files=['src','test','scripts'].flatMap(dir=>readdirSync(dir,{recursive:true,withFileTypes:true}).filter(d=>d.isFile()).map(d=>join(d.parentPath,d.name).replaceAll('\\','/'))).concat('package.json','package-lock.json','env.ps1').sort();
const details=[],sources=new Map(),idTests=[],dbOpen=[],network=[],dependencies=[];
const stats={};
function inventory(file) {
 const b=readFileSync(file),hash=sha(b),category=group(file),isText=/\.(?:m?js|[cj]sx?|ts|html|css|ps1|md|json|ya?ml)$/.test(file);
 let text=isText?b.toString('utf8'):'',physical=lines(text).length;
 if(category==='reused'){
   const entry=manifest.files.find(e=>file===manifest.out+'/'+e.path);
   assert.equal(hash,entry?.sha256,file);physical=entry.lines;
 }
 const nonblank=physical?lines(text).filter(l=>l.trim()).length:0;
 const counted=['backend','bindings','launcher'].includes(category);
 const row={file,category,physical,nonblank,bytes:b.length,sha256:hash};
 details.push(row);const s=stats[category]??={files:0,physical:0,nonblank:0,bytes:0};
 s.files++;s.physical+=physical;s.nonblank+=nonblank;s.bytes+=b.length;
 if(!counted)return;
 sources.set(file,text);
 if(!/\.m?js$/.test(file))return;
 const tree=parse(text,{ecmaVersion:'latest',sourceType:'module',locations:true});
 function walk(n){
   if(!n||typeof n!=='object')return;
   const row={path:file,line:n.loc?.start.line};
   if(n.type==='Literal'&&typeof n.value==='string'&&/official\.[a-z0-9-]+/i.test(n.value)) idTests.push({...row,kind:'plugin-literal'});
   if(['BinaryExpression','SwitchCase','SwitchStatement'].includes(n.type)){
     const test=text.slice(n.start,n.end);
     if(/\bpluginId\b/.test(test)&&/['"\x60]/.test(test)) idTests.push({...row,kind:'review-branch',fragment:test.slice(0,100)});
   }
   if(n.type==='ImportDeclaration'||n.type==='ImportExpression'||n.type==='ExportNamedDeclaration'&&n.source)dependencies.push({...row,specifier:n.source.value});
   if(n.type==='NewExpression'&&n.callee?.name==='DatabaseSync')dbOpen.push(row);
   if(n.type==='CallExpression'&&n.callee?.property?.name==='listen')network.push({...row,kind:'listen'});
   for(const [k,val] of Object.entries(n))if(k!=='loc')Array.isArray(val)?val.forEach(walk):walk(val);
 }
 walk(tree);
}
files.forEach(inventory);
assert.equal(stats.reused.physical,59627);assert.equal(stats.reused.files,manifest.files.length);
const sum=fn=>details.filter(x=>fn(x.file)).reduce((s,x)=>s+x.physical,0);
const production=details.filter(x=>['backend','bindings','reused','launcher','config'].includes(x.category));

const manifestOut={kind:'source-inventory',phase,at:new Date().toISOString(),baseCommit:pre,
  sourceSHA256:sha(JSON.stringify(production)),files:production,
  pluginInventorySHA256:sha(readFileSync('reports/m32/packages.json')),testFilesSHA256:sha(JSON.stringify(details.filter(x=>x.category==='tests')))};
writeFileSync(out+'source-manifest.json',JSON.stringify(manifestOut,null,2)+'\n');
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
const old=reference;
const compare=[ref];
const tree=git('-C',old,'rev-parse',ref+':packages/api').trim();
assert.match(tree,/^[a-f0-9]{40}$/);
const blobs=new Map();
for(const commit of compare) {
  const inventory=git('-C',old,'ls-tree','-r','-z',commit,'--','packages/api/').split('\0').filter(Boolean);
  for (const row of inventory) {
    const [meta,path]=row.split('\t');
    if(path.includes('.acceptance/')||!/\.(?:[mc]?[jt]sx?|sql|css|html)$/.test(path))continue;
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

const report={at:new Date().toISOString(),sourceSHA256:manifestOut.sourceSHA256,pre,stats,
  kernel:sum(p=>p.startsWith('src/kernel/')),
  runtime:sum(p=>p.startsWith('src/plugins/')),
  projection:sum(projected),backendWithLauncher:stats.backend.physical+stats.launcher.physical,
  adapterWide:sum(p=>/^src\/(plugins\/|host\/|client\/|contract\.d\.ts|web\/(frame-channel|panel)\.js)/.test(p)),
  pluginHostUpper:sum(p=>/^src\/(plugins\/|host\/|client\/|contract\.d\.ts|web\/(frame-channel|panel|popover-panel)\.js)/.test(p))+stats.launcher.physical,
  billing:{sameAsM31:'src/ except src/web/ and direct projection modules counted under backend. Bindings include non-PDL Web and projections.mjs plus progress-projections.mjs. Mixed duty archive and council modules conservatively stay under backend.',upper:'also count the full local workstation launch script under backend',reused:'M3.1 SHA and code-line definitions, all files checked byte for byte'},
  idTests,dbOpen,network,dependencies,scan:{compare,tree,reference:'packages/api',uniqueBlobs:blobs.size,physical:oldLines,algorithm:'5 consecutive substantive lines, or any single line >=70 characters after whitespace normalization; imports and short punctuation dropped per prior baseline. Further provenance review required.',candidates},details};
writeFileSync(out+'metrics.json',JSON.stringify(report,null,2)+'\n');
console.log({phase,core:stats.backend.physical+stats.bindings.physical,backendUpper:report.backendWithLauncher,
  projection:stats.bindings.physical,pluginHostUpper:report.pluginHostUpper,idChecks:idTests.length,legacyCandidates:candidates.length,blobs:blobs.size});
assert.ok(blobs.size>1000 && oldLines>100000,'Incomplete reference');
assert.equal(dbOpen.length,1);
assert.equal(idTests.length,0);
assert.equal(dependencies.filter(row=>/redis|packages[/]api/i.test(row.specifier)).length,0);
assert.ok(report.pluginHostUpper<10000);
assert.ok(report.backendWithLauncher<=40000 && stats.bindings.physical<=13000);
