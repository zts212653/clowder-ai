import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCodexImportedHistory } from '../../../src/domains/cats/services/agents/invocation/host-execution-boundary.js';
import { isOpenCodeRunJsonExecution } from '../../../src/domains/cats/services/agents/invocation/invoke-single-cat.js';
import {
  claudeAdapter,
  claudeAdapterRef,
  claudeV2CatalogRef,
  codexAdapterRef,
  matchesRuntimeOfficialAgentCarrier,
  officialAgentBindings,
  openCodeAdapterRef,
  openCodeRunJsonAdapterRef,
  resolveTrustedExecutionCarrier,
} from '../../../src/domains/plugin/declared/agent-adapter-official-clients.js';
import {
  isCodexAppServerHistoryImport,
  resolveCodexV2F322Gateway,
} from '../../../src/routes/agent-adapters/legacy-native-history-import.js';

const legacyOpenCodeRunJson = 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json';
const legacyCodexAppServer = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
const legacyClaudeSdk = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';
const oldOfficialClaudeSdk = 'plugin:official.agent-claude-code/claude-sdk';
const oldOfficialCodexAppServer = 'plugin:official.agent-codex/codex-app-server';
const thirdParty = 'plugin:third-party/agent';

const hasLegacy = (ref: string) => officialAgentBindings.metadata(ref) !== undefined;

test('OpenCode run-json matches canonical or legacy official identity only with the trusted CLI carrier', () => {
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeAdapterRef, openCodeAdapterRef, 'cli', 'cli'), true);
  assert.equal(matchesRuntimeOfficialAgentCarrier(legacyOpenCodeRunJson, openCodeAdapterRef, 'cli', 'cli'), true);
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeAdapterRef, openCodeAdapterRef, 'acp', 'cli'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(legacyOpenCodeRunJson, openCodeAdapterRef, 'acp', 'cli'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeAdapterRef, openCodeAdapterRef, undefined, 'cli'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeAdapterRef, openCodeAdapterRef, 'cli', 'acp'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(thirdParty, openCodeAdapterRef, 'cli', 'cli'), false);
  assert.equal(
    matchesRuntimeOfficialAgentCarrier(openCodeRunJsonAdapterRef, openCodeAdapterRef, 'cli', 'cli'),
    hasLegacy(openCodeRunJsonAdapterRef),
  );
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeRunJsonAdapterRef, openCodeAdapterRef, 'acp', 'cli'), false);
});

test('Codex app_server carrier is distinct from CLI and legacy aliases resolve to the same contribution', () => {
  assert.equal(matchesRuntimeOfficialAgentCarrier(codexAdapterRef, codexAdapterRef, 'app_server', 'app_server'), true);
  assert.equal(matchesRuntimeOfficialAgentCarrier(codexAdapterRef, codexAdapterRef, 'cli', 'app_server'), false);
  assert.equal(
    matchesRuntimeOfficialAgentCarrier(legacyCodexAppServer, codexAdapterRef, 'app_server', 'app_server'),
    true,
  );
  assert.equal(
    matchesRuntimeOfficialAgentCarrier(oldOfficialCodexAppServer, codexAdapterRef, 'app_server', 'app_server'),
    hasLegacy(oldOfficialCodexAppServer),
  );
  assert.equal(
    matchesRuntimeOfficialAgentCarrier(oldOfficialCodexAppServer, codexAdapterRef, 'cli', 'app_server'),
    false,
  );
  assert.equal(matchesRuntimeOfficialAgentCarrier(legacyCodexAppServer, codexAdapterRef, 'cli', 'app_server'), false);
});

test('Claude catalog ref uses the canonical consolidated contribution without trusting arbitrary refs', () => {
  assert.deepEqual(claudeV2CatalogRef, {
    pluginId: claudeAdapter.pluginId,
    contributionId: claudeAdapter.contributionId,
  });
  assert.equal(officialAgentBindings.metadata(claudeV2CatalogRef)?.ref.contributionId, 'claude-code');
  assert.equal(matchesRuntimeOfficialAgentCarrier(claudeAdapterRef, claudeAdapterRef, 'sdk', 'sdk'), true);
  assert.equal(matchesRuntimeOfficialAgentCarrier(claudeAdapterRef, claudeAdapterRef, 'cli', 'sdk'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(legacyClaudeSdk, claudeAdapterRef, 'sdk', 'sdk'), true);
  assert.equal(matchesRuntimeOfficialAgentCarrier(legacyClaudeSdk, claudeAdapterRef, 'cli', 'sdk'), false);
  assert.equal(
    matchesRuntimeOfficialAgentCarrier(oldOfficialClaudeSdk, claudeAdapterRef, 'sdk', 'sdk'),
    hasLegacy(oldOfficialClaudeSdk),
  );
});

test('a raw arbitrary string is never trusted as an official provider or carrier', () => {
  assert.equal(matchesRuntimeOfficialAgentCarrier(thirdParty, thirdParty, 'cli', 'cli'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(thirdParty, thirdParty, 'app_server', 'app_server'), false);
  assert.equal(matchesRuntimeOfficialAgentCarrier(openCodeAdapterRef, thirdParty, 'cli', 'cli'), false);
});

test('trusted execution carrier resolution fails closed on missing or conflicting declared sources', () => {
  const appServer = { executionPreferences: { carrier: 'app_server' }, catConfig: { carrier: 'app_server' } };
  assert.deepEqual(resolveTrustedExecutionCarrier(appServer), { ok: true, carrier: 'app_server' });
  assert.deepEqual(resolveTrustedExecutionCarrier({ ...appServer, boundary: { carrier: 'app_server' } }), {
    ok: true,
    carrier: 'app_server',
  });
  assert.deepEqual(resolveTrustedExecutionCarrier({ ...appServer, boundary: { carrier: 'undeclared' } }), {
    ok: true,
    carrier: 'app_server',
  });
  assert.deepEqual(resolveTrustedExecutionCarrier({ ...appServer, boundary: { carrier: 'cli' } }), {
    ok: false,
    reason: 'conflict',
  });
  assert.deepEqual(
    resolveTrustedExecutionCarrier({
      executionPreferences: { carrier: 'app_server' },
      catConfig: { carrier: 'cli' },
    }),
    { ok: false, reason: 'conflict' },
  );
  assert.deepEqual(resolveTrustedExecutionCarrier({}), { ok: false, reason: 'missing' });
  assert.deepEqual(resolveTrustedExecutionCarrier({ catConfig: { carrier: '' } }), {
    ok: false,
    reason: 'missing',
  });
  assert.deepEqual(resolveTrustedExecutionCarrier({ boundary: { carrier: 'undeclared' } }), {
    ok: false,
    reason: 'missing',
  });
  assert.deepEqual(resolveTrustedExecutionCarrier({ boundary: { carrier: 'app_server' } }), {
    ok: true,
    carrier: 'app_server',
  });
});

test('invoke-single-cat OpenCode run-json decision separates CLI from ACP and rejects conflicting or missing carriers', () => {
  const binding = (
    key: string,
    carrier: string | undefined,
    frozenCarrier: string | undefined = carrier,
    boundaryCarrier?: string,
  ) =>
    ({
      implementation: { key, generation: 'fixture' },
      catConfig: carrier === undefined ? undefined : { carrier },
      executionPreferences: frozenCarrier === undefined ? undefined : { carrier: frozenCarrier },
      hostExecutionBoundary: boundaryCarrier === undefined ? undefined : { carrier: boundaryCarrier },
    }) as never;
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'cli')), true);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'acp')), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(legacyOpenCodeRunJson, 'cli')), true);
  assert.equal(isOpenCodeRunJsonExecution(binding(legacyOpenCodeRunJson, 'acp')), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'acp', 'cli')), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'cli', 'acp')), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'cli', 'cli', 'acp')), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, 'cli', 'cli', 'undeclared')), true);
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeAdapterRef, undefined)), false);
  assert.equal(isOpenCodeRunJsonExecution(binding(thirdParty, 'cli')), false);
  assert.equal(
    isOpenCodeRunJsonExecution(binding(openCodeRunJsonAdapterRef, 'cli')),
    hasLegacy(openCodeRunJsonAdapterRef),
  );
  assert.equal(isOpenCodeRunJsonExecution(binding(openCodeRunJsonAdapterRef, 'acp')), false);
});

test('Codex history import and imported-history guards require the trusted app_server carrier', () => {
  const metadata = { clientId: 'openai' } as unknown as Parameters<typeof isCodexAppServerHistoryImport>[1];
  const appServerResolution = resolveTrustedExecutionCarrier({
    executionPreferences: { carrier: 'app_server' },
    catConfig: { carrier: 'app_server' },
  });
  const conflictResolution = resolveTrustedExecutionCarrier({
    executionPreferences: { carrier: 'app_server' },
    catConfig: { carrier: 'cli' },
  });
  assert.equal(isCodexAppServerHistoryImport(codexAdapterRef, metadata, 'app_server'), true);
  assert.equal(isCodexAppServerHistoryImport(codexAdapterRef, metadata, 'cli'), false);
  assert.equal(isCodexAppServerHistoryImport(codexAdapterRef, metadata, undefined), false);
  assert.equal(isCodexAppServerHistoryImport(codexAdapterRef, metadata, appServerResolution), true);
  assert.equal(isCodexAppServerHistoryImport(codexAdapterRef, metadata, conflictResolution), false);
  assert.equal(isCodexAppServerHistoryImport(legacyCodexAppServer, metadata, 'app_server'), true);
  assert.equal(isCodexAppServerHistoryImport(legacyCodexAppServer, metadata, 'cli'), false);
  assert.equal(isCodexAppServerHistoryImport(thirdParty, metadata, 'app_server'), false);

  const sessionId = '01a2396e-b56f-7602-9f56-e9267dd2b966';
  const record = {
    externalImport: {
      cliSessionId: sessionId,
      clientId: 'openai',
      firstPrompt: 'fixture',
      projectPath: 'C:/workspace',
      lastActivityAt: 1,
      importedAt: 2,
    },
  };
  const boundary = (carrier: string) => ({
    v: 1 as const,
    clientId: 'openai' as const,
    carrier,
    implementationKey: codexAdapterRef,
    implementationGeneration: codexAdapterRef,
    accountRef: null,
    workspaceRoot: 'C:/workspace',
    projectRoot: 'C:/workspace',
  });
  const approved = boundary('app_server');
  assert.deepEqual(resolveCodexImportedHistory(record, approved, sessionId, 'app_server'), {
    nativeSessionId: sessionId,
    published: false,
  });
  assert.equal(resolveCodexImportedHistory(record, approved, sessionId, 'cli'), undefined);
  assert.equal(resolveCodexImportedHistory(record, boundary('cli'), sessionId), undefined);
  assert.equal(resolveCodexImportedHistory(record, approved, sessionId, conflictResolution), undefined);
  assert.equal(resolveCodexImportedHistory(record, approved, sessionId, undefined), undefined);
  assert.deepEqual(
    resolveCodexImportedHistory(
      record,
      approved,
      sessionId,
      resolveTrustedExecutionCarrier({ executionPreferences: { carrier: 'app_server' } }),
    ),
    { nativeSessionId: sessionId, published: false },
  );
  assert.equal(
    resolveCodexImportedHistory(
      record,
      boundary('cli'),
      sessionId,
      resolveTrustedExecutionCarrier({ executionPreferences: { carrier: 'app_server' } }),
    ),
    undefined,
  );
  assert.deepEqual(resolveCodexImportedHistory(record, approved, sessionId), {
    nativeSessionId: sessionId,
    published: false,
  });
  assert.deepEqual(resolveCodexImportedHistory(record, boundary('undeclared'), sessionId, appServerResolution), {
    nativeSessionId: sessionId,
    published: false,
  });
  assert.equal(resolveCodexImportedHistory(record, boundary('cli'), sessionId, appServerResolution), undefined);
});

test('Codex legacy gateway guards reject conflicting, missing and boundary-conflicting carriers', () => {
  const base = {
    catConfig: { id: 'codex-fixture', agentProvider: codexAdapterRef, carrier: 'app_server' },
    executionPreferences: { carrier: 'app_server' },
    hostExecutionBoundary: { carrier: 'app_server' },
    implementation: { key: codexAdapterRef, generation: 'fixture' },
    workspace: { workingDirectory: 'C:/workspace' },
    projectRoot: 'C:/workspace',
    resolvedAccount: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture' },
  };
  const rejects = (patch: Record<string, unknown>) =>
    assert.throws(
      () => resolveCodexV2F322Gateway({ ...base, ...patch } as never, 'fixture-session'),
      /Codex import has no admitted execution scope/,
    );
  rejects({ executionPreferences: { carrier: 'cli' } });
  rejects({ executionPreferences: undefined, catConfig: { ...base.catConfig, carrier: undefined } });
  rejects({ hostExecutionBoundary: { carrier: 'cli' } });
  rejects({ catConfig: { ...base.catConfig, agentProvider: legacyCodexAppServer, carrier: 'cli' } });
});
