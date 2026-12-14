import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentAdapterEntries,
  agentAdapterSessionIdPatternSchema,
  matchesAgentAdapterSessionId,
  parseAgentAdapterDeclaration,
  parseAgentAdapterV1Declaration,
} from '@clowder-ai/agent-contract';

const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
const uuid = 'ABCDEF12-3456-7890-abcd-ef1234567890';
const uuidSource = '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';

test('public V2 declaration and the historical V1 reader preserve contribution identities', () => {
  const v1 = { protocolVersion: 1, id: 'fixture', operations };
  assert.deepEqual(parseAgentAdapterV1Declaration(v1).data, v1);
  assert.equal(parseAgentAdapterDeclaration(v1).success, false);

  const plan = {
    id: 'start',
    action: 'startTurn',
    executable: { source: 'path', command: 'fixture' },
    args: [{ input: 'resumeSessionId' }],
    cwd: 'workspace',
    transport: 'stdio',
  };
  const entry = {
    id: 'fixture',
    clientId: 'third-party',
    carriers: ['cli'],
    operations,
    applies: { prompt: 'restart', tools: 'restart', model: 'live', options: 'live' },
    capabilities: { interaction: true },
    sessionIdPattern: '^ses_[A-Za-z0-9]{1,196}$',
    legacyRefs: ['plugin:local.fixture-old/cli'],
    launchPlan: [plan],
  };
  const v2 = { protocolVersion: 2, adapters: [entry] };
  const parsed = parseAgentAdapterDeclaration(v2);
  assert.equal(parsed.success, true);
  assert.deepEqual(agentAdapterEntries(parsed.data), [entry]);
  assert.equal(parseAgentAdapterV1Declaration(v2).success, false);

  for (const launchPlan of [
    [plan, plan],
    [{ ...plan, executable: { source: 'package', command: '../fixture' } }],
    [{ ...plan, args: [{ input: 'arbitraryFile' }] }],
  ]) {
    assert.equal(parseAgentAdapterDeclaration({ ...v2, adapters: [{ ...entry, launchPlan }] }).success, false);
  }
});

test('declared session ID patterns match UUIDs, prefixed UUIDs, and opaque IDs', () => {
  for (const [source, value] of [
    ['^' + uuidSource + '$', uuid],
    ['^[sS][eE][sS][sS][iI][oO][nN]_' + uuidSource + '$', 'SESSION_' + uuid],
    ['^ses_[A-Za-z0-9]{1,196}$', 'ses_a1b2C3'],
    ['^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$', 'AGY-session_123'],
  ]) {
    const pattern = agentAdapterSessionIdPatternSchema.parse(source);
    assert.equal(matchesAgentAdapterSessionId(pattern, value), true, source);
    assert.equal(matchesAgentAdapterSessionId(pattern, value + '\\n'), false, source);
    assert.equal(matchesAgentAdapterSessionId(pattern, '../' + value), false, source);
  }

  const prefix = agentAdapterSessionIdPatternSchema.parse('^ses_[A-Za-z0-9]{1,196}$');
  assert.equal(matchesAgentAdapterSessionId(prefix, 'SES_a1b2C3'), false);
  assert.equal(matchesAgentAdapterSessionId(prefix, 'ses_' + 'a'.repeat(197)), false);
});

test('manifest regex patterns cannot opt into variable-width matching between segments or arbitrary regex constructs', () => {
  for (const pattern of [
    'unanchored',
    '^.*$',
    '^(foo|bar)$',
    '^a+$',
    '^a{1,6}b$',
    '^[a-z]{1,10}[a-z]{1,10}$',
    '^[z-a]{1,4}$',
    '^[a-z]{4,1}$',
    '^foo$\\n',
  ]) {
    assert.equal(agentAdapterSessionIdPatternSchema.safeParse(pattern).success, false, pattern);
  }
});
