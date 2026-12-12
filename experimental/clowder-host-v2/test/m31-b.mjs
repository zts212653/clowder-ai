import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { browserRun } from './m31-browser.mjs';
import { cmd,proof,read,runRoot } from './m31-harness.mjs';

const run=runRoot('b');
const start=await run.start();
assert.equal(start.plugins,0);
let client;
const log={start};
try {
  client=await browserRun(run);
  const {page,report,ready,shot}=client;
  log.browser=report;
  const el=id=>page.locator('#'+id);
  const active=()=>page.evaluate(()=>document.activeElement?.id);
  const docKey='clowder-proto3:pdl-themes-v1';
  await ready();
  await shot('01-offline');
  log.pdl=await page.evaluate(()=>({
    theme:document.documentElement.dataset.pdlTheme,
    version:document.documentElement.dataset.pdlVersion,
    lang:document.documentElement.lang,
    slots:Object.keys(PDL_SLOTS),welcome:Boolean(PDL_VIEWS['chat.welcome']),
    active:pdlThemes().active,
    icon:document.querySelector('#logo').naturalWidth,
    scripts:Array.from(document.scripts).map(s=>s.getAttribute('src')).filter(s=>s?.startsWith('/pdl/')),
    styles:Array.from(document.querySelectorAll('link[rel=stylesheet]')).map(s=>s.getAttribute('href')).filter(s=>s.startsWith('/pdl/')),
    rootOverflow:document.documentElement.scrollWidth-innerWidth,
  }));
  const order=read('src/web/pdl/load-order.json');
  for(const group of ['styles','scripts']) {
    assert.deepEqual(log.pdl[group],order[group].map(f=>'/pdl/'+f));
    for (const path of log.pdl[group]) assert.equal(report.requests.filter(f=>f===path).length,1,path);
  }
  assert.equal(log.pdl.theme,'sys:1');
  assert.equal(log.pdl.active,'sys:1');
  assert.ok(log.pdl.welcome && log.pdl.icon>0);
  assert.equal(log.pdl.rootOverflow,0);
  assert.equal(await page.locator('[data-mount]').count(),0);
  await el('repair').press('Enter');
  await el('diagnostics').waitFor();
  await el('refresh').click();
  await shot('02-no-plugins');
  log.diagnostics=await el('health').innerText();
  assert.match(log.diagnostics,/WAL/i);
  await page.keyboard.press('Escape');
  await el('diagnostics').waitFor({state:'hidden'});
  assert.equal(await active(),'repair');

  const same='晨间工作台';
  const create=async()=>{
    await el('name').fill(same);
    await el('name').press('Enter');
    await el('text').waitFor();
    const thread=page.locator('[data-thread][aria-current=page]');
    return thread.getAttribute('data-thread');
  };
  const one=await create();
  const draft='轻按 Tab 保持这段草稿 '+randomUUID().slice(0,6);
  await el('text').fill(draft);
  await el('theme').click();
  assert.equal(await active(),'text');
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  await el('language').click();
  log.focus={focus:await active(),lang:await page.locator('html').getAttribute('lang'),draft:await el('text').inputValue()};
  assert.deepEqual(log.focus,{focus:'text',lang:'en',draft});
  assert.equal(await page.locator('[data-thread][aria-current=page]').getAttribute('data-thread'),one);
  await shot('03-dark-english');
  await el('language').click();
  await el('theme').click();
  await el('new').press('Enter');
  const two=await create();
  assert.notEqual(one,two);
  assert.equal(await el('text').inputValue(),'');
  await el('text').fill('留在第二个项目');
  await el('text').press('Enter');
  await el('messages').getByText('留在第二个项目').first().waitFor();
  await el('new-thread').press('Enter');
  await el('thread-name').fill('另一个话题');
  await el('thread-name').press('Enter');
  await page.locator('[data-thread]').nth(2).waitFor();
  assert.equal(await page.locator('[data-project]').count(),2);
  await page.locator('[data-thread="'+one+'"]').press('Enter');
  await page.waitForFunction(value=>document.querySelector('#text').value===value,draft);
  await shot('04-same-name');
  log.scope={one,two,projectCount:2,threadCount:3};
  const message=cmd('message.send',{threadId:one,text:'来自另一个窗口的消息'});
  await page.evaluate(input=>fetch('/api/commands',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(input)}).then(r=>r.json()),message);
  await el('messages').getByText(message.text).first().waitFor();
  assert.equal(await el('text').inputValue(),draft);
  assert.equal(await el('messages').getByText('留在第二个项目').count(),0);
  log.sseInvalidation=true;
  for (const [test,value] of [['invalid','{not valid'],['retired',JSON.stringify({active:'pkg:v2',customs:[{id:'mine',name:'保留'}]})],
    ['damaged',JSON.stringify({active:'user:bad',customs:[{id:'user:bad',name:'保留',full:{tokens:'bad'}}]})]]) {
    await page.evaluate(([key,raw])=>localStorage.setItem(key,raw),[docKey,value]);
    await ready(true);
    await el('notice').waitFor();
    assert.match(await el('notice').innerText(),/sys:1/);
    assert.equal(await page.locator('html').getAttribute('data-pdl-theme'),'sys:1');
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),docKey),value);
    assert.equal(await el('text').inputValue(),draft);
    assert.equal(await page.locator('[data-thread][aria-current=page]').getAttribute('data-thread'),one);
    log[test]={active:'sys:1',unchanged:true,visible:await el('notice').innerText()};
    await shot('05-fallback-'+test);
  }
  assert.deepEqual(report.bad,[]);
  assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.external,[]);
  log.verdict='PASS';
  console.log('M3.1b offline PASS',report.screens);
} catch(error) {
  if(client) await client.shot('failure');
  log.failure=error.stack;
  throw error;
} finally {
  proof(join(run.out,'offline.json'),log);
  await client?.chrome.close();
  await run.stop();
}
