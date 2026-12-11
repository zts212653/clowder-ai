import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  agyNativeMemberSettingsSchema,
  resolveAgyNativeMemberPatch,
} from '../../dist/config/agy-native-member-settings.js';

test('official AGY ACP settings persist the isolated profile and require matching carrier', () => {
  const profile = {
    carrier: 'acp',
    enabled: true,
    profileId: 'argon',
    model: 'gemini-4-argon-high',
    autoApprove: true,
    trustedWorkspaces: [],
  };
  assert.equal(agyNativeMemberSettingsSchema.safeParse(profile).success, true);
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-settings-'));
  try {
    const input = {
      projectRoot: root,
      requested: profile,
      clientId: 'google',
      acp: { command: 'agy_acp_server.par' },
      carrier: 'acp',
      model: profile.model,
    };
    assert.deepEqual(resolveAgyNativeMemberPatch(input), profile);
    assert.throws(() => resolveAgyNativeMemberPatch({ ...input, acp: undefined, carrier: 'cli' }), /ACP|carrier/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
