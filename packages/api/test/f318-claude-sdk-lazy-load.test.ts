import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('importing the Host SDK transport, catalog and history does not load the unused SDK runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-lazy-import-'));
  const entry = new URL(
    '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.ts',
    import.meta.url,
  ).href;
  const catalog = new URL('../src/routes/runtime-catalog-probe.ts', import.meta.url).href;
  const history = new URL('../src/domains/cats/services/session/import/LocalSessionInspection.ts', import.meta.url)
    .href;
  const script = `
    import { registerHooks } from 'node:module';
    const hooks = registerHooks({load(url, context, next) {
      if (url.includes('/@anthropic-ai/claude-agent-sdk/')) throw new Error('SDK eagerly loaded before an SDK invocation');
      return next(url, context);
    }});
    try {
      const {createClaudeSdkTransport} = await import(${JSON.stringify(entry)});
      await import(${JSON.stringify(catalog)});
      await import(${JSON.stringify(history)});
      if (typeof createClaudeSdkTransport() !== 'function') throw new Error('Host SDK registration unavailable');
      console.log('unused-sdk-not-loaded');
    } finally { hooks.deregister(); }
  `;
  try {
    const runner = join(root, 'probe.mjs');
    writeFileSync(runner, script);
    const child = spawnSync(process.execPath, ['--import', 'tsx', runner], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        APPDATA: root,
        LOCALAPPDATA: root,
        CAT_CAFE_DATA_DIR: root,
        CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
      },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /unused-sdk-not-loaded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
