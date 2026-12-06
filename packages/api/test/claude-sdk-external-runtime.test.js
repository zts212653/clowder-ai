import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  launchPlatformAgentAdapterProcess,
  probeCliVersion,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { resolveClaudeExecutable } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-executable.js';
import { claudeV2CatalogRef } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('the archived Claude SDK Worker serves an external program through the Host stdio port', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const script = fileURLToPath(new URL('./fixtures/fake-claude-sdk-external.cjs', import.meta.url));
  const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
  const launches = [];
  const children = [];
  const resolveAgentAdapterV2Transport = (_admission, declaration, invoke) => {
    if (declaration.id !== claudeV2CatalogRef.contributionId) return;
    const transport = (action, payload, signal, context) => {
      if (action !== 'startTurn') return invoke(action, payload, signal);
      return invoke(action, payload, signal, {
        async openProcess({ hostSessionId, args }, processSignal) {
          processSignal.throwIfAborted();
          assert.equal(hostSessionId, payload.sessionId);
          launches.push(args);
          const child = spawn(process.execPath, [script, ...args], { stdio: 'pipe', env: {}, windowsHide: true });
          const exited = once(child, 'exit');
          void exited.catch(() => {});
          children.push({ child, exited });
          return launchPlatformAgentAdapterProcess(
            {
              launch: () => child,
              async close() {
                if (child.exitCode === null && child.signalCode === null) child.kill();
                await exited;
                return { verdict: 'absent' };
              },
            },
            { command: process.execPath, args: [script, ...args] },
            { onFailure: context?.recordNativeExitDetail },
          );
        },
      });
    };
    return Object.assign(transport, { usesSessionInstructions: true, sessionLifetime: 'turn' });
  };
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited.catch(() => {});
    }
  });
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [claudeV2CatalogRef.pluginId], {
    resolveAgentAdapterV2Transport,
  });
  const provider = registry.resolve(claudeV2CatalogRef, { catId: 'fixture-claude-sdk' });
  assert.ok(provider);

  for (const resume of [undefined, { nativeSessionId: nativeId }]) {
    const sessionId = resume ? 'external-resume' : 'external-first';
    const opened = await provider.openSession(
      {
        sessionId,
        cwd: projectRoot,
        instructions: resume ? 'resumed fixture identity' : 'first fixture identity',
        model: 'fixture',
        resume,
      },
      t.signal,
    );
    assert.equal(opened.ok, true);
    assert.equal(opened.binding.state, resume ? 'bound' : 'pending_first_input');
    const turn = await provider.startTurn(
      sessionId,
      { invocation: { invocationId: sessionId }, prompt: { kind: 'frozen', text: 'fixture' } },
      t.signal,
    );
    assert.ok(turn.ok);
    const events = await Array.fromAsync(turn.events);
    if (!resume) assert.ok(events.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
    assert.ok(events.some((event) => event.type === 'output' && event.text === 'external-runtime-used'));
    assert.equal(events.at(-1)?.outcome, 'completed');
    assert.equal(launches.at(-1).includes('--resume=' + nativeId), Boolean(resume));
    assert.equal((await children.at(-1).exited)[0], 0);
    assert.deepEqual(await provider.release(sessionId, 'fixture-complete'), { ok: true });
  }
  assert.equal(launches.length, 2);
  for (const prompt of ['fixture-stderr', 'fixture-stderr-window']) {
    const opened = await provider.openSession(
      { sessionId: prompt, cwd: projectRoot, instructions: 'external fixture identity', model: 'fixture' },
      t.signal,
    );
    assert.ok(opened.ok);
    const result = await provider.startTurn(
      prompt,
      { invocation: { invocationId: prompt }, prompt: { kind: 'frozen', text: prompt } },
      t.signal,
    );
    assert.ok(result.ok);
    const events = await Array.fromAsync(result.events);
    assert.equal(events.at(-1)?.outcome, 'failed');
    assert.equal((await children.at(-1).exited)[0], 1);
    assert.deepEqual(await provider.release(prompt, 'fixture-complete'), { ok: true });
    const diagnostics = events.filter(({ type }) => type === 'error').map(({ message }) => message);
    if (prompt === 'fixture-stderr') {
      assert.deepEqual(diagnostics, ['error: provider initialization failed']);
    } else {
      assert.deepEqual(
        {
          redacted: diagnostics.some((message) => message.includes('REDACTED')),
          partialTokenExposed: diagnostics.some((message) => message.includes('a'.repeat(20))),
        },
        { redacted: true, partialTokenExposed: false },
      );
    }
  }
});

test('the current Claude executable admission refuses a missing external runtime', async (t) => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'claude-executable-absent-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(
    resolveClaudeExecutable(t.signal, join(root, 'absent-claude.exe')),
    /native executable is not a canonical executable file/,
  );
});

test('the current external version probe releases the event loop and honours cancellation', async () => {
  const parseVersion = (text) => text.trim();
  const controller = new AbortController();
  const probe = probeCliVersion(process.execPath, controller.signal, parseVersion, { isolatedEnv: true });
  queueMicrotask(() => controller.abort());
  await assert.rejects(probe, { name: 'AbortError' });
  assert.equal(
    await probeCliVersion(process.execPath, new AbortController().signal, parseVersion, { isolatedEnv: true }),
    process.version,
  );
});
