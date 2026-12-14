import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openBundledAgentRuntime } from '../../scripts/helpers/registered-native-member.mjs';

export async function setupBundledOfficialAgentRuntime(
  t,
  pluginIds,
  { grantAgentAdapterNativeRuntime, resolveAgentAdapterV2Transport } = {},
) {
  const parent = await realpath(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'official-agent-worker-test-'));
  let opened;
  t.after(async () => {
    try {
      await opened?.close();
    } finally {
      assert.equal(dirname(projectRoot), parent);
      await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  opened = await openBundledAgentRuntime({
    projectRoot,
    pluginIds,
    signal: t.signal,
    grantAgentAdapterNativeRuntime,
    resolveAgentAdapterV2Transport,
  });
  const { manager, registry, runtime } = opened;
  const setEnabled = async (pluginId, enabled) => {
    const { plugin } = await manager.get(pluginId);
    await manager.setEnabled(pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
  };
  return { manager, registry, runtime, projectRoot, setEnabled };
}
