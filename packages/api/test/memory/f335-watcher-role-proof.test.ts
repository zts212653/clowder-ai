import assert from 'node:assert/strict';
import test from 'node:test';
import { textDigest } from '../../src/infrastructure/harness-eval/watcher-offline/protocol.js';
import {
  watcherDeveloperInstructionsDigest,
  watcherRenderedRoleDigest,
} from '../../src/infrastructure/harness-eval/watcher-offline/role-proof.js';

test('rendered role and actual developer argument are bound independently of the pre-render digest', () => {
  const role = 'private frozen role\n',
    actual = role + '\ncommon provider appendix';
  assert.equal(watcherRenderedRoleDigest(role, role), textDigest(role));
  assert.throws(() => watcherRenderedRoleDigest(role, role + 'unreviewed compiler output'), /rendered_role_mismatch/);
  assert.equal(
    watcherDeveloperInstructionsDigest(['--config', `developer_instructions=${JSON.stringify(actual)}`], role),
    textDigest(actual),
  );
  assert.throws(() => watcherDeveloperInstructionsDigest([], role), /argument_unobserved/);
  assert.throws(
    () => watcherDeveloperInstructionsDigest([`developer_instructions=${JSON.stringify('changed role')}`], role),
    /argument_mismatch/,
  );
});
