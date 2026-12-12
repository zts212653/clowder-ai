import { webPort } from '../src/port.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {join,resolve} from 'node:path';
import {mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';

const dist=resolve(process.argv[2]);
const port=webPort();
const evidence=resolve(process.env.SPIKE_EVIDENCE||'reports/evidence/m0');
mkdirSync(evidence,{recursive:true});
mkdirSync('local-data',{recursive:true});
const data=mkdtempSync(resolve('local-data/m0-'));
const api='http://127.0.0.1:'+port+'/api/';
const abi=JSON.parse(readFileSync(join(dist,'native.json')));
const pids=[];
let child,exit,cookie;
async function start(){
  child=spawn(join(dist,'node.exe'),['src/host/index.mjs'],{
    env:{...process.env,SPIKE_ROOT:process.cwd(),SPIKE_DATA:data},cwd:dist,windowsHide:true,stdio:'inherit'
  });
  exit=once(child,'exit');
  pids.push(child.pid);
  console.log('Host PID',child.pid,dist,data);
  for(let i=0;i<100 && child.exitCode===null;i++) {
    const health=await fetch(api+'health').then(r=>r.json(),()=>null);
    if(health) {
      assert.equal(health.pid,child.pid);
      assert.equal(health.abi,abi.modules);
      assert.equal(health.sqliteVersion,abi.sqlite);
      assert.equal(health.journalMode,'wal');
      assert.equal(health.integrity,'ok');
      assert.equal(health.plugins,0);
      console.log(health);
      return health;
    }
    await wait(100);
  }
  throw Error('Host not ready');
}
async function create(name){
  const res=await fetch(api+'teams',{method:'POST',headers:{'content-type':'application/json',...cookie&&{cookie}},
    body:JSON.stringify({name,members:[{name:'M0',provider:'diagnostic'}]})});
  cookie??=res.headers.get('set-cookie').split(';')[0];
  assert.equal(res.status,200);
  return res.json();
}
async function eventAfter(id){
  const res=await fetch(api+'events',{headers:{cookie,'Last-Event-ID':String(id)},signal:AbortSignal.timeout(5000)});
  const reader=res.body.getReader();
  let buffer='';
  while(!buffer.includes('data: '))buffer+=new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  const item=JSON.parse(buffer.split('data: ')[1].split('\n')[0]);
  assert.ok(buffer.includes('id: '+item.id+'\n'));
  assert.equal(item.id,id+1);
  return item;
}
try {
  const first=await start();
  const browser=await chromium.launch({executablePath:process.env.SPIKE_CHROME,
    headless:true,args:['--disable-breakpad','--disable-background-networking','--no-first-run','--disable-crash-reporter']});
  let chrome;
  try {
    const cdp=await browser.newBrowserCDPSession();
    chrome=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(item=>item.type==='browser').id;
    console.log('Chrome PID',chrome);
    const page=await browser.newPage();
    await page.goto('http://127.0.0.1:'+port);
    await page.getByText(/SQLite .* WAL/i).first().waitFor({timeout:10000});
    await page.screenshot({path:join(evidence,'diagnostics.png')});
    assert.equal((await page.context().cookies()).filter(c=>c.name==='v2_'+port).length,1);
  } finally {await browser.close()}
  const one=await create('before disconnect');
  const initial=await eventAfter(0);
  assert.equal(initial.teamId,one.id);
  const two=await create('offline');
  const replay=await eventAfter(initial.id);
  assert.equal(replay.teamId,two.id);
  const denied=await fetch(api+'teams/'+two.id);
  assert.equal(denied.status,403);
  const three=await create('before crash');
  const walBytes=statSync(join(data,'ledger.sqlite-wal')).size;
  assert.ok(walBytes>0);
  assert.ok(child.kill('SIGKILL'));
  assert.equal((await exit)[1],'SIGKILL');
  const second=await start();
  const recovered=await eventAfter(replay.id);
  assert.equal(recovered.teamId,three.id);
  assert.deepEqual((await fetch(api+'teams',{headers:{cookie}}).then(r=>r.json())).map(t=>t.id),[three.id,two.id,one.id]);
  const result={dist,data,abi,pids,chrome,first,second,walBytes,initial,replay,recovered,foreign:denied.status};
  writeFileSync(join(evidence,'recovery.json'),JSON.stringify(result,null,2));
  console.log('M0 recovery verified',result);
} finally {
  if(child.exitCode===null && child.signalCode===null){
    const auth=readFileSync(join(data,'admin.key'),'utf8');
    const stop=await fetch('http://127.0.0.1:'+(port+1)+'/api/shutdown',{method:'POST',headers:{authorization:'Bearer '+auth}}).catch(()=>null);
    if(!stop?.ok)child.kill('SIGKILL');
    await exit;
  }
}
