import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUNDLED_PACKAGE_ARCHIVES } from '../src/domains/plugin/bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../src/domains/plugin/bundled-plugin-definitions.js';
import type { PluginRuntimeAdmission } from '../src/domains/plugin/carrier/runtime-carrier.js';
import {
  agentAdapterDeclaration,
  agentAdapterEntries,
} from '../src/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';
import {
  handlesVerifiedNativeControl,
  isVerifiedAgentArchive,
} from '../src/domains/plugin/declared/agent-adapter/verified-agent-archive.js';

test('native continuation accepts recorded official archives with the exact declared legacy contribution', () => {
  const fixtures = BUNDLED_AGENT_DEFINITIONS.flatMap(({ catalogId, manifest, producer }) =>
    agentAdapterEntries(agentAdapterDeclaration.parse(producer.adapterDeclaration)).flatMap((entry) =>
      'legacyRefs' in entry && entry.legacyRefs?.length
        ? [{ catalogId, manifest, producer, entry, oldRef: entry.legacyRefs[0] }]
        : [],
    ),
  );
  assert.ok(fixtures.length >= 3);
  for (const { catalogId, manifest, producer, entry, oldRef } of fixtures) {
    const { packageDigest } = BUNDLED_PACKAGE_ARCHIVES[catalogId];
    const packageRecord = {
      pluginId: manifest.pluginId,
      version: manifest.version,
      packageDigest,
      provenance: { kind: 'catalog', catalogId, packageName: producer.packageName },
    } as PluginRuntimeAdmission['packageRecord'];
    const instance = { pluginId: manifest.pluginId, packageDigest } as PluginRuntimeAdmission['instance'];
    const admission = { instance, packageRecord };
    assert.equal(isVerifiedAgentArchive(admission, entry, oldRef), true);
    if (entry.id === 'codex-app-server') {
      assert.equal(handlesVerifiedNativeControl(packageRecord, entry, 'status'), true);
      assert.equal(
        handlesVerifiedNativeControl({ ...packageRecord, provenance: { kind: 'local-archive' } }, entry, 'status'),
        false,
      );
    }
    assert.equal(isVerifiedAgentArchive(admission, entry, 'plugin:local.unrelated/fixture'), false);
    assert.equal(isVerifiedAgentArchive(admission, { ...entry, id: 'unrelated' }, oldRef), false);
    assert.equal(
      isVerifiedAgentArchive(
        { instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-archive' } } },
        entry,
        oldRef,
      ),
      false,
    );
    const differentDigest = 'different-archive';
    assert.equal(
      isVerifiedAgentArchive(
        {
          instance: { ...instance, packageDigest: differentDigest },
          packageRecord: { ...packageRecord, packageDigest: differentDigest },
        },
        entry,
        oldRef,
      ),
      false,
    );
  }
});
