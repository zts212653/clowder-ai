import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import test from 'node:test';
import { parse } from 'yaml';
import { themeChoice } from '../src/web/bindings.js';

const web = path => readFileSync(new URL('../src/web/' + path, import.meta.url), 'utf8');

test('load-order is a self-contained classic script set with no duplicate or missing resources', () => {
  const { scripts, styles } = JSON.parse(web('pdl/load-order.json'));
  const declarations = [...scripts, ...styles];
  assert.equal(new Set(declarations).size, declarations.length);
  assert.deepEqual([scripts.length, styles.length], [38, 27]);
  assert.equal(scripts[0], 'engine/i18n.js');
  for (const path of declarations) {
    assert.match(path, /^(engine|platform|library)\/(css\/)?[\w-]+\.(js|css)$/);
    const source = web('pdl/' + path);
    assert.ok(source.length);
    if (path.endsWith('.js')) new Script(source, { filename: path });
  }
  for (const file of ['app.js', 'room.js', 'bindings.js', 'index.html']) {
    assert.doesNotMatch(web(file), /pdl-app|src\/pdl|https?:\/\//);
  }
});

test('the shipped sys:1 supplies the app start views, tokens, mounted slots and local translations', () => {
  const base = 'pdl/themes/default/';
  const { id, pdl } = parse(web(base + 'theme.yaml'));
  assert.equal(id, 'default');
  assert.equal(pdl.sysThemes[0].id, 'sys:1');
  assert.notEqual(pdl.tokens.base['--bg-page'], pdl.tokens.dark['--bg-page']);
  for (const id of ['rail.mark', 'rail.bottom', 'panel.tools', 'chat.composer.tools']) assert.ok(pdl.slots[id]);
  assert.ok(pdl.slots['rail.bottom'].kids.some(item => item.id === 'inbox'));
  for (const view of ['cafe.home', 'chat.welcome']) {
    assert.ok(pdl.views[view].blocks.some(node => node.blocks?.some(block => block.type === 'head')));
  }
  for (const lang of ['zh', 'en']) {
    assert.ok(JSON.parse(web(base + 'i18n/' + lang + '/common.json')).common.send);
    assert.ok(JSON.parse(web(base + 'i18n/' + lang + '/chat.json')).chatWelcome.title);
  }
});

test('theme selection rejects retired references and malformed custom documents before engine initialization', () => {
  const raw = JSON.stringify({ active: 'pkg:v2', customs: [{ id: 'paper', name: 'My theme' }] });
  assert.equal(themeChoice(null).doc.active, 'sys:1');
  assert.equal(themeChoice('{"active":"sys:1"}').doc.active, 'sys:1');
  const alias = { id: 'pkg:v2', name: 'Personal', full: {}, base: { v: 4, slots: {}, views: {} } };
  assert.throws(() => themeChoice(JSON.stringify({ active: alias.id, customs: [alias] })), /Retired theme reference/);
  for (const bad of [raw, '{', '{"active":"paper","customs":[{"id":"paper"}]}']) {
    assert.throws(() => themeChoice(bad));
  }
});
