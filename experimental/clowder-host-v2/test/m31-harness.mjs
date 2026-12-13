import { webPort as configuredPort } from '../src/port.mjs';
// Shared only by development checks. Independent verifiers use separate data roots.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const port=configuredPort();
export const url='http://127.0.0.1:'+port;
export const adminUrl='http://127.0.0.1:'+(port+1);
const base=resolve(import.meta.dirname,'..');
assert.equal(resolve('.'),base);
export const build=resolve(process.env.SPIKE_BUNDLE||'.');
assert.ok(build===base || build.startsWith(base+sep));
assert.ok(resolve(process.env.TEMP).startsWith(join(base,'.tmp')));
const exe=build===base ? process.execPath : join(build,'node.exe');
export const read=file=>JSON.parse(readFileSync(file));
export const proof=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n');
export const cmd=(type,fields={})=>({type,requestId:randomUUID(),...fields});
export function runRoot(label) {
  const suite=process.env.SPIKE_REGRESSION;
  let dir='reports/m31';
  if(suite){
    assert.match(suite,/^m33-[a-z0-9_-]+$/);
    assert.match(process.env.SPIKE_EVIDENCE,/^m33\/[a-zA-Z0-9_-]+$/);
    dir=join('reports',process.env.SPIKE_EVIDENCE,'regression',suite);
  }
  const out=resolve(dir,label);
  mkdirSync(out,{recursive:true});
  assert.equal(realpathSync(out),out);
  if(suite) assert.deepEqual(readdirSync(out),[]);
  mkdirSync(join(base,'local-data'),{recursive:true});
  const data=mkdtempSync(join(base,'local-data',(suite||'m31')+'-'+label+'-'));
  assert.deepEqual(readdirSync(data),[]);
  const record=item=>appendFileSync(join(out,'processes.jsonl'),JSON.stringify({at:new Date().toISOString(),...item})+'\n');
  record({kind:'fresh',files:0,root:data.split(sep).at(-1)});
  let child,exit,token;
  async function start() {
    child=spawn(exe,[join(build,'src/host/index.mjs')],{cwd:build,windowsHide:true,stdio:'inherit',
      env:{...process.env,SPIKE_DATA:data,SPIKE_ROOT:base}});
    record({kind:'host',pid:child.pid,data,build});
    exit=once(child,'exit');
    for (let i=0;i<100 && child.exitCode===null;i++) {
      const health=await fetch(url+'/api/health',{signal:AbortSignal.timeout(1500)}).then(r=>r.json(),()=>null);
      if (health) {
        assert.equal(health.pid,child.pid);
        assert.equal(health.journalMode,'wal');
        assert.equal(health.integrity,'ok');
        token=readFileSync(join(data,'admin.key'),'utf8');
        return health;
      }
      await wait(120);
    }
    throw Error('isolated host unavailable');
  }
  async function manage(action,params={},expected=200) {
    const res=await fetch(adminUrl+'/api/'+(action==='shutdown'?'shutdown':'plugins'),{
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...action&&{method:'POST',body:JSON.stringify({action,...params})},signal:AbortSignal.timeout(30000),
    });
    const item=await res.json();
    assert.equal(res.status,expected,JSON.stringify(item).slice(0,300));
    if (action==='install' && expected===200) assert.equal(item.state,'running',item.reason);
    return item;
  }
  async function stop(kill=false) {
    if (!child || child.exitCode!==null || child.signalCode!==null) return;
    if (kill) assert.ok(child.kill('SIGKILL'));
    else assert.equal((await manage('shutdown')).pid,child.pid);
    const [code,signal]=await exit;
    record({kind:kill?'hard-stop':'shutdown',pid:child.pid,code,signal});
    if (kill) assert.equal(signal,'SIGKILL');
    else assert.equal(code,0);
  }
  return {out,data,record,start,stop,manage};
}
export function identity(cookie) {
  async function api(path,body,expected=200,extra) {
    const res=await fetch(url+'/api/'+path,{headers:{'content-type':'application/json',...cookie&&{cookie},...extra},
      ...body&&{method:'POST',body:JSON.stringify(body)},signal:AbortSignal.timeout(20000)});
    if (!cookie && res.headers.has('set-cookie')) cookie=res.headers.get('set-cookie').split(';')[0];
    const data=res.headers.get('content-type')?.startsWith('application/json')?await res.json():await res.text();
    assert.equal(res.status,expected,path+' '+JSON.stringify(data).slice(0,150));
    return data;
  }
  async function event(last) {
    const stream=await fetch(url+'/api/events',{headers:{cookie,'Last-Event-ID':String(last)},signal:AbortSignal.timeout(5000)});
    const reader=stream.body.getReader();
    let result='';
    while(!result.includes('\n\nid: ') || !result.endsWith('\n\n')) {
      const {done,value}=await reader.read();
      assert.ok(!done);
      result+=new TextDecoder().decode(value);
    }
    await reader.cancel();
    const event=JSON.parse(result.split('data: ')[1].split('\n')[0]);
    assert.ok(result.includes('id: '+event.id+'\n'));
    return event;
  }
  return {api,event,command:(body,expected)=>api('commands',body,expected),get cookie(){return cookie}};
}
export function operator(mode,grant,input,trigger,expectError=false) {
  const mcp=mode==='mcp';
  const messages=mcp?[
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'check',version:'1'}}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/list'},
    {jsonrpc:'2.0',id:3,method:'tools/call',params:input},
  ]:[input];
  const res=spawnSync(exe,[join(build,'src/client/operator.mjs'),mode],{input:messages.map(m=>JSON.stringify(m)).join('\n')+'\n',
    env:{...process.env,SPIKE_CAPABILITY:grant.token,SPIKE_SCOPE:grant.scope,SPIKE_TRIGGER:trigger??''},
    windowsHide:true,encoding:'utf8',timeout:25000});
  assert.equal(res.status,expectError&&!mcp?1:0,res.stderr);
  const rows=res.stdout.trim().split('\n').map(line=>JSON.parse(line));
  const last=rows.at(-1);
  if(expectError) {
    assert.equal(mcp?last.error.data.status:last.status,403);
    return {pid:res.pid,denied:403};
  }
  if(!mcp) return {pid:res.pid,value:last};
  assert.equal(rows[0].result.protocolVersion,'2025-06-18');
  assert.ok(rows[1].result?.tools.some(t=>t.name===input.name),JSON.stringify(rows[1]));
  assert.ok(last.result,JSON.stringify(last.error));
  return {pid:res.pid,tool:input.name,discovered:rows[1].result.tools.map(t=>t.name),value:JSON.parse(last.result.content[0].text)};
}
