import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterLaunchPlanSchema } from '../dist/index.js';

const detect = {
  id: 'detect',
  action: 'detect',
  executable: { source: 'path', command: 'codex' },
  args: ['--version'],
  cwd: 'privateHome',
  transport: 'stdio',
};

const catalog = {
  id: 'catalog',
  action: 'catalog',
  executable: {
    source: 'packageNode',
    command: 'dist/sdk-helper.mjs',
    nativeInput: {
      command: 'claude',
      nativePathEnvironment: ['CLAUDE_CONFIG_DIR'],
      catalogEnvironment: ['ANTHROPIC_MODEL'],
    },
  },
  args: ['catalog'],
  cwd: 'privateHome',
  transport: 'stdio',
};

function parse(plan) {
  return agentAdapterLaunchPlanSchema.safeParse(plan);
}

function rejects(plan, label) {
  assert.equal(parse(plan).success, false, label);
}

test('accepts literal stateless detect and catalog plans', () => {
  assert.equal(parse(detect).success, true, 'detect');
  assert.equal(parse(catalog).success, true, 'catalog');
  assert.equal(
    parse({ ...catalog, args: ['catalog', { input: 'model', flag: '--model' }] }).success,
    true,
    'catalog model flag',
  );
  assert.equal(parse({ ...catalog, cwd: 'workspace' }).success, true, 'catalog workspace cwd');
});

test('rejects stateful controls on read-only discovery plans', () => {
  rejects({ ...detect, credentialEnv: ['OPENAI_API_KEY'] }, 'credentialEnv');
  rejects({ ...detect, requiresNativeProfile: true }, 'requiresNativeProfile');
  rejects({ ...detect, frozenStdin: { input: 'prompt', jsonLine: '{"input":{{input}}}' } }, 'frozenStdin');
  rejects({ ...detect, privateCwd: '.profile' }, 'privateCwd');
  rejects({ ...detect, diagnosticOnly: true }, 'diagnosticOnly');
  rejects({ ...detect, cwd: 'workspace' }, 'detect workspace cwd');
  rejects({ ...catalog, credentialEnv: ['OPENAI_API_KEY'] }, 'catalog credentialEnv');
  rejects({ ...catalog, requiresNativeProfile: true }, 'catalog requiresNativeProfile');
  rejects({ ...catalog, frozenStdin: { input: 'prompt', jsonLine: '{"input":{{input}}}' } }, 'catalog frozenStdin');
  rejects({ ...catalog, cwd: 'workspace', privateCwd: '.profile' }, 'catalog privateCwd');
  rejects({ ...catalog, diagnosticOnly: true }, 'catalog diagnosticOnly');
});

test('rejects non-literal arguments outside the catalog model grant', () => {
  rejects({ ...detect, args: ['--version', { input: 'model', flag: '--model' }] }, 'detect model input');
  rejects({ ...detect, args: [{ input: 'sessionId' }] }, 'detect session input');
  rejects({ ...catalog, args: ['catalog', { input: 'model' }] }, 'catalog model without flag');
  rejects({ ...catalog, args: ['catalog', { input: 'sessionId', flag: '--session' }] }, 'catalog session input');
  rejects({ ...catalog, args: ['catalog', { input: 'model', flag: '--model', extra: true }] }, 'catalog extra key');
});

test('rejects stateful native helper inputs while allowing the discovery triplet', () => {
  rejects(
    {
      ...catalog,
      executable: {
        ...catalog.executable,
        nativeInput: { ...catalog.executable.nativeInput, nativeSettings: true },
      },
    },
    'nativeSettings',
  );
  rejects(
    {
      ...catalog,
      executable: {
        ...catalog.executable,
        nativeInput: { ...catalog.executable.nativeInput, mcpConfiguration: true },
      },
    },
    'mcpConfiguration',
  );
  rejects(
    {
      ...catalog,
      executable: {
        ...catalog.executable,
        nativeInput: {
          ...catalog.executable.nativeInput,
          historyAppend: { directory: 'history', suffix: '.jsonl' },
        },
      },
    },
    'historyAppend',
  );
  const undefinedExtra = {
    ...catalog,
    executable: {
      ...catalog.executable,
      nativeInput: { ...catalog.executable.nativeInput, mcpConfiguration: undefined },
    },
  };
  assert.equal(parse(undefinedExtra).success, true, 'undefined extra key is ignored');
});

test('does not constrain stateful session actions', () => {
  const openSession = {
    id: 'open',
    action: 'openSession',
    executable: { source: 'packageNode', command: 'src/helper.mjs' },
    args: ['--', { input: 'prompt' }],
    cwd: 'workspace',
    transport: 'stdio',
  };
  assert.equal(parse(openSession).success, true);
});
