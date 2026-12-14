import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, readMessageOutputLayout } from '@cat-cafe/shared';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { RoutingMessageOutputProjection } from '../../../src/domains/cats/services/agents/routing/message-output-projection.js';
import {
  createRoutingMessageTransform,
  toStoredToolEvent,
} from '../../../src/domains/cats/services/agents/routing/route-helpers.js';
import type { AgentMessage } from '../../../src/domains/cats/services/types.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const catId = 'gemini-argon' as AgentMessage['catId'];
const owner = { threadId: 'thread', catId, turnInvocationId: 'turn' };
const success = { succeeded: true, nativePhases: false };

function legacy(before: string, after: string) {
  const projection = new RoutingMessageOutputProjection(owner);
  projection.text({ type: 'text', catId, timestamp: 1, content: before });
  projection.tool({ id: 'read', type: 'tool_use', executionRef: 'turn', label: 'read', timestamp: 2 });
  projection.text({ type: 'text', catId, timestamp: 3, content: after });
  projection.settle(success);
  return projection;
}

test('recorded native output through the bundled AGY Worker keeps its boundary after trimming', async (t) => {
  const rows = JSON.parse(
    readFileSync(new URL('../../fixtures/f322-gemini-argon-boundary.json', import.meta.url), 'utf8'),
  );
  const ref = { pluginId: 'official.agent-agy', contributionId: 'agy' };
  const nativeSessionId = rows.at(-1).result.conversation_id;
  const expected = rows.at(-1).result.response;
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const previous = catRegistry.getAllConfigs();
  const model = 'gemini-3-pro';
  catRegistry.register(catId, {
    ...previous.opus,
    id: catId,
    clientId: 'google',
    carrier: 'cli',
    configurationSource: 'native_tool',
    agentProvider: 'plugin:official.agent-agy/agy',
    agyProfile: { enabled: true, carrier: 'native', model, autoApprove: true },
  });
  const path = process.env.PATH;
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(previous)) catRegistry.register(id, config);
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    invalidateCliCommand('agy');
  });
  const windows = process.platform === 'win32';
  const exe = join(projectRoot, windows ? 'agy.cmd' : 'agy');
  const script = join(projectRoot, 'agy-fixture.cjs');
  const trace = [{ event: 'init', conversation_id: nativeSessionId }, ...rows];
  await writeFile(
    script,
    [
      'const rows = ' + JSON.stringify(trace),
      'const arg = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key)+1] : undefined;',
      'const init = { agent:arg("--agent"), cwd:require("node:fs").realpathSync("."),model:arg("--model"),permission_mode:process.argv.includes("--sandbox")?"request-review":"always-proceed" };',
      'console.log(JSON.stringify({...rows.shift(),init}));',
      'process.stdin.once("data", () => { for(const row of rows) console.log(JSON.stringify(row)); });',
      'process.stdin.resume();',
    ].join('\n'),
  );
  await writeFile(
    exe,
    windows ? '@node "%~dp0agy-fixture.cjs" %*\r\n' : '#!/bin/sh\nexec node "$(dirname "$0")/agy-fixture.cjs" "$@"\n',
    { mode: 0o755 },
  );
  process.env.PATH = projectRoot + delimiter + (path ?? '');
  invalidateCliCommand('agy');
  assert.equal(await realpath(resolveCliCommand('agy')), await realpath(exe));
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    resolveInstructions: async () => 'Fixture AGY agent',
  });
  t.after(async () => service.releaseAll('fixture-closed'));
  const transform = createRoutingMessageTransform();
  const projection = new RoutingMessageOutputProjection(owner);
  const accept = (message: AgentMessage) => {
    for (const frame of transform.transform(message)) {
      if (frame.type === 'text') projection.text(frame, transform.outputFactsFor(frame));
      const tool = toStoredToolEvent(frame, owner.turnInvocationId);
      if (tool) projection.tool(tool);
    }
  };
  let replacements = 0;
  for await (const message of service.invoke('Recorded payload', {
    hostSessionId: 'fixture-session',
    invocationId: owner.turnInvocationId,
    workingDirectory: projectRoot,
    executionAccountProjectRoot: projectRoot,
    async beforeProviderLaunch(request) {
      assert.ok(request.message);
    },
    executionPreferences: { clientId: 'google', carrier: 'cli', model, nativeAuthentication: true },
    signal: t.signal,
  })) {
    assert.notEqual(message.type, 'error', message.error);
    if (message.textMode === 'replace') replacements += 1;
    accept(message);
  }
  projection.settle(success);
  const raw = projection.snapshot();
  assert.equal(raw.content, expected);
  assert.equal(raw.layout.status, 'available');
  assert.ok(readMessageOutputLayout(raw.layout));
  assert.equal(replacements, 0);
  const final = projection.snapshot(raw.content.trimEnd());
  assert.equal(final.content, expected.trimEnd());
  assert.equal(final.layout.status, 'available');
  assert.equal(final.layout.basis, 'successful_turn_last_tool');
  assert.ok(readMessageOutputLayout(final.layout));
});

test('trimmed display ranges remain contiguous and retain all tool references', () => {
  for (const [before, answer] of [
    ['  Earlier  ', 'Answer.\n'],
    ['\n\n', 'Answer.\n'],
    ['  Earlier', '\nAnswer.\n'],
  ]) {
    const projection = legacy(before, answer);
    const raw = projection.snapshot();
    for (const content of [raw.content.trim(), raw.content.trimEnd()]) {
      const result = projection.snapshot(content);
      const layout = readMessageOutputLayout(result.layout);
      assert.equal(layout?.status, 'available');
      if (layout?.status !== 'available') throw new Error('Finalized boundary missing');
      assert.equal(layout.contentRevision.length, content.length);
      assert.equal(layout.runs.map((run) => content.slice(run.start, run.end)).join(''), content);
      assert.deepEqual(
        layout.order.filter((ref) => ref.kind === 'tool'),
        raw.layout.status === 'available' ? raw.layout.order.filter((ref) => ref.kind === 'tool') : [],
      );
      assert.ok(layout.runs.every((run) => run.end > run.start));
    }
  }
});

test('non-whitespace rewrites, incomplete turns and whole-body replacements remain unproven', () => {
  const projection = legacy('Earlier', 'Answer.\n');
  assert.equal(projection.snapshot('Earlier\n\nChanged answer.').layout.status, 'unavailable');
  projection.settle({ ...success, succeeded: false });
  assert.equal(projection.snapshot(projection.snapshot().content.trimEnd()).layout.status, 'unavailable');
  projection.text({ type: 'text', catId, timestamp: 6, textMode: 'replace', content: 'Replacement.\n' });
  projection.settle(success);
  assert.equal(projection.snapshot('Replacement.').layout.status, 'unavailable');
});

test('native phase layouts keep their existing strict content-revision behavior', () => {
  const projection = new RoutingMessageOutputProjection(owner);
  projection.text({
    type: 'text',
    catId,
    timestamp: 1,
    content: 'Answer.\n',
    outputMessage: {
      provider: 'codex',
      runtimeSessionId: 'native',
      turnId: 'native-turn',
      nativeId: 'answer',
      channel: 'final',
      complete: true,
      textMode: 'replace',
    },
  });
  projection.settle({ succeeded: true, nativePhases: true });
  assert.equal(projection.snapshot().layout.status, 'available');
  assert.equal(projection.snapshot('Answer.').layout.status, 'unavailable');
});
