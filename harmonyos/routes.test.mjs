import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

const source = readFileSync(new URL('./entry/src/main/ets/Routes.ets', import.meta.url), 'utf8');
const js = stripTypeScriptTypes(source);
const { HOME, isHome, assetPath, mimeType } = await import('data:text/javascript,' + encodeURIComponent(js));

// Exercise the real message handler without launching a browser or picker.
function phoneFixture() {
  const messages = [], links = [], picks = [];
  const classes = ['DocumentSave', 'Phone'].map(name => stripTypeScriptTypes(
    readFileSync(new URL('./entry/src/main/ets/' + name + '.ets', import.meta.url), 'utf8')
      .replace(/^import .*;$/gm, '').replace(/^export /gm, '')
  ));
  const Phone = Function('isHome', 'HOME', 'picker', classes.join('\n') + '\nreturn Phone;')(isHome, HOME, {
    DocumentViewPicker: class { async save(opts) { picks.push(opts.newFileNames[0]); return []; } },
  });
  const phone = new Phone();
  const port = { postMessageEvent: msg => messages.push(msg) };
  const ctx = { openLink: async url => links.push(url) };
  phone.port = port;
  const send = msg => phone.handle(msg, ctx, port, { getUrl: () => HOME });
  return { Phone, send, messages, links, picks };
}

test('open keeps legacy query bytes and only checks userinfo inside the authority', async () => {
  const { send, messages, links } = phoneFixture();
  const ok = ['https://example.test/search?q=100%', 'https://example.test/?q=%D6%D0%CE%C4',
    'https://example.test?email=a@b.test', 'https://example.test#a@b'];
  for (const url of ok) await send('open:' + url);
  assert.deepEqual(links, ok);
  assert.deepEqual(messages, []);
  for (const url of ['https://user@example.test', 'https://clowder.localhost./', 'https://%63lowder.localhost/',
    'https://example.test/?q=%D6%0a', 'https://example.test/?%70air%3Dsecret%', 'https://example.test/%C2%85%']) {
    await send('open:' + url);
    assert.equal(messages.pop(), 'open-error', url);
  }
  assert.deepEqual(links, ok);
});

test('leaving during a save cancels the transfer before the picker and releases its slot', async () => {
  const { Phone, send, messages, picks } = phoneFixture();
  await send('save:2:first.html');
  await send(new ArrayBuffer(1));
  Phone.background = true;
  await send(new ArrayBuffer(1));
  assert.deepEqual(picks, []);
  assert.deepEqual(messages, ['pull', 'pull', 'save-error']);
  Phone.background = false;
  await send('save:1:second.html');
  await send(new ArrayBuffer(1));
  assert.deepEqual(picks, ['second.html']);
  assert.equal(messages.at(-1), 'cancel-save');
});

test('only the app document may open in the main frame', () => {
  assert.equal(HOME, 'https://clowder.localhost/');
  assert.ok(isHome(HOME));
  assert.ok(isHome(HOME + '#topic'));
  for (const url of ['https://clowder.localhost.other/', 'file:///tmp/x', 'javascript:void(0)',
    'https://clowder.localhost@other/', HOME + 'assets/script.js', HOME + '?url=other']) {
    assert.equal(isHome(url), false);
  }
});

test('rawfile paths stay under the virtual origin', () => {
  assert.equal(assetPath(HOME), 'index.html');
  assert.equal(assetPath(HOME + 'api/v1/health?ts=1'), 'api/v1/health');
  assert.equal(assetPath(HOME + 'assets/app.js#x'), 'assets/app.js');
  assert.equal(assetPath('https://other.test/app.js'), '');
  for (const path of ['../x.js', 'assets/./x.js', '//x.js', '%2e%2e/x', 'x%2fy', 'x\\y', 'x\0y']) {
    assert.equal(assetPath(HOME + path), '');
  }
  assert.equal(mimeType('assets/done.wav'), 'audio/wav');
  assert.equal(mimeType('unexpected.exe'), '');
});

if (process.env.CLOWDER_WEB_DIST) {
  test('every Vite asset has a safe path and a MIME type', () => {
    const paths = readdirSync(process.env.CLOWDER_WEB_DIST, { recursive: true, withFileTypes: true });
    const files = paths.filter(item => item.isFile());
    assert.ok(files.some(item => item.name === 'index.html'));
    for (const item of files) {
      const path = item.parentPath.slice(process.env.CLOWDER_WEB_DIST.length + 1).replaceAll('\\', '/');
      const file = path ? path + '/' + item.name : item.name;
      assert.equal(assetPath(HOME + file), file);
      assert.ok(mimeType(file), file);
    }
  });
}
