import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNativeRealtimeCompanionDeployment } from '../dist/domains/concierge/live/companion/live-realtime-feature.js';

test('the F306 Realtime route keeps its deployment admission', () => {
  assert.equal(isNativeRealtimeCompanionDeployment('alpha'), true);
  assert.equal(isNativeRealtimeCompanionDeployment('production'), false);
  assert.equal(isNativeRealtimeCompanionDeployment(undefined), false);
});
