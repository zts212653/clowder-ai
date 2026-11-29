import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { spawnCli } from '../dist/utils/cli-spawn.js';
import { appendRecoveryFixture } from './helpers/append-recovery-fixture.js';

// The child behaves like official AGY 1.5.13: before every model call it runs the
// host-written PreInvocation hook (cwd = the hooks.json directory) and, when the hook
// returns injectSteps, records the injected user message as a user_input step of the
// SAME turn. One terminal result therefore covers both A and the mid-turn B.
const childScript = `
  const { execFileSync } = require('node:child_process');
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const readline = require('node:readline');
  const [agent, cwd, model, geminiDir] = process.argv.slice(1);
  const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
  const configDir = join(geminiDir, 'config');
  const hooks = JSON.parse(readFileSync(join(configDir, 'hooks.json'), 'utf8'))['cat-cafe-steer'];
  const run = (event) => JSON.parse(execFileSync('sh', ['-c', hooks[event][0].command], { cwd: configDir, encoding: 'utf8' }) || '{}');
  send({event:'init',conversation_id:'steer',init:{agent,cwd,model,permission_mode:'request-review',tools:[]}});
  const reader = readline.createInterface({input:process.stdin});
  let step = 0;
  reader.on('line', async (line) => {
    const body = JSON.parse(line).message.content[0].text;
    send({event:'step_update',step_update:{conversation_id:'steer',step_index:step++,step_type:'user_input',state:'DONE'}});
    let injected;
    const preInvocation = () => {
      const message = run('PreInvocation').injectSteps?.[0]?.userMessage;
      if (!message) return;
      injected = message;
      send({event:'step_update',step_update:{conversation_id:'steer',step_index:step++,step_type:'user_input',state:'DONE'}});
    };
    preInvocation();
    send({event:'step_update',step_update:{conversation_id:'steer',step_index:step++,step_type:'tool',tool_name:'run_command',state:'DONE'}});
    // A long tool runs; whenever the host offers input, the next model call receives it.
    for (let i = 0; i < 100 && !injected; i++) {
      await new Promise((done) => setTimeout(done, 50));
      preInvocation();
    }
    const text = injected ? body + ' done; saw ' + injected + '.' : body + ' done.';
    send({event:'step_update',step_update:{conversation_id:'steer',step_index:step++,step_type:'agent_response',state:'DONE',text_delta:text}});
    if (run('Stop').decision === 'continue') throw new Error('offer left behind after injection');
    send({event:'result',result:{conversation_id:'steer',status:'SUCCESS',response:text,num_turns:1}});
  });
`;

for (const [label, delayMs] of [
  ['before the first model call', 0],
  ['while a tool is running', 300],
])
  test(
    `mid-turn input sent ${label} reaches the running AGY turn through the host mailbox hooks`,
    { timeout: 15000, skip: process.platform === 'win32' },
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'native-hook-steer-'));
      const workspace = join(root, 'workspace');
      mkdirSync(workspace);
      const model = 'gemini-3.8-flash-high';
      let dispatcher;
      let delivery;
      const history = [];
      // A published cat-to-cat message addressed to the busy cat, sent with the home default
      // "continue the current turn". It must travel the same automatic Queue entry as production.
      const queue = await appendRecoveryFixture((input, control) => dispatcher.dispatch(input, control), {
        from: { kind: 'agent', catId: 'codex' },
        inputCompletionReceipt: true,
        messageDisposition: 'continue_current',
      });
      await queue.messageStore.markDelivered(queue.admission.message.id, Date.now());
      const service = new AgyNativeAgentService({
        catId: 'gemini38',
        command: process.execPath,
        l0CompilerFn: async () => '# Native fixture',
        rawArchive: { append: async (_id, event) => history.push(event) },
        profile: {
          enabled: true,
          profileId: 'gemini38',
          model,
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
      });
      try {
        const messages = [];
        for await (const message of service.invoke('A', {
          invocationId: 'turn',
          workingDirectory: workspace,
          activeRunDispatch: {
            invocationId: 'turn',
            register: (value) => {
              dispatcher = value;
              // Queue admission judges the dispatcher this service really registered,
              // not the fixture's stand-in.
              queue.releaseDispatcher();
              assert.ok(queue.invocationTracker.bindAgentClientActiveRunDispatcher('thread', 'opus', value));
              delivery = value.initialInputRead
                .then(() => new Promise((done) => setTimeout(done, delayMs)))
                .then(() =>
                  queue.processor.tryAutoAppendExactEntry({
                    threadId: 'thread',
                    userId: 'owner',
                    entryId: queue.admission.entry.id,
                    targetCatId: 'opus',
                  }),
                );
            },
          },
          spawnCliOverride: (launch) => {
            const geminiDir = launch.args.find((arg) => arg.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);
            return spawnCli({
              ...launch,
              command: process.execPath,
              args: ['-e', childScript, launch.args[launch.args.indexOf('--agent') + 1], launch.cwd, model, geminiDir],
              timeoutMs: 8000,
            });
          },
        }))
          messages.push(message);
        const delivered = await delivery;
        assert.equal(delivered.outcome, 'appended', JSON.stringify(delivered));
        assert.equal(messages.at(-1).errorCode, undefined, JSON.stringify(messages));
        assert.equal(
          history.filter((x) => x.event === 'result').length,
          1,
          'B must not wait for a second internal turn',
        );
        const text = messages
          .filter((x) => x.type === 'text')
          .map((x) => x.content)
          .join('');
        assert.match(text, /^A done; saw .+\.$/);
        assert.equal(queue.queue.list('thread', 'owner').length, 0);
        const ref = (await queue.messageStore.getById(queue.admission.message.id)).lifecycle.dispatchRefs[0];
        assert.equal(ref.appendAcceptance, 'accepted');
        assert.deepEqual(
          (await queue.messageStore.getById(queue.response.id)).lifecycle.inputMessageIds,
          [queue.admission.message.id],
          'the original message belongs to the running response exactly once',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
