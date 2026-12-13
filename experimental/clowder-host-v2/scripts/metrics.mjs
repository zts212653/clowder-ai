import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {parse} from 'acorn';
import assert from 'node:assert/strict';
const files = readdirSync('src',{recursive:true}).map(p=>'src/'+p.replaceAll('\\','/')).filter(p=>!p.startsWith('src/web/pdl/') && /\.(m?js|ts|html|css)$/.test(p));
const lines = Object.fromEntries(files.map(path=>{
  const source=readFileSync(path,'utf8');
  const rows=source.trimEnd().split(/\r?\n/);
  return [path,{physical:rows.length,nonBlank:rows.filter(line=>line.trim()).length}];
}));
const hits=[];
for(const path of files.filter(p=>/\.m?js$/.test(p))){
  const source=readFileSync(path,'utf8');
  function scan(ast){
    if(!ast || typeof ast!=='object')return;
    if(ast.type==='Literal' && typeof ast.value==='string' && /official\.|agent-(?:codex|dsh|kimi)|paas[-_.]|^codex$|^kimi$|^dsh$/i.test(ast.value))hits.push([path,ast.start,ast.value]);
    if(['SwitchStatement','SwitchCase','BinaryExpression'].includes(ast.type)){
      const candidate=source.slice(ast.start,ast.end);
      if(/\bpluginId\b/.test(candidate) && /['"\x60]/.test(candidate))hits.push([path,ast.start,candidate.slice(0,140)]);
    }
    Object.values(ast).forEach(v=>Array.isArray(v)?v.forEach(scan):scan(v));
  }
  scan(parse(source,{ecmaVersion:'latest',sourceType:'module'}));
}
const count=prefix=>files.filter(p=>p.startsWith(prefix)).reduce((n,p)=>n+lines[p].physical,0);
const kernel=count('src/kernel/');
const plugins=count('src/plugins/');
const host=count('src/host/');
const extra=count('src/web/panel.js')+count('src/contract.d.ts');
const stats={kernel,host,plugins,conservativeAdapter:plugins+extra+host,web:count('src/web/'),hits,lines};
console.log(stats);
assert.equal(hits.length,0);
assert.ok(stats.conservativeAdapter<10_000, 'v2.1.0 plugin host budget');
if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(stats,null,2)+'\n');
