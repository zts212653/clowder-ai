import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const names=process.argv.slice(2);
if(!names.length || !names.every(n=>/^m3[23]$/.test(n))) throw Error('expected m32 or m33');
const paths=[...new Set([
  ...['src','scripts','test',...names.map(stage=>'reports/'+stage)].flatMap(root=>readdirSync(root,{recursive:true,withFileTypes:true})
   .filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name).replaceAll('\\','/'))),
  'package.json','package-lock.json','README.md','env.ps1',
])].filter(path=>!path.startsWith('src/web/pdl/'));
const issues=[],stats={};
for(const file of paths){
  const source=!file.startsWith('reports/');
  const binary=file.endsWith('.png');
  const category=source?'code':binary?'screenshot':'localReceipt';
  stats[category]=(stats[category]??0)+1;
  if (/(?:[.](?:tgz|tar|sqlite|db|log|zip|pem|cookie)|(?:^|\/)(?:auth.json|.env|launch.json|admin.key))$/i.test(file)) issues.push({file,kind:'private runtime file'});
  if(binary)continue;
  const rows=readFileSync(file,'utf8').split('\n');
  const rules={
    credential:/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{30,}|sk-[a-zA-Z0-9_-]{18,}|AKIA[A-Z0-9]{16})\b/,
    jwt:/\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    data:/\bBearer\s+[a-zA-Z0-9._-]{20,}|(?:access_token|refresh_token|api[_-]?key|authorization|password|cookie|secret|[A-Z0-9_]*GATEWAY_KEY|ANTHROPIC_AUTH_TOKEN|v2_\d+)["']?\s*[:=]\s*(?!(?:current|process)\.env\.)["']?[A-Za-z0-9+._\/=-]{23,}/i,
    gateway:/\b(?:127\.0\.0\.1|localhost|\[::1\]):\d+\b/i,
    privateSession:/codex:\/\//,
  };
  rows.forEach((line,i)=>Object.entries(rules).forEach(([kind,test])=>{
    if(test.test(line))issues.push({file,line:i+1,kind});
  }));
}
const diff=execFileSync('git',['--no-optional-locks','diff','--cached','--name-only','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
for(const file of diff)if(/^(?:local-data|.tmp|.vendor-plugins-src|node_modules|packages-local|dist[^\/]*)\//.test(file))issues.push({file,kind:'excluded directory'});
console.log(JSON.stringify({stats,staged:diff.length,issues}));
if(issues.length)process.exitCode=1;
