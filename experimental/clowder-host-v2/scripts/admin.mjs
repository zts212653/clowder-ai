import { webPort } from '../src/port.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const [action='list',arg,instance='dev',portArg]=process.argv.slice(2);
assert.match(instance,/^[\w-]+$/);
const port=String(webPort(portArg));
const key=readFileSync(resolve('local-data',instance,'admin.key'),'utf8');
const base='http://127.0.0.1:'+(Number(port)+1)+'/api/';
const intent={action,id:arg};
if(action==='install'){
  assert.match(arg,/^[\w-]+$/);
  intent.expected=JSON.parse(readFileSync(resolve('packages-local',arg+'.json'),'utf8'));
  intent.file=intent.expected.file;
}
const res=await fetch(base+(action==='shutdown'?'shutdown':'plugins'),{
  headers:{authorization:'Bearer '+key,'content-type':'application/json'},
  ...action!=='list' && {method:'POST',body:JSON.stringify(intent)}
});
const result=await res.json();
console.log(JSON.stringify(result,null,2));
if(!res.ok || result.state==='failed') process.exitCode=1;
