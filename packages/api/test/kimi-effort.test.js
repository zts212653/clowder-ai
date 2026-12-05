import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureMemberExecutionPreferences } from '../dist/domains/cats/services/agents/providers/member-execution-preferences.js';
import { resolveKimiEffortLevel } from '../dist/domains/plugin/declared/agent-adapter-native/kimi/kimi-effort.js';

test('declared Kimi tiers reject an invalid saved preference and leave an inherited native default alone', () => {
  const preferences = captureMemberExecutionPreferences(
    'fixture',
    { clientId: 'kimi', cli: { effort: 'xhigh' } },
    'native/k3.1',
  );
  assert.throws(
    () => resolveKimiEffortLevel('fixture', 'native/k3.1', undefined, preferences, ['low', 'high', 'max']),
    /kimi_effort_unsupported:xhigh/,
  );
  assert.equal(
    resolveKimiEffortLevel('fixture', 'native/k3.1', undefined, { configurationSource: 'native_tool' }, [
      'low',
      'high',
      'max',
    ]),
    undefined,
  );
  assert.equal(resolveKimiEffortLevel('fixture', 'native/k3.1', undefined, preferences, null), null);
  assert.equal(resolveKimiEffortLevel('fixture', 'native/k3.1', undefined, undefined, ['low', 'medium']), undefined);
});
