import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { guard } from './guard.mjs';
guard();
const dir = resolve(process.argv[2] || 'dist');
mkdirSync(dir, {recursive:true});
if (readdirSync(dir).length) throw Error('Use a fresh build destination');
const lock = JSON.parse(readFileSync('package-lock.json'));
const prod = Object.keys(lock.packages).filter(name => name && !lock.packages[name].dev);
cpSync('src',dir+'/src',{recursive:true});
for(const name of prod) cpSync(name,dir+'/'+name,{recursive:true,filter:p=>!p.endsWith('node_modules')});
mkdirSync(dir+'/scripts',{recursive:true});
copyFileSync('scripts/m32-launch.mjs',dir+'/scripts/m32-launch.mjs');
cpSync('scripts/m32-mcp',dir+'/scripts/m32-mcp',{recursive:true});
if (!prod.includes('node_modules/smol-toml')) cpSync('node_modules/smol-toml',dir+'/node_modules/smol-toml',{recursive:true});
copyFileSync(process.execPath,dir+'/node.exe');
copyFileSync('package.json',dir+'/package.json');
const abi = JSON.parse(execFileSync(dir+'/node.exe',['-e',
  'const db=new (require("node:sqlite").DatabaseSync)(":memory:");console.log(JSON.stringify({node:process.version,modules:process.versions.modules,sqlite:db.prepare("select sqlite_version() as v").get().v,execPath:require("node:path").basename(process.execPath)}))'
],{cwd:dir,encoding:'utf8',windowsHide:true}));
if (abi.modules !== process.versions.modules || abi.sqlite !== process.versions.sqlite) throw Error('Native SQLite ABI mismatch');
writeFileSync(dir+'/native.json',JSON.stringify(abi,null,2)+'\n');
console.log({abi,prod,dir});
