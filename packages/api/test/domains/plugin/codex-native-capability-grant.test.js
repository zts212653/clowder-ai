import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { before, test } from 'node:test';
import { setupCodexNativeControls } from '../../helpers/codex-native-control-fixture.js';

let controls;
before(async (t) => {
  controls = await setupCodexNativeControls(t);
});

test('the Codex skill grant only reads the admitted workspace and strips other provider data', async () => {
  const cwd = '/verified-workspace';
  for (const skillsAvailable of [true, false]) {
    const messages = new Readable({ objectMode: true, read() {} });
    const methods = [];
    const result = await controls.invoke(
      'capabilitySource',
      { sessionId: 'native-thread-1', cwd },
      {
        wire: {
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
      },
    );
    assert.deepEqual(methods, ['initialize', 'initialized', 'skills/list']);
    assert.equal(result.providerVersion, '0.174.0');
    assert.equal(result.availability, skillsAvailable ? 'degraded' : 'unavailable');
    assert.deepEqual(
      result.artifacts.map(({ name, description }) => [name, description]),
      skillsAvailable ? [['approved-skill', 'Public description']] : [],
    );
    assert.doesNotMatch(JSON.stringify(result), /provider-private|ungranted-app/);
  }
});
