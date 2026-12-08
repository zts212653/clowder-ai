#!/usr/bin/env node
// Screenshot a preview page: node shot.mjs <path> <out.png> [--w 1440] [--h 900] [--mode dark] [--wait sel] [--delay ms] [--clip x,y,w,h]
// then any of --hover sel, --click sel, --press key, --type text, --eval js, run in the order written.
import { chromium } from 'playwright';

const [target, out] = process.argv.slice(2);
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const origin = option('origin', 'http://localhost:5192');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: Number(option('w', 1440)), height: Number(option('h', 900)) },
  deviceScaleFactor: Number(option('dpr', 1)),
  serviceWorkers: 'block',
  colorScheme: option('scheme', 'dark'),
});
const page = await context.newPage();
const mode = option('mode', '');
const lang = option('lang', '');
await page.addInitScript(
  ([mode, lang]) => {
    // An explicit mode is honoured: a theme's own first-use defaults are marked as already applied.
    if (mode && !localStorage.getItem('clowder-proto3:tweaks')) {
      localStorage.setItem('clowder-proto3:tweaks', JSON.stringify({ theme: mode }));
      localStorage.setItem('clowder-proto3:sidebar-group-mode', JSON.stringify('project'));
      localStorage.setItem('cat-cafe:sidebarWidth', '264');
    }
    if (lang) localStorage.setItem('clowder-proto3:lang', JSON.stringify(lang));
  },
  [mode, lang],
);
const errors = [];
page.on('pageerror', (error) => errors.push(error.stack?.split('\n').slice(0, 4).join('\n') ?? error.message));
page.on('console', (message) => {
  if (message.type() === 'error' && !/Failed to load resource|socket|ERR_|404/.test(message.text()))
    errors.push(message.text().slice(0, 300));
});
await page.goto(origin + target, { waitUntil: 'domcontentloaded', timeout: 240_000 });
await page.locator(option('wait', '#app > *')).first().waitFor({ timeout: 240_000 });
await page.waitForTimeout(Number(option('delay', 1500)));
// click / hover / eval / press run in the order they are written, so a hover can reveal what the next click needs.
for (let index = 2; index < process.argv.length; index += 1) {
  const step = process.argv[index].replace(/^--/, '');
  const value = process.argv[index + 1];
  if (step === 'click') await page.locator(value).first().click();
  else if (step === 'hover') await page.locator(value).first().hover();
  else if (step === 'press') await page.keyboard.press(value);
  else if (step === 'type') await page.keyboard.type(value);
  else if (step === 'eval') console.log(JSON.stringify(await page.evaluate(value)));
  else continue;
  await page.waitForTimeout(450);
}
const clip = option('clip', '');
await page.screenshot({
  path: out,
  ...(clip
    ? { clip: Object.fromEntries(clip.split(',').map((v, i) => [['x', 'y', 'width', 'height'][i], Number(v)])) }
    : {}),
});
if (errors.length) console.log(`ERRORS\n${[...new Set(errors)].slice(0, 12).join('\n')}`);
await browser.close();
