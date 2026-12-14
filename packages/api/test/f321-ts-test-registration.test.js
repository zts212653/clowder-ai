import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('canonical API test command includes the Memory Page TypeScript route suites', () => {
  assert.match(packageJson.scripts.test, /&& pnpm run test:f321(?:\s|$)/);
  const command = packageJson.scripts['test:f321'].split(' ');
  assert.ok(command.includes('tsx'));
  for (const suite of ['test/memory-page-read.test.ts', 'test/memory-search.test.ts']) {
    assert.ok(command.includes(suite), suite);
    assert.ok(existsSync(new URL('../' + suite, import.meta.url)), suite);
  }
});
