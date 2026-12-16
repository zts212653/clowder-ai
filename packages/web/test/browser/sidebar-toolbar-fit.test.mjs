/**
 * #DEF-001: at the default 240px sidebar the filter bar has five controls. Before the fix the
 * right-most "locate current conversation" button sat 14.2px past the aside edge and clicks fell
 * through to the page behind it. This renders the real PDL stylesheets and tokens into Chromium so
 * the geometry, not just a CSS selector, stays guarded.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { parse } from 'yaml';

const ROOT = process.cwd();
const LOAD_ORDER = JSON.parse(readFileSync(join(ROOT, 'public/pdl/load-order.json'), 'utf8'));

function themeTokens() {
  const readTheme = (name) =>
    parse(readFileSync(join(ROOT, `public/pdl/themes/${name}/theme.yaml`), 'utf8')).pdl?.tokens?.base ?? {};
  return { ...readTheme('default'), ...readTheme('dsh-system') };
}

function pdlCss() {
  const styles = LOAD_ORDER.styles.map((path) => readFileSync(join(ROOT, 'public/pdl', path), 'utf8'));
  styles.push(
    readFileSync(join(ROOT, 'public/pdl/themes/dsh-system/components/dsh-system/sidebar.css'), 'utf8'),
  );
  return styles.join('\n');
}

function fixtureHtml() {
  const tokens = Object.entries(themeTokens())
    .filter(([name]) => name.startsWith('--'))
    .map(([name, value]) => `${name}:${value};`)
    .join('');
  const icon = '<svg class="ic" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"></svg>';
  return `<!doctype html><html><head><meta charset="utf-8"><style>:root{${tokens}}</style>
<style>${pdlCss()}</style>
<style>html,body{margin:0;height:100%;font-family:sans-serif}
.app{display:grid;grid-template-columns:56px 240px minmax(0,1fr);height:100%}.rail{width:56px}</style>
</head><body><div class="app"><nav class="rail"></nav>
<aside class="nav" style="width:240px;height:100%">
<div class="nav-head"><span class="nav-title">My Cafe</span></div>
<div class="nav-scroll scroll" id="cafe-nav-scroll"><div class="cafe-navbar">
<div class="cells cells-row" data-cells="nav.cafe.bar">
<span class="citem" data-ckey="group"><button type="button" class="cafe-drop" data-act="menu"><span class="cafe-ellip">分组 · 项目</span>${icon}</button></span>
<span class="citem" data-ckey="tag"><button type="button" class="btn btn-sm">${icon}标签</button></span>
<span class="cells-flex"></span>
<span class="citem" data-ckey="projOpen"><button type="button" class="btn btn-sm btn-icon" aria-label="展开全部项目">${icon}</button></span>
<span class="citem" data-ckey="projClose"><button type="button" class="btn btn-sm btn-icon" aria-label="折叠全部项目">${icon}</button></span>
<span class="citem" data-ckey="locate"><button type="button" class="btn btn-sm btn-icon" aria-label="定位当前对话">${icon}</button></span>
</div></div></div></aside><main></main></div></body></html>`;
}

test(
  'keeps all five sidebar filter controls inside the 240px aside at the measured viewports',
  { timeout: 60_000 },
  async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1278, height: 800 } });
      await page.setContent(fixtureHtml(), { waitUntil: 'load' });
      for (const viewport of [
        { width: 1278, height: 800 },
        { width: 1440, height: 900 },
      ]) {
        await page.setViewportSize(viewport);
        const result = await page.evaluate(() => {
          const aside = document.querySelector('aside.nav');
          const asideRight = aside.getBoundingClientRect().right;
          const scroller = document.querySelector('#cafe-nav-scroll');
          const row = document.querySelector('.cells.cells-row');
          return {
            asideRight,
            scrollOverflow: scroller.scrollWidth - scroller.clientWidth,
            buttons: [...row.querySelectorAll('.cafe-drop, .btn')].map((button) => {
              const rect = button.getBoundingClientRect();
              const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
              return {
                label: button.getAttribute('aria-label') || button.textContent.trim(),
                overRight: Number((rect.right - asideRight).toFixed(2)),
                width: rect.width,
                hit: hit === button || button.contains(hit),
              };
            }),
          };
        });
        assert.equal(result.buttons.length, 5, `five controls at ${viewport.width}px`);
        assert.ok(result.scrollOverflow <= 0, `sidebar must not scroll horizontally at ${viewport.width}px`);
        for (const button of result.buttons) {
          assert.ok(button.width > 0, `${button.label} is rendered`);
          assert.ok(button.overRight <= 0, `${button.label} stays inside the aside (overRight=${button.overRight})`);
          assert.ok(button.hit, `${button.label} is the topmost hit target`);
        }
        assert.deepEqual(
          result.buttons.map((button) => button.label),
          ['分组 · 项目', '标签', '展开全部项目', '折叠全部项目', '定位当前对话'],
        );
      }
    } finally {
      await browser.close();
    }
  },
);
