import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  REDACTED_CAPABILITY_SECRET,
  sanitizeCapabilityAuditEntry,
  sanitizeCapabilityForResponse,
} from '../dist/config/capabilities/capability-redaction.js';

const SECRETS = ['base-secret', 'Bearer base-token', 'variant-secret', 'Bearer variant-token'];

function entry() {
  return {
    id: 'shared_repl',
    type: 'mcp',
    source: 'external',
    enabled: true,
    discoveredFrom: 'claude',
    mcpServer: {
      command: 'npx',
      args: ['-y', 'server'],
      env: { API_TOKEN: 'base-secret' },
      headers: { Authorization: 'Bearer base-token' },
    },
    sourceVariants: [
      {
        discoveredFrom: 'codex',
        enabled: true,
        mcpServer: {
          command: 'npx',
          args: ['-y', 'server'],
          env: { API_TOKEN: 'variant-secret' },
          headers: { Authorization: 'Bearer variant-token' },
        },
      },
    ],
  };
}

function assertNoSecrets(value) {
  const serialized = JSON.stringify(value);
  for (const secret of SECRETS) assert.equal(serialized.includes(secret), false, `${secret} leaked`);
}

test('variant env/headers cross the same response redaction boundary as the base config', () => {
  const sanitized = sanitizeCapabilityForResponse(entry());
  assertNoSecrets(sanitized);
  assert.equal(sanitized.mcpServer.env.API_TOKEN, REDACTED_CAPABILITY_SECRET);
  assert.equal(sanitized.mcpServer.headers.Authorization, REDACTED_CAPABILITY_SECRET);
  assert.equal(sanitized.sourceVariants[0].mcpServer.env.API_TOKEN, REDACTED_CAPABILITY_SECRET);
  assert.equal(sanitized.sourceVariants[0].mcpServer.headers.Authorization, REDACTED_CAPABILITY_SECRET);
});

test('audit entries redact variant credentials too', () => {
  const sanitized = sanitizeCapabilityAuditEntry({
    timestamp: '2026-12-01T00:00:00.000Z',
    userId: 'user',
    action: 'toggle',
    capabilityId: 'shared_repl',
    before: entry(),
    after: entry(),
  });
  assertNoSecrets(sanitized);
  assert.equal(sanitized.before.sourceVariants[0].mcpServer.env.API_TOKEN, REDACTED_CAPABILITY_SECRET);
  assert.equal(sanitized.after.sourceVariants[0].mcpServer.headers.Authorization, REDACTED_CAPABILITY_SECRET);
});
