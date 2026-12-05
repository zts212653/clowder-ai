import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('official Claude CLI launch does not load the legacy Claude execution class', async (t) => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (/\/ClaudeAgentService\.[jt]s$/u.test(specifier)) throw new Error('Legacy Claude execution dependency');
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { grantAgentAdapterClaudePrint } = await import(
    '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js'
  );
  assert.equal(typeof grantAgentAdapterClaudePrint, 'function');
});
