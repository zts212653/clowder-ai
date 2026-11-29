import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, test } from 'node:test';

const { AgyNativeAgentService } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js'
);

// AGY renders absolute skill/rule paths under --gemini_dir into systemInstruction.
// With inheritCustomizations: false, AGY also persists Turn 1's resolved rules/hooks
// paths in the conversation trajectory, so isolated sessions must reuse their exact slot.
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'f325-agy-stable-run-'));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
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
    l0CompilerFn: async () => '# Identity\nStable run home fixture.\n',
  });
  return { workspace, service, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function fakeSpawn(launches, conversationId) {
  return async function* (options) {
    launches.push(options);
    const agent = options.args[options.args.indexOf('--agent') + 1];
    const permissionMode = options.args.includes('--dangerously-skip-permissions')
      ? 'always-proceed'
      : 'request-review';
    yield {
      event: 'init',
      conversation_id: conversationId,
      init: { agent, cwd: options.cwd, model: 'gemini-3.8-flash-high', permission_mode: permissionMode, tools: [] },
    };
    yield {
      event: 'result',
      result: { conversation_id: conversationId, status: 'SUCCESS', response: 'OK\n', num_turns: 1 },
    };
  };
}

const geminiDir = (launch) => launch.args.find((arg) => arg.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);

async function turn(f, launches, binding, conversationId = 'conversation-stable') {
  const events = [];
  for await (const event of f.service.invoke('turn', {
    workingDirectory: f.workspace,
    ...(binding ? { sessionId: binding.cliSessionId, nativeSessionBinding: binding } : {}),
    spawnCliOverride: fakeSpawn(launches, conversationId),
  }))
    events.push(event);
  assert.equal(events.at(-1).errorCode, undefined);
  return events.find((event) => event.type === 'session_init').nativeSessionBinding;
}

describe('F325 AGY native run home is stable across resumed turns', () => {
  test(
    'resumed turns reuse the bound run directory so the rendered system prompt stays byte-stable',
    { timeout: 15_000 },
    async () => {
      const f = fixture();
      try {
        const launches = [];
        const first = await turn(f, launches);
        assert.match(first.runSlot, /^[A-Za-z0-9]{6,32}$/);
        assert.equal(first.workspaceRulesIsolated, true);
        assert.equal(basename(dirname(geminiDir(launches[0]))), `run-${first.runSlot}`);
        const second = await turn(f, launches, first);
        const third = await turn(f, launches, second);
        assert.equal(geminiDir(launches[1]), geminiDir(launches[0]));
        assert.equal(geminiDir(launches[2]), geminiDir(launches[0]));
        assert.equal(third.runSlot, first.runSlot);
        assert.equal(third.workspaceRulesIsolated, true);
      } finally {
        f.cleanup();
      }
    },
  );

  test(
    'an isolated-rules session fails closed without touching an occupied or missing bound slot instead of dropping rules/hooks on a rotated slot',
    { timeout: 15_000 },
    async () => {
      const f = fixture();
      try {
        const launches = [];
        const first = await turn(f, launches);
        assert.equal(first.workspaceRulesIsolated, true);
        const occupied = dirname(geminiDir(launches[0]));
        mkdirSync(join(occupied, '.gemini/config'), { recursive: true, mode: 0o700 });
        const liveHooks = join(occupied, '.gemini/config/hooks.json');
        writeFileSync(liveHooks, 'LIVE');

        const events = [];
        for await (const event of f.service.invoke('turn', {
          workingDirectory: f.workspace,
          sessionId: first.cliSessionId,
          nativeSessionBinding: first,
          spawnCliOverride: fakeSpawn(launches, 'conversation-stable'),
        }))
          events.push(event);

        assert.equal(events.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
        assert.equal(launches.length, 1, 'must fail closed before launching AGY on a rotated slot');
        assert.equal(
          readFileSync(liveHooks, 'utf8'),
          'LIVE',
          'a rejected reentry never rewrites or disposes the occupied run directory',
        );

        const missingSlotEvents = [];
        const { runSlot: _missing, ...withoutSlot } = first;
        for await (const event of f.service.invoke('turn', {
          workingDirectory: f.workspace,
          sessionId: first.cliSessionId,
          nativeSessionBinding: withoutSlot,
          spawnCliOverride: fakeSpawn(launches, 'conversation-stable'),
        }))
          missingSlotEvents.push(event);
        assert.equal(missingSlotEvents.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
        assert.equal(launches.length, 1);
      } finally {
        f.cleanup();
      }
    },
  );

  test(
    'a pre-upgrade legacy binding without workspaceRulesIsolated fails closed with AGY_NATIVE_RESUME_MISMATCH before spawning',
    { timeout: 15_000 },
    async () => {
      const f = fixture();
      try {
        const launches = [];
        const first = await turn(f, launches);
        const { workspaceRulesIsolated: _ignored, ...legacyBinding } = first;

        const collectEvents = async (extra = {}) => {
          const out = [];
          for await (const event of f.service.invoke('Continue legacy.', {
            workingDirectory: f.workspace,
            sessionId: first.cliSessionId,
            nativeSessionBinding: legacyBinding,
            spawnCliOverride: async function* () {
              launches.push({ unexpected: true });
            },
            ...extra,
          })) {
            out.push(event);
          }
          return out;
        };

        const ordinaryEvents = await collectEvents();
        assert.equal(ordinaryEvents.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
        assert.equal(launches.length, 1, 'unisolated pre-upgrade binding must not launch on ordinary resume');

        const strictEvents = await collectEvents({ requireExactResume: true });
        assert.equal(strictEvents.at(-1).errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
        assert.equal(launches.length, 1, 'unisolated pre-upgrade binding must not launch on strict exact resume');
      } finally {
        f.cleanup();
      }
    },
  );

  test(
    'same-conversation queued resume waits for the active turn to drain and reclaims the exact bound slot',
    { timeout: 15_000 },
    async () => {
      const f = fixture();
      let releaseTurn1;
      let turn1Promise;
      try {
        const turn1Drain = new Promise((resolve) => {
          releaseTurn1 = resolve;
        });
        let notifyTurn1Init;
        let rejectTurn1Init;
        const turn1Init = new Promise((resolve, reject) => {
          notifyTurn1Init = resolve;
          rejectTurn1Init = reject;
        });
        const launches = [];

        turn1Promise = (async () => {
          const events = [];
          let initialized = false;
          for await (const event of f.service.invoke('turn1', {
            workingDirectory: f.workspace,
            spawnCliOverride: async function* (options) {
              launches.push(options);
              const agent = options.args[options.args.indexOf('--agent') + 1];
              const permissionMode = options.args.includes('--dangerously-skip-permissions')
                ? 'always-proceed'
                : 'request-review';
              yield {
                event: 'init',
                conversation_id: 'conversation-queued',
                init: {
                  agent,
                  cwd: options.cwd,
                  model: 'gemini-3.8-flash-high',
                  permission_mode: permissionMode,
                  tools: [],
                },
              };
              await turn1Drain;
              yield {
                event: 'result',
                result: { conversation_id: 'conversation-queued', status: 'SUCCESS', response: 'OK1\n', num_turns: 1 },
              };
            },
          })) {
            events.push(event);
            if (event.type === 'session_init') {
              initialized = true;
              notifyTurn1Init(event.nativeSessionBinding);
            }
          }
          if (!initialized) {
            rejectTurn1Init(new Error(`turn1 exited without session_init: ${JSON.stringify(events)}`));
          }
          return events;
        })();

        const firstBinding = await turn1Init;

        const turn2Promise = turn(f, launches, firstBinding, 'conversation-queued');
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(launches.length, 1, 'queued resume must wait for active conversation turn before claiming slot');
        releaseTurn1();

        const [turn1Events, secondBinding] = await Promise.all([turn1Promise, turn2Promise]);
        assert.equal(turn1Events.at(-1).errorCode, undefined);
        assert.equal(launches.length, 2);
        assert.equal(geminiDir(launches[1]), geminiDir(launches[0]));
        assert.equal(secondBinding.runSlot, firstBinding.runSlot);
        assert.equal(firstBinding.workspaceRulesIsolated, true);
        assert.equal(secondBinding.workspaceRulesIsolated, true);
      } finally {
        releaseTurn1?.();
        await turn1Promise?.catch(() => {});
        f.cleanup();
      }
    },
  );
});
