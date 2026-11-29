import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateHostPluginManifest } from '../src/domains/plugin/desktop-window-runtime/presentation-manifest.js';
import {
  PUBLISHED_COMPANION_PRESENTATION,
  resolveCompanionArchiveContract,
} from '../src/domains/plugin/desktop-window-runtime/published-companion-v2.js';
import { DEFAULT_PLUGIN_CONTRACT_RUNTIME } from '../src/domains/plugin/host-inventory/contract-policy.js';
import { desktopWindowManifest } from './f317-window.fixture.js';

test('the new manifest reader admits only the delivered companion bridge without expanding generic grants', () => {
  const legacy = desktopWindowManifest(undefined, '1.3.0');
  const published = {
    ...legacy,
    pluginId: 'official.companion',
    version: '0.1.0-alpha.24',
    contributions: legacy.contributions?.map((c) => ({ ...c, bridgeVersion: '1.4.0' })),
  };
  const accepted = DEFAULT_PLUGIN_CONTRACT_RUNTIME.validateManifest(published);
  assert.equal(accepted.valid, true);
  if (accepted.valid)
    assert.deepEqual(accepted.manifest, published, 'manifest bytes are never rewritten to a legacy bridge');
  assert.equal(validateHostPluginManifest(legacy).valid, true);
  // Manifest validation is schema compatibility only (the generic contract reads every bridge literal through
  // 1.8.0, as f317-published-letter-admission pins for 1.6.0). Release authenticity is the exact archive
  // coordinate, so a foreign id, version or digest is fenced there, not by the bridge literal.
  const archive = { pluginId: 'official.companion', ...PUBLISHED_COMPANION_PRESENTATION };
  assert.ok(resolveCompanionArchiveContract(archive));
  for (const foreignArchive of [
    { ...archive, pluginId: 'dev.other' },
    { ...archive, version: '0.1.0-alpha.25' },
    { ...archive, packageDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}` },
  ])
    assert.equal(resolveCompanionArchiveContract(foreignArchive), undefined);
  // The literals the Host's structural type cannot represent stay pinned to their exact companion release:
  // a foreign id or version cannot borrow them through schema compatibility.
  const pinned = {
    ...published,
    contributions: published.contributions?.map((c) => ({ ...c, bridgeVersion: '1.8.0' })),
  };
  for (const foreign of [
    { ...pinned, pluginId: 'dev.other' },
    { ...pinned, version: '0.1.0-alpha.25' },
    { ...pinned, version: '0.1.0-alpha.23' },
  ])
    assert.equal(validateHostPluginManifest(foreign).valid, false);
});
