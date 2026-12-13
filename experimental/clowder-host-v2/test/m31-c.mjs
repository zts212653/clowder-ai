import assert from 'node:assert/strict';
import { readFileSync,statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserRun } from './m31-browser.mjs';
import { proof,runRoot,url,operator } from './m31-harness.mjs';
import { verify,installAndVerify,issue,denyAndRead,route,sha } from './m31-tools.mjs';

const run=runRoot('c6');
const out={start:await run.start(),issues:[]};
const error=(name,e)=>{out.issues.push([name,String(e.stack).slice(0,1800)]);console.log(name,e.message.slice(0,240))};
let client;
async function ticket(frame,receipt) {
  await frame.locator('.voucher-stub').first().waitFor({timeout:12000});
  const evidence=await frame.evaluate(async()=>{
    const el=s=>document.querySelector(s);
    const stub=el('.voucher-stub'), card=el('.voucher-card');
    const imgs=[...card.querySelectorAll('.sig-cell img')];
    await Promise.all(imgs.map(img=>img.decode()));
    const root=document.documentElement;
    const visible=e=>!!e && e.checkVisibility({visibilityProperty:true,opacityProperty:true}) && e.getBoundingClientRect().width>0;
    const codes=[...stub.querySelectorAll('code')].map(c=>c.innerText.trim());
    const urls=[...document.querySelectorAll('[src],link[href],script[src],object[data]')].map(n=>n.getAttribute('src')??n.getAttribute('href')??n.getAttribute('data'));
    return {codes,stub:stub.innerText,visible:visible(stub),heading:el('.voucher-headline').innerText,
      avatars:imgs.map(img=>({inline:[img.src,img.currentSrc].every(src=>src.startsWith('data:image/')),
        loaded:img.complete && img.naturalWidth>0 && img.naturalHeight>0,visible:visible(img),width:img.naturalWidth})),
      external:urls.filter(src=>src&&!/^(data:|#)/.test(src)).map(x=>x.slice(0,80)),
      cssExternal:[...document.querySelectorAll('style')].some(s=>/@import\s|url\(\s*['"]?(?:https?:)?\/\//i.test(s.textContent)),
      rootWidth:root.clientWidth,overflow:root.scrollWidth-root.clientWidth,
      cardOverflow:card.scrollWidth-card.clientWidth,theme:root.dataset.theme};
  });
  assert.equal(evidence.avatars.length,3);
  assert.ok(evidence.avatars.every(a=>a.inline&&a.loaded&&a.visible));
  assert.equal(evidence.visible,true);
  assert.match(evidence.stub,/3\/3/);
  assert.deepEqual(evidence.codes,[receipt.number,receipt.fingerprint]);
  assert.equal(evidence.overflow,0);
  assert.equal(evidence.cardOverflow,0);
  assert.deepEqual(evidence.external,[]);
  assert.equal(evidence.cssExternal,false);
  return evidence;
}
try {
  const panels=await installAndVerify(run,out);
  client=await browserRun(run);
  const {page,context,chrome,shot,ready,report}=client;
  out.browser=report;
  await ready();
  const session=(await context.cookies(url)).find(c=>c.name==='v2_'+new URL(url).port && c.httpOnly);
  assert.ok(session);
  const sessions=await issue(run,out,session.name+'='+session.value);
  const {owner,threadId,latest}=sessions;
  await denyAndRead(sessions,panels,out);
  const mount=anchor=>page.locator('[data-anchor="'+anchor+'"][data-mount]');
  const frameFor=async selector=>{
    const iframe=page.locator(selector);
    await iframe.waitFor();
    assert.equal(await iframe.getAttribute('sandbox'),'allow-scripts');
    const frame=await (await iframe.elementHandle()).contentFrame();
    await frame.waitForLoadState('domcontentloaded');
    return frame;
  };
  await ready(true);
  await page.locator('[data-thread="'+threadId+'"]').waitFor();
  await page.locator('#messages').getByText('/PaaS-clowder-ai',{exact:true}).first().waitFor();
  await shot('01-contributions');
  const message='来自键盘的本地笔记 '+latest.id.slice(-8);
  await page.locator('#text').fill(message);
  const [answer]=await Promise.all([
    page.waitForResponse(r=>r.url()===url+'/api/commands'&&r.request().method()==='POST'&&r.request().postDataJSON().type==='message.send'),
    page.locator('#text').press('Enter'),
  ]);
  const sent=answer.request().postDataJSON();
  assert.equal(sent.text,message);
  assert.equal(sent.threadId,threadId);
  assert.equal(answer.status(),200);
  const saved=await answer.json();
  const cli=await owner.api('delegations',{scope:'command'});
  const mcp=await owner.api('delegations',{scope:'command'});
  const same={request:sent,fromUI:saved,cli:operator('cli',cli,sent),mcp:operator('mcp',mcp,{name:'clowder_command',arguments:sent})};
  assert.deepEqual(same.cli.value,saved);
  assert.deepEqual(same.mcp.value,saved);
  for (const grant of [cli,mcp]) await owner.api('delegations',{revoke:grant.id});
  same.mcpDenied=operator('mcp',mcp,{name:'clowder_command',arguments:sent},undefined,true);
  await ready(true);
  const matched=page.locator('#messages').getByText(message,{exact:true});
  await matched.first().waitFor();
  same.visibleAfterReload=await matched.count();
  assert.equal(same.visibleAfterReload,1);
  out.sameCommand=same;
  await shot('02-three-entries');
  out.mounts=await page.locator('[data-mount]').evaluateAll(nodes=>nodes.map(n=>({id:n.dataset.mount,anchor:n.dataset.anchor,label:n.innerText})));
  assert.equal(out.mounts.length,3);
  await page.locator('#language').click();
  out.english=await page.locator('[data-mount]').allInnerTexts();
  for(const i of [panels.side,panels.center]) assert.ok(out.english.includes(i.labels.en));
  await page.locator('#language').click();
  const evidence=[];
  for (const [w,h,width,anchor] of [[1100,740,354,'chat.composer.tools'],[1191,768,394,'panel.tools'],[1280,800,433,'panel.tools']]) {
    try {
      await page.setViewportSize({width:w,height:h});
      await page.locator('#text').fill('未发送草稿 '+width);
      await mount(anchor).click();
      const frame=await frameFor('#workbench iframe');
      const row={w,h,width,anchor};
      evidence.push(row);
      row.card=await ticket(frame,latest);
      row.layout=await page.evaluate(()=>{
        const coords=s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {x:r.left,right:r.right,y:r.top,width:r.width,height:r.height,overflow:e.scrollWidth-e.clientWidth}};
        return {chat:coords('#chat'),composer:coords('#text'),dock:coords('#workbench'),frame:coords('#workbench iframe'),
          root:document.documentElement.scrollWidth-innerWidth};
      });
      const {chat,composer,dock,frame:box,root}=row.layout;
      assert.equal(Math.round(box.width),width);
      assert.equal(row.card.rootWidth,width);
      assert.ok(chat.right<=dock.x+1 && box.x>=w/2 && composer.width>0 && box.height>0);
      assert.equal(root,0);
      assert.equal(dock.overflow,0);
      assert.equal(chat.overflow,0);
      await shot('ticket-'+width);
      await frame.locator('.voucher-stub').first().scrollIntoViewIfNeeded();
      await shot('stub-'+width);
      const button=frame.getByRole('button',{name:'下载 HTML 凭证',exact:true}).first();
      await button.scrollIntoViewIfNeeded();
      assert.ok(await button.isEnabled());
      if (width===354) {
        const [download]=await Promise.all([page.waitForEvent('download',{timeout:14000}),button.click()]);
        const filename=download.suggestedFilename();
        assert.match(filename,/^[\w-]+\.html$/i);
        const file=join(run.out,filename);
        await download.saveAs(file);
        assert.equal(await download.failure(),null);
        const bytes=statSync(file).size;
        assert.ok(bytes>1000);
        const content=readFileSync(file,'utf8');
        assert.ok(content.includes(latest.number)&&content.includes(latest.fingerprint));
        const offline=await chrome.newContext({offline:true,serviceWorkers:'block',viewport:{width:810,height:850}});
        try {
          const filePage=await offline.newPage();
          const requests=[];
          filePage.on('request',r=>{if(!/^(file:|data:)/.test(r.url()))requests.push(r.url())});
          await filePage.goto(pathToFileURL(file).href,{waitUntil:'load'});
          const proofTicket=await ticket(filePage,latest);
          await filePage.screenshot({path:join(run.out,'offline-file.png'),fullPage:true});
          assert.deepEqual(requests,[]);
          out.download={event:true,filename,bytes,sha256:sha(readFileSync(file)),offline:proofTicket,requests};
          // Faults exist only in the detached offline renderer, never in the signed file.
          out.rejectedFaults=[];
          for (const kind of ['avatar','stub','external','crop']) {
            await filePage.reload();
            await filePage.evaluate(k=>{
              const q=sel=>document.querySelector(sel);
              if (k==='avatar') q('.sig-cell img').src='data:image/png;base64,AA==';
              if (k==='stub') q('.voucher-stub').textContent='';
              if (k==='external') document.head.append(Object.assign(document.createElement('link'),{rel:'help',href:'https://invalid.invalid/'}));
              if (k==='crop') q('.voucher-card').style.minWidth='1800px';
            },kind);
            await assert.rejects(ticket(filePage,latest),e=>{
              if(kind==='avatar')return /decode|EncodingError/i.test(e.message);
              return e.code==='ERR_ASSERTION';
            });
            out.rejectedFaults.push(kind);
          }
          assert.equal(sha(readFileSync(file)),out.download.sha256);
        } finally {await offline.close()}
      }
      await page.locator('#theme').click();
      await frame.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
      row.dark=await ticket(frame,latest);
      await shot(width===354?'ticket-dark':'ticket-dark-'+width);
      await page.locator('#theme').click();
      await frame.waitForFunction(()=>document.documentElement.dataset.theme==='light');
      row.theme=row.dark.theme==='dark' && row.card.theme==='light';
      assert.ok(row.theme);
      if(width===433) {
        out.sweep=[];
        for(let px=354;px<=433;px++) {
          await page.setViewportSize({width:1100+Math.round(180*(px-354)/79),height:800});
          await frame.waitForFunction(expected=>innerWidth===expected,px,{timeout:2500});
          const sample=await frame.evaluate(()=>{
            const root=document.documentElement,card=document.querySelector('.voucher-card');
            return {width:innerWidth,overflow:root.scrollWidth-root.clientWidth,card:card.scrollWidth-card.clientWidth};
          });
          out.sweep.push(sample);
          assert.ok(sample.overflow===0&&sample.card===0);
        }
      }
      await page.locator('#workbench .reader-header button').click();
      await page.locator('#workbench').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(()=>document.activeElement?.dataset.anchor),anchor);
      assert.equal(await page.locator('#text').inputValue(),'未发送草稿 '+width);
    } catch(e) {
      error('ticket-'+width,e);
      await shot('failure-ticket-'+width);
      if(await page.locator('#workbench').isVisible()) await page.locator('#workbench .reader-header button').click();
    }
  }
  out.beside=evidence;
  try {
    await page.setViewportSize({width:1100,height:740});
    const entry=mount('inbox');
    await entry.focus();
    await page.keyboard.press('Enter');
    const frame=await frameFor('dialog.v2-reader iframe');
    const field=frame.locator('textarea:visible').first();
    await field.waitFor({timeout:10000});
    const bounds=async sel=>page.locator(sel).evaluate(e=>{
      const r=e.getBoundingClientRect();
      return {width:r.width,height:r.height,delta:Math.abs(r.x+r.width/2-innerWidth/2),overflow:e.scrollWidth-e.clientWidth};
    });
    const frameInfo=await frame.evaluate(()=>{
      const root=document.documentElement;
      const controls=[...document.querySelectorAll('input,select,button,textarea')].filter(n=>n.offsetWidth&&n.offsetHeight);
      const clipped=controls.filter(n=>{
        const r=n.getBoundingClientRect();
        if (r.left<0 || r.right>root.clientWidth+.5) return true;
        for(let p=n.parentElement;p&&p!==root;p=p.parentElement) {
          const s=getComputedStyle(p),box=p.getBoundingClientRect();
          if (['hidden','clip'].includes(s.overflowX)&&(r.left<box.left-1||r.right>box.right+1)) return true;
          if (['hidden','clip'].includes(s.overflowY)&&(r.top<box.top-1||r.bottom>box.bottom+1)) return true;
        }
        return false;
      }).map(n=>n.tagName+':'+n.getAttribute('aria-label'));
      return {overflow:root.scrollWidth-root.clientWidth,controlCount:controls.length,clipped,stage:document.querySelector('#app').dataset.stage};
    });
    out.center={dialog:await bounds('dialog.v2-reader'),iframe:await bounds('dialog.v2-reader iframe'),content:frameInfo};
    await shot('feedback-center');
    for(const b of [out.center.dialog,out.center.iframe]) assert.ok(b.width>=560 && b.delta<=32 && b.overflow===0);
    assert.equal(frameInfo.overflow,0);
    assert.ok(frameInfo.controlCount>=3);
    assert.deepEqual(frameInfo.clipped,[]);
    await field.focus();
    await page.keyboard.press('Tab');
    await shot('feedback-keyboard');
    let backTabs=0;
    const onButton=()=>page.evaluate(()=>document.activeElement===document.querySelector('dialog.v2-reader .reader-header button'));
    while (!await onButton() && backTabs<24) {
      await page.keyboard.press('Shift+Tab');
      backTabs++;
    }
    assert.equal(await onButton(),true);
    out.center.backTabs=backTabs;
    await page.keyboard.press('Escape');
    await page.locator('dialog.v2-reader').waitFor({state:'hidden'});
    out.center.returnFocus=await page.evaluate(()=>document.activeElement?.dataset.anchor);
    assert.equal(out.center.returnFocus,'inbox');
    await entry.click();
    const settings=await frameFor('dialog.v2-reader iframe');
    // Configure the member selector without running model analysis or publishing feedback.
    await settings.getByRole('button',{name:'生成分析报告',exact:true}).click();
    const select=settings.getByRole('combobox',{name:'分析成员'});
    await select.waitFor({timeout:10000});
    await select.focus();
    out.center.select=await select.evaluate(n=>{
      const r=n.getBoundingClientRect();
      return {focused:document.activeElement===n,width:r.width,options:n.options.length,
        within:r.left>=0&&r.right<=innerWidth+.5,overflow:document.documentElement.scrollWidth-innerWidth};
    });
    const info=out.center.select;
    assert.ok(info.focused&&info.within&&info.width>0&&info.overflow===0);
    await select.press('ArrowDown');
    await shot('feedback-selector');
    await page.locator('dialog.v2-reader .reader-header button').click();
    await page.locator('dialog.v2-reader').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement?.dataset.anchor),'inbox');
  }catch(e){error('center',e);await shot('failure-feedback')}
  const side=panels.side;
  if (!(await page.locator('dialog.v2-reader').count())) {
    await mount('panel.tools').click();
    const pending=await frameFor('#workbench iframe');
    out.beforeRevoke=await ticket(pending,latest);
    assert.deepEqual(report.bad,[]);
    await run.manage('disable',{id:side.id});
    verify('live-revocation');
    await page.locator('#workbench').waitFor({state:'hidden'});
    assert.equal(await page.locator('[data-mount]').count(),1);
    assert.equal(await mount('inbox').count(),1);
    await owner.api(route(side,threadId),null,403);
    await owner.api(route(side,threadId,'api'),{op:'snapshot',threadId},403);
    out.afterRevoke={page:403,snapshot:403};
    await shot('side-revoked');
    await run.manage('disable',{id:panels.center.id});
    await page.locator('[data-mount]').waitFor({state:'detached'});
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#messages').getByText('/PaaS-clowder-ai',{exact:true}).first().waitFor();
    await page.locator('#repair').click();
    await page.locator('#diagnostics').waitFor();
    await shot('zero-active-history');
    out.revoke={active:(await owner.api('panels')).length,history:true};
    verify('live-zero-active');
  }
  assert.deepEqual(report.external,[]);
  assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.bad,[]);
  assert.equal(out.issues.length,0);
  assert.ok(out.download&&out.revoke&&out.center.returnFocus);
  out.verdict='PASS';
  console.log('C07 / C08 PASS',out.center,out.download.filename);
} catch(e) {
  error('overall',e);
  out.verdict='FAIL';
  if (client?.chrome.isConnected()) await client.shot('last').catch(err=>error('last-shot',err));
  process.exitCode=1;
} finally {
  proof(join(run.out,'geometry.json'),out);
  await run.stop();
  await client?.chrome.close();
  verify('geometry-complete');
}
