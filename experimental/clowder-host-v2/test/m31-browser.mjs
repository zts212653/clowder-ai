import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { url } from './m31-harness.mjs';
import { browserEnvironment } from './m32-browser-env.mjs';
import { realpathSync } from 'node:fs';
export async function browserRun(run,width=1100,height=740,env=browserEnvironment(process.env.TEMP)) {
  const chrome=await chromium.launch({executablePath:process.env.SPIKE_CHROME||join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),headless:true,env,
    downloadsPath:process.env.TEMP,args:['--enable-automation','--disable-component-update','--disable-sync','--disable-background-networking','--disable-breakpad','--disable-crash-reporter',
      '--no-proxy-server','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const cdp=await chrome.newBrowserCDPSession();
  const pid=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser').id;
  const dir=(await cdp.send('Browser.getBrowserCommandLine')).arguments.find(s=>s.startsWith('--user-data-dir=')).slice(16);
  assert.ok(realpathSync(dir).startsWith(realpathSync('.tmp')+'\\'));
  run.record({kind:'chrome',pid,profileVerified:true});
  const context=await chrome.newContext({acceptDownloads:true,viewport:{width,height},locale:'zh-CN',colorScheme:'light',
    serviceWorkers:'block'});
  const external=[],errors=[],bad=[],requests=[],screens=[];
  await context.route(uri=>['http:', 'https:'].includes(uri.protocol) && uri.origin!==url, route=>{
    external.push(route.request().url());
    return route.abort('internetdisconnected');
  });
  const page=await context.newPage();
  page.setDefaultTimeout(16000);
  page.setDefaultNavigationTimeout(180000);
  page.on('pageerror',error=>{errors.push(error.message);console.error(error.message)});
  page.on('console',message=>{
    if(message.type()==='error' && !message.text().includes('Failed to load resource')) {
      errors.push(message.text().slice(0,200));
      console.error('page error',message.text().slice(0,200));
    }
  });
  page.on('request',request=>requests.push(new URL(request.url()).pathname));
  page.on('response',response=>{
    if(!response.ok()) bad.push([response.status(),new URL(response.url()).pathname]);
  });
  async function shot(name){
    screens.push(name+'.png');
    await page.screenshot({path:join(run.out,screens.at(-1)),animations:'disabled',timeout:18000});
  }
  async function ready(reload=false) {
    const begin=Date.now();
    if(reload) await page.reload({waitUntil:'domcontentloaded'});
    else await page.goto(url,{waitUntil:'domcontentloaded'});
    await page.locator('#app:not([hidden]), #loading a:not([hidden])').first().waitFor();
    assert.ok(await page.locator('#app').isVisible(),await page.locator('#loading').innerText());
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForFunction(()=>document.querySelector('#connection')?.classList.contains('online'));
    run.record({kind:'navigation',reload,ms:Date.now()-begin,requests:requests.length});
  }
  return {page,context,chrome,shot,ready,report:{pid,errors,bad,external,requests,screens}};
}
