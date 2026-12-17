import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  assertProviderRequestRecorderCoverage,
  scanProviderRequestRecorderCoverage,
} from './check-provider-request-recorder.mjs';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'f299-provider-census-'));
  const providerRoot = join(root, 'packages/api/src/domains/cats/services/agents/providers');
  mkdirSync(providerRoot, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const path = join(providerRoot, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  return root;
}

test('discovers AgentService implementers from source instead of an allowlist', () => {
  const root = fixture({
    'NewCarrier.ts': `
      class NewCarrier implements AgentService {
        async invoke(options) {
          await options.beforeProviderLaunch(request);
          return spawnCli(request.message.body);
        }
      }
    `,
  });
  const result = assertProviderRequestRecorderCoverage(root);
  assert.deepEqual(result.implementers, [
    join('packages/api/src/domains/cats/services/agents/providers', 'NewCarrier.ts'),
  ]);
});

test('rejects a newly added direct provider launch without an awaited recorder fence', () => {
  const root = fixture({
    'UnsafeCarrier.ts': `
      class UnsafeCarrier implements L0InjectableAgentService {
        invoke(request) { return fetch(request.url); }
      }
    `,
  });
  const result = scanProviderRequestRecorderCoverage(root);
  assert.match(result.issues.join('\n'), /UnsafeCarrier\.ts: 1 direct provider launch/);
});

test('rejects a second launch site that reuses the file-level fence of the first site', () => {
  const root = fixture({
    'UnsafeCarrier.ts': `
      class UnsafeCarrier implements AgentService {
        async invoke(options) {
          await options.beforeProviderLaunch(request);
          spawnCli(request.message.body);
          return spawnCli('unrecorded-follow-up');
        }
      }
    `,
  });
  const result = scanProviderRequestRecorderCoverage(root);
  assert.match(result.issues.join('\n'), /2 direct provider launch sites but only 1 awaited/);
});

test('discovers declared session launch sites and rejects an unawaited recorder', () => {
  const file = '../session-contract/DeclaredCarrier.ts';
  const root = fixture({
    [file]: `
      function createDeclaredCarrier(client, options) {
        options.beforeProviderLaunch(request);
        return client.promptStream(sessionId, request.message.body);
      }
    `,
  });
  const result = scanProviderRequestRecorderCoverage(root);
  assert.deepEqual(result.implementers, [
    join('packages/api/src/domains/cats/services/agents/session-contract', 'DeclaredCarrier.ts'),
  ]);
  assert.match(result.issues.join('\n'), /DeclaredCarrier\.ts: 1 direct provider launch site[s]? but only 0 awaited/);
});
