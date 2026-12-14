import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import {
  applyUsageEvidenceToInvocationSnapshot,
  resolveInvocationCapacitySnapshot,
} from '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js';
import { resolveManagedSessionPolicySnapshot } from '../dist/domains/cats/services/agents/invocation/session-policy-snapshot.js';

test('the real invocation snapshot binds observed capacity without claiming a provider configuration or native report', () => {
  const catId = 'test-f325-observed-capacity';
  const savedConfigs = catRegistry.getAllConfigs();
  catRegistry.register(catId, {
    id: catId,
    name: 'fixture',
    displayName: 'fixture',
    mentionPatterns: [],
    clientId: 'google',
    defaultModel: 'gemini-4-carbon-high',
    mcpSupport: false,
    avatar: '/fixture.svg',
    color: { primary: '#123456', secondary: '#ffffff' },
  });
  try {
    const service = {
      catId,
      contextCapability: () => ({
        provider: 'google',
        carrier: 'agy_stream_json',
        usageTelemetry: 'available',
        authoritativeUsage: true,
        reportsRuntimeWindow: false,
        nativeWindowControl: false,
        nativeCompressionControl: false,
        observesCompression: true,
      }),
    };
    const before = resolveInvocationCapacitySnapshot({ catId, service });
    assert.equal(before.capacity.actionable, false);
    const observedWindow = {
      provider: 'google',
      carrier: 'agy_stream_json',
      model: before.model,
      cliVersion: '1.5.9',
      scopeId: 'a'.repeat(64),
      windowTokens: 511499,
      observedAt: Date.now(),
      evidenceRef: 'agy_native_checkpoint:fixture:1',
    };
    const after = applyUsageEvidenceToInvocationSnapshot({
      snapshot: before,
      catId,
      capability: service.contextCapability(),
      observedWindow,
    });
    assert.equal(after.capacity.source, 'observed');
    assert.equal(after.capacity.windowTokens, 511499);
    assert.equal(after.capacity.inputCeilingTokens, 495499);
    assert.equal(after.capacity.actionable, true);
    assert.equal(after.binding.source, 'observed');
    assert.equal(after.nativeWindowTokens, null);
    assert.equal(after.capability.reportsRuntimeWindow, false);
    assert.equal(
      applyUsageEvidenceToInvocationSnapshot({
        snapshot: { ...before, model: undefined },
        catId,
        capability: service.contextCapability(),
        observedWindow: { ...observedWindow, model: undefined },
      }).capacity.actionable,
      false,
    );
    const policy = resolveManagedSessionPolicySnapshot({
      catId,
      evidence: { capacitySnapshot: after, authoritativeUsage: true, sessionRotation: true, continuityBootstrap: true },
      base: {
        config: { strategy: 'handoff' },
        source: 'default',
        revision: 0,
        changedAt: 0,
        execution: { status: 'unavailable', missingCapabilities: [] },
      },
    });
    assert.equal(policy.execution.status, 'active');
    const manual = {
      ...before,
      memberWindowTokens: 200000,
      capacity: {
        ...before.capacity,
        source: 'manual',
        windowTokens: 200000,
        inputCeilingTokens: 184000,
        actionable: true,
      },
    };
    const capped = applyUsageEvidenceToInvocationSnapshot({
      snapshot: manual,
      catId,
      capability: service.contextCapability(),
      observedWindow,
    });
    assert.equal(capped.capacity.windowTokens, 200000, 'operator caps still constrain observed ceilings');
    const catalog = {
      ...before,
      capacity: { ...before.capacity, source: 'catalog', windowTokens: 400000, inputCeilingTokens: 384000 },
    };
    assert.equal(
      applyUsageEvidenceToInvocationSnapshot({
        snapshot: catalog,
        catId,
        capability: service.contextCapability(),
        observedWindow,
      }).capacity.windowTokens,
      400000,
    );
    for (const bad of [
      { ...observedWindow, model: 'another-model' },
      { ...observedWindow, windowTokens: Infinity },
      { ...observedWindow, windowTokens: -1 },
      { ...observedWindow, evidenceRef: '' },
    ]) {
      assert.equal(
        applyUsageEvidenceToInvocationSnapshot({
          snapshot: before,
          catId,
          capability: service.contextCapability(),
          observedWindow: bad,
        }).capacity.actionable,
        false,
      );
    }
  } finally {
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedConfigs)) catRegistry.register(id, config);
  }
});
