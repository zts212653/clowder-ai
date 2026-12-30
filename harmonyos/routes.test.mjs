import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

const source = readFileSync(new URL('./entry/src/main/ets/Routes.ets', import.meta.url), 'utf8');
const js = stripTypeScriptTypes(source);
const { HOME, isHome, assetPath, mimeType } = await import('data:text/javascript,' + encodeURIComponent(js));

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
