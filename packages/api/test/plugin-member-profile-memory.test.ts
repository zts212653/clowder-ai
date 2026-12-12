import assert from 'node:assert/strict';
import test from 'node:test';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import { createMemberProfileMemory } from '../src/domains/plugin/member-sessions/profile-memory.js';

function fixture() {
  const profiles = new Map([
    ['corpus:codex', '家里认可的共同生活事实。'],
    ['primer:codex', '我与主人的真实关系记忆。'],
    ['primer:opus', 'OTHER_CAT_PRIVATE_MEMORY'],
  ]);
  const scope = {
    pluginInstanceId: 'installed',
    packageDigest: 'package',
    ownerUserId: 'owner',
    catId: 'codex',
    assertCurrent: async () => {},
  };
  return {
    profiles,
    scope,
    port: createMemberProfileMemory(async (owner, layer, catId) => {
      assert.equal(owner, 'owner');
      const content = profiles.get(layer + ':' + catId);
      return content ? { content, revision: profileRevisionOf(content) } : null;
    }),
  };
}

test('approved references resolve the actual owner corpus and this member relationship snapshot', async () => {
  const f = fixture();
  const refs = await f.port.list(f.scope);
  assert.equal(refs.length, 2);
  assert.equal(JSON.stringify(refs).includes('PRIVATE_MEMORY'), false);
  assert.equal(JSON.stringify(refs).includes('text'), false);
  const corpus = await f.port.resolve(refs[0], f.scope);
  const own = await f.port.resolve(refs[1], f.scope);
  assert.equal(corpus.text, '家里认可的共同生活事实。');
  assert.equal(own.text, '我与主人的真实关系记忆。');
  assert.equal('path' in own, false);
});

test('a member reference cannot choose another relationship, file, owner URI, or stale revision', async () => {
  const f = fixture();
  const [ref] = await f.port.list(f.scope);
  for (const sourceRef of [
    '/etc/passwd',
    'file:///etc/passwd',
    'cat-cafe-profile://relationship/other/current',
    'cat-cafe-profile://corpus/foreign/current',
  ]) {
    await assert.rejects(() => f.port.resolve({ ...ref, sourceRef }, f.scope), /unsupported_member_memory/);
  }
  f.profiles.set('corpus:codex', '新版本。');
  await assert.rejects(() => f.port.resolve(ref, f.scope), /memory_changed/);
});

test('missing or oversized memory remains unavailable rather than falling back to home engineering context', async () => {
  const f = fixture();
  const [, ref] = await f.port.list(f.scope);
  f.profiles.delete('primer:codex');
  await assert.rejects(() => f.port.resolve(ref, f.scope), /memory_unavailable/);
  f.profiles.set('corpus:codex', 'x'.repeat(65537));
  await assert.rejects(() => f.port.list(f.scope), /memory_too_large/);
});
