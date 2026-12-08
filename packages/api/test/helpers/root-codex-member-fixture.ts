import assert from 'node:assert/strict';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../src/domains/plugin/bundled-package-index.js';
import { createUnifiedSessionGrant } from '../../src/domains/plugin/declared/agent-adapter-native/unified-session-grant.js';
import { codexAdapter } from '../../src/domains/plugin/declared/agent-adapter-official-clients.js';
import type { PluginPackageProvenance } from '../../src/domains/plugin/host-inventory/types.js';
import { officialAgentArchiveFixture } from './official-agent-archive-fixture.js';

export function createRootCodexMemberFixture() {
  const bundled = BUNDLED_PACKAGE_ARCHIVES[codexAdapter.catalogId];
  assert.ok(bundled);
  const { admission, declaration } = officialAgentArchiveFixture(codexAdapter.pluginId, codexAdapter.contributionId);
  const officialSource = { ...admission.packageRecord.provenance, kind: 'catalog' as const };
  assert.equal(admission.instance.packageDigest, bundled.packageDigest);
  const state: {
    version: string;
    digest: string | undefined;
    provenance: PluginPackageProvenance;
    windowsProviderHosts: true | undefined;
  } = {
    version: bundled.version,
    digest: undefined,
    provenance: officialSource,
    windowsProviderHosts: true,
  };
  const packageRecord = { ...admission.packageRecord, packageState: 'installed' as const, provenance: officialSource };
  const lifetime = new AbortController();
  const official = createUnifiedSessionGrant({ admission: { ...admission, packageRecord }, entry: declaration });
  assert.ok(official);
  const registered = official.createProvider('codex', lifetime.signal, async () => {
    assert.fail('member resource reads do not launch a provider');
  });
  const sessionImplementations = new SessionImplementationRegistry();
  sessionImplementations.register(codexAdapter, () => ({
    ...registered,
    get windowsProviderHosts() {
      return state.windowsProviderHosts;
    },
    get contextIdentity() {
      return registered.contextIdentity;
    },
  }));

  return {
    bundled,
    officialSource,
    declaration,
    sessionImplementations,
    lifetime,
    state,
    async readCurrentAuthority(pluginId: string) {
      assert.equal(pluginId, codexAdapter.pluginId);
      const { digest, version, provenance } = state;
      if (!digest) return;
      return {
        instance: { ...admission.instance, packageDigest: digest, configReadiness: 'ready' },
        packageRecord: {
          ...packageRecord,
          version,
          manifest: { ...packageRecord.manifest, version },
          packageDigest: digest,
          provenance,
        },
      };
    },
  };
}
