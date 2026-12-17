import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('loading the Host boundaries does not initialize historical Companion contracts', async () => {
  const resolved = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@clowder-ai/plugin-contract-')) resolved.add(specifier);
      return next(specifier, context);
    },
  });
  try {
    const { companionCommandValidator, appAssistReplyValidator } = await import(
      '../src/domains/plugin/desktop-window-runtime/admission.js'
    );
    const { validateHostCompanionReply } = await import(
      '../src/domains/plugin/desktop-window-runtime/companion-private-wire.js'
    );
    await import('../src/domains/plugin/desktop-window-runtime/presentation-manifest.js');
    assert.deepEqual([...resolved], []);

    const validateCommand = companionCommandValidator('0.1.0-beta.24');
    const command = { kind: 'settings.read' };
    assert.equal(validateCommand(command), true);
    assert.equal(validateCommand({ kind: 'unsupported' }), false);
    assert.equal(companionCommandValidator('0.1.0-beta.24'), validateCommand);
    assert.deepEqual([...resolved], ['@clowder-ai/plugin-contract-beta24']);

    const reply = { kind: 'error', code: 'unavailable' };
    assert.equal(validateHostCompanionReply(reply, '0.1.0-beta.21'), true);
    assert.equal(appAssistReplyValidator('0.3.3-candidate.0')(reply), true);
    assert.deepEqual(
      [...resolved],
      ['@clowder-ai/plugin-contract-beta24', '@clowder-ai/plugin-contract-beta21', '@clowder-ai/plugin-contract-033c0'],
    );
  } finally {
    hooks.deregister();
  }
});
