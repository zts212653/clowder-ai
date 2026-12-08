import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readAuthorizedCodexSkills } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-f322.js';

test('the Codex skill grant only reads the admitted workspace and strips other provider data', async () => {
  const cwd = '/verified-workspace';
  for (const skillsAvailable of [true, false]) {
    const messages = new Readable({ objectMode: true, read() {} });
    const methods = [];
    const result = await readAuthorizedCodexSkills(
      {
        read: () => messages,
        async write(frame) {
          methods.push(frame.method);
          if (frame.method === 'initialize')
            messages.push({ id: frame.id, result: { userAgent: 'clowder-ai/0.174.0 (Windows)' } });
          if (frame.method === 'skills/list') {
            assert.deepEqual(frame.params, { cwds: [cwd], forceReload: false });
            messages.push(
              skillsAvailable
                ? {
                    id: frame.id,
                    result: {
                      data: [
                        {
                          cwd,
                          errors: [{ path: 'provider-private-path' }],
                          skills: [
                            {
                              name: 'approved-skill',
                              scope: 'project',
                              enabled: true,
                              description: 'Public description',
                              secret: 'provider-private-field',
                            },
                          ],
                        },
                      ],
                      apps: [{ name: 'an-ungranted-app' }],
                    },
                  }
                : { id: frame.id, error: { code: -32601, message: 'Provider-private error detail' } },
            );
          }
        },
        async close() {
          messages.push(null);
        },
      },
      cwd,
      2_000,
      new AbortController().signal,
    );
    assert.deepEqual(methods, ['initialize', 'initialized', 'skills/list']);
    assert.equal(result.providerVersion, '0.174.0');
    assert.equal(result.skillsAvailable, skillsAvailable);
    assert.deepEqual(
      result.skills.data,
      skillsAvailable
        ? [
            {
              errors: [null],
              skills: [{ name: 'approved-skill', scope: 'project', description: 'Public description', enabled: true }],
            },
          ]
        : undefined,
    );
  }
});
