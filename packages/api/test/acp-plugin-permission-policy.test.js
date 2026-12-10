import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredAcpMemberForAdmission } from './helpers/configured-acp-member.js';

test('changing an explicit ACP plugin permission policy invalidates the current member', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'acp-policy-identity-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const input = {
    projectRoot,
    config: { id: 'fixture', clientId: 'acp', configurationSource: 'native_tool', defaultModel: '' },
    model: '',
    acpConfig: {
      command: process.execPath,
      startupArgs: [],
      bootstrapRoot: join(projectRoot, 'bootstrap'),
      permissionPolicy: 'deny',
    },
  };
  const member = configuredAcpMemberForAdmission(t, input);
  assert.equal(member.matches(input), true);
  assert.equal(member.matches({ ...input, acpConfig: { ...input.acpConfig, permissionPolicy: 'auto_allow' } }), false);
});
