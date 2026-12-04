import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const { AgyNativeAgentService } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js'
);

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'f325-agy-resume-'));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
  let nativeBody = '# Identity\nL0-v1\n';
  const service = new AgyNativeAgentService({
    catId: 'gemini38',
    profile: {
      enabled: true,
      profileId: 'gemini38',
      homeRoot: join(base, 'profiles'),
      model: 'gemini-3.8-flash-high',
      trustedWorkspaces: [workspace],
    },
    command: '/usr/bin/true',
    l0CompilerFn: async () => nativeBody,
  });
  return {
    base,
    workspace,
    service,
    setNativeBody: (body) => {
      nativeBody = body;
    },
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

async function collect(iterable) {
  const result = [];
  for await (const event of iterable) result.push(event);
  return result;
}

function fakeSpawn(launches, conversationId, model = 'gemini-3.8-flash-high') {
  return async function* (options) {
    launches.push(options);
    const agent = options.args[options.args.indexOf('--agent') + 1];
    const cwd = options.cwd;
    yield {
      event: 'init',
      conversation_id: conversationId,
      init: { agent, cwd, model, permission_mode: 'request-review', tools: [] },
    };
    yield {
      event: 'result',
      result: { conversation_id: conversationId, status: 'SUCCESS', response: 'OK\n', num_turns: 1 },
    };
  };
}

describe('F325 native AGY session binding', () => {
  test('resumes only with the verified binding; missing binding or identity drift requires router rebuilding', async () => {
    const f = fixture();
    try {
      const launches = [];
      const first = await collect(
        f.service.invoke('one', {
          workingDirectory: f.workspace,
          systemPrompt: '# Identity\nL0-v1\n',
          spawnCliOverride: fakeSpawn(launches, 'session-one'),
        }),
      );
      assert.equal(first.at(-1).errorCode, undefined);
      const init = first.find((event) => event.type === 'session_init');
      assert.equal(init.sessionId, 'session-one');
      assert.ok(init.nativeSessionBinding);
      const second = await collect(
        f.service.invoke('two', {
          workingDirectory: f.workspace,
          sessionId: 'session-one',
          nativeSessionBinding: init.nativeSessionBinding,
          spawnCliOverride: fakeSpawn(launches, 'session-one'),
        }),
      );
      assert.equal(second.at(-1).errorCode, undefined);
      assert.deepEqual(launches[1].args.slice(-2), ['--conversation', 'session-one']);
      assert.equal(
        launches[1].args[launches[1].args.indexOf('--agent') + 1],
        launches[0].args[launches[0].args.indexOf('--agent') + 1],
      );

      const missing = await collect(
        f.service.invoke('missing binding', {
          workingDirectory: f.workspace,
          sessionId: init.sessionId,
          spawnCliOverride: fakeSpawn(launches, 'must-not-launch'),
        }),
      );
      assert.equal(missing.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');

      f.setNativeBody('# Identity\nL0-v2\n');
      const third = await collect(
        f.service.invoke('three', {
          workingDirectory: f.workspace,
          sessionId: 'session-one',
          nativeSessionBinding: init.nativeSessionBinding,
          systemPrompt: '# Identity\nL0-v2\n',
          spawnCliOverride: fakeSpawn(launches, 'session-three'),
        }),
      );
      assert.equal(third.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
      f.setNativeBody('# Identity\nL0-v1\n');
      const permissionChange = await collect(
        f.service.invoke('read only', {
          workingDirectory: f.workspace,
          sessionId: init.sessionId,
          nativeSessionBinding: init.nativeSessionBinding,
          toolExecutionPolicy: { mode: 'read_only' },
          spawnCliOverride: fakeSpawn(launches, 'must-not-launch'),
        }),
      );
      assert.equal(permissionChange.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
      assert.equal(launches.length, 2, 'service never silently replaces a mismatched session');
    } finally {
      f.cleanup();
    }
  });

  test('rejects an init that silently selects another model', async () => {
    const f = fixture();
    try {
      const events = await collect(
        f.service.invoke('hello', {
          workingDirectory: f.workspace,
          systemPrompt: '# Identity\nL0-v1\n',
          spawnCliOverride: fakeSpawn([], 'wrong-model-session', 'another-model'),
        }),
      );
      assert.deepEqual(
        events.map((event) => event.type),
        ['error', 'done'],
      );
      assert.equal(events[0].errorCode, 'AGY_NATIVE_PREFLIGHT');
      assert.match(events[0].error, /model/i);
    } finally {
      f.cleanup();
    }
  });

  test('restricted AGY Native runs first turn and resume in project A without trustedWorkspaces, and switches to project B despite a legacy allowlist', async () => {
    const base = mkdtempSync(join(tmpdir(), 'f325-agy-resume-ab-'));
    const projectA = join(base, 'project-a');
    const projectB = join(base, 'project-b');
    mkdirSync(projectA);
    mkdirSync(projectB);
    try {
      const noListService = new AgyNativeAgentService({
        catId: 'gemini38',
        profile: {
          enabled: true,
          profileId: 'gemini38',
          homeRoot: join(base, 'profiles'),
          model: 'gemini-3.8-flash-high',
          autoApprove: false,
        },
        command: '/usr/bin/true',
        l0CompilerFn: async () => '# Identity\nL0-v1\n',
      });
      const launches = [];
      const firstA = await collect(
        noListService.invoke('first in A', {
          workingDirectory: projectA,
          systemPrompt: '# Identity\nL0-v1\n',
          spawnCliOverride: fakeSpawn(launches, 'session-a'),
        }),
      );
      assert.equal(firstA.at(-1).errorCode, undefined, JSON.stringify(firstA));
      const initA = firstA.find((event) => event.type === 'session_init');
      assert.equal(initA?.sessionId, 'session-a');

      const secondA = await collect(
        noListService.invoke('second in A', {
          workingDirectory: projectA,
          sessionId: 'session-a',
          nativeSessionBinding: initA.nativeSessionBinding,
          spawnCliOverride: fakeSpawn(launches, 'session-a'),
        }),
      );
      assert.equal(secondA.at(-1).errorCode, undefined, JSON.stringify(secondA));
      assert.deepEqual(launches[1].args.slice(-2), ['--conversation', 'session-a']);

      // A legacy member config that still lists only projectA must not block switching to valid projectB.
      const legacyListService = new AgyNativeAgentService({
        catId: 'gemini38',
        profile: {
          enabled: true,
          profileId: 'gemini38',
          homeRoot: join(base, 'profiles'),
          model: 'gemini-3.8-flash-high',
          autoApprove: false,
          trustedWorkspaces: [projectA],
        },
        command: '/usr/bin/true',
        l0CompilerFn: async () => '# Identity\nL0-v1\n',
      });
      const firstB = await collect(
        legacyListService.invoke('switch to B', {
          workingDirectory: projectB,
          systemPrompt: '# Identity\nL0-v1\n',
          spawnCliOverride: fakeSpawn(launches, 'session-b'),
        }),
      );
      assert.equal(firstB.at(-1).errorCode, undefined, JSON.stringify(firstB));
      assert.equal(launches[2].args.includes('--sandbox'), true);
      assert.equal(launches[2].args.includes('--dangerously-skip-permissions'), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
