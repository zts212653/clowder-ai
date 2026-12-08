import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNativeRealtimeCompanionDeployment } from '../dist/domains/cats/services/agents/providers/CodexRealtimeFeatureConfig.js';

test('the F306 Realtime route keeps its deployment admission', () => {
  assert.equal(isNativeRealtimeCompanionDeployment('alpha'), true);
  assert.equal(isNativeRealtimeCompanionDeployment('production'), false);
  assert.equal(isNativeRealtimeCompanionDeployment(undefined), false);
});
