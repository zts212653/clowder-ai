import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { projectAgentAdapterProcess } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-transport.js';
import { createAgentAdapterSessionProvider } from '../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import { ModuleExecutionWorker } from '../dist/domains/plugin/execution-worker/client.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { loadCodexFixturePackage } from './helpers/declared-codex-exec.js';

const exporter = new InMemorySpanExporter();
const otel = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
otel.register();
after(() => otel.shutdown());

async function waitForFixtureProcessExit(pid) {
  const deadline = AbortSignal.timeout(2_000);
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return;
    }
    await delay(25, undefined, { signal: deadline }).catch(() => {
      assert.fail('the fixture child must stop while its completion gate remains closed');
    });
  }
}

for (const ending of ['completion', 'iterator return', 'caller abort'])
  test(`ordinary Codex CLI delivers a safe liveness warning before ${ending}`, { timeout: 90_000 }, async (t) => {
    const { packageRoot, manifest } = await loadCodexFixturePackage(t);
    const entry = manifest.adapters.find(({ id }) => id === 'codex');
    const lease = await new ModuleExecutionWorker().lease('codex-liveness');
    t.after(() => lease.close());
    const runtime = await (await lease.call('definition', join(packageRoot, 'src', 'index.mjs'), {})).start();
    const windows = process.platform === 'win32';
    const cwd = await createAgentLaunchHome();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const profileHome = await createAgentLaunchHome(cwd);
    const command = join(cwd, windows ? 'codex.cmd' : 'codex');
    const fixture = join(cwd, windows ? 'fixture-codex.js' : 'codex');
    const gate = join(cwd, 'finish-cli');
    const markerGate = join(cwd, 'emit-stdout-marker');
    const timedOut = join(cwd, 'fixture-timed-out');
    const receipt = join(cwd, 'child-pid');
    const stdoutMarker = 'fixture-sensitive-stdout-type';
    const priorPath = process.env.PATH;
    process.env.PATH = cwd + delimiter + (priorPath ?? '');
    invalidateCliCommand('codex');
    t.after(() => {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      invalidateCliCommand('codex');
    });
    if (windows) await writeFile(command, '@node "%~dp0\\fixture-codex.js" %*\r\n');
    await writeFile(
      fixture,
      [
        ...(windows ? [] : ['#!/usr/bin/env node']),
        "const { existsSync, writeFileSync } = await import('node:fs');",
        `const gate = ${JSON.stringify(gate)};`,
        `writeFileSync(${JSON.stringify(receipt)}, String(process.pid));`,
        "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
        "send({ type: 'thread.started', thread_id: '07b2f560-4969-46e0-b72d-83a7ffe66723' });",
        "send({ type: 'turn.started', turn_id: 'turn' });",
        'process.stdin.resume();',
        'const timeout = setTimeout(() => { writeFileSync(' +
          JSON.stringify(timedOut) +
          ", 'timeout'); process.exit(73); }, 30_000);",
        'let markerSent = false;',
        'const finish = setInterval(() => {',
        `  if (!markerSent && existsSync(${JSON.stringify(markerGate)})) {`,
        `    send({ __livenessWarning: true, type: ${JSON.stringify(stdoutMarker)}, level: 'suspected_stall', state: 'dead', processAlive: false, silenceDurationMs: 0 });`,
        '    markerSent = true;',
        '  }',
        '  if (!existsSync(gate)) return;',
        '  clearInterval(finish);',
        '  clearTimeout(timeout);',
        "  send({ type: 'item.completed', item: { type: 'agent_message', id: 'fixture-answer', text: 'resumed after silence' } });",
        "  send({ type: 'turn.completed' });",
        '}, 15);',
      ].join('\n'),
      { mode: 0o700 },
    );
    assert.equal(await realpath(resolveCliCommand('codex')), await realpath(command));

    const catId = 'codex-liveness-fixture';
    const instance = { packageDigest: 'fixture', lifecycleRevision: 1 };
    const transport = createAgentLaunchTransport({
      activation: t.signal,
      packageDigest: instance.packageDigest,
      packageRoot,
      plans: entry.launchPlan,
      managedProfile: { scope: 'member', implementation: 'official.agent-codex/codex' },
      readAuthority: async () => ({ instance, lifetime: t.signal }),
      assertMember() {},
      async invoke(action, params, signal, ports) {
        const projected = projectAgentAdapterPorts(entry, action, signal, ports);
        const nativeRuntime = projected?.openProcess
          ? { ...projected, openProcess: projectAgentAdapterProcess(projected.openProcess, signal, t.signal) }
          : projected;
        return runtime.actions['codex.' + action](params, { signal, nativeRuntime });
      },
    });
    const provider = createAgentAdapterSessionProvider(
      {
        catId,
        portableRef: 'plugin:official.agent-codex/codex',
        preparedInputRuntime: { provider: 'openai', carrier: 'exec_json', protocol: 'exec_json' },
        recordsPreparedInput: () => true,
        invoke: (action, params, signal, context) => transport(action, params, signal, context),
      },
      t.signal,
      { nativeLivenessWarnings: true },
    );
    const bridge = new AgentSessionBridgeService({
      catId,
      provider,
      passHostOptions: true,
      resolveHostSession: () => ({ sessionId: 'fixture-host' }),
    });
    const caller = new AbortController();
    const parentSpan =
      ending === 'completion' ? otel.getTracer('ordinary-codex-fixture').startSpan('cat_cafe.invocation') : undefined;
    const events = bridge
      .invoke('fixture prompt', {
        workingDirectory: cwd,
        invocationId: 'fixture-turn',
        signal: caller.signal,
        parentSpan,
        nativeAccountHome: { path: profileHome },
        systemPrompt: 'fixture instructions',
        executionPreferences: { clientId: 'openai', carrier: 'cli', nativeAuthentication: true },
        livenessProbe: { sampleIntervalMs: 30, softWarningMs: 125, stallWarningMs: 30_000 },
      })
      [Symbol.asyncIterator]();

    try {
      let opened = (await events.next()).value;
      while (opened?.type === 'liveness_signal') opened = (await events.next()).value;
      assert.equal(opened?.type, 'session_init', opened?.error);
      await delay(25);
      const markerReleasedAt = Date.now();
      await writeFile(markerGate, '');
      let warning = (await events.next()).value;
      assert.equal(warning?.type, 'liveness_signal', warning?.error);
      let content = JSON.parse(warning.content);
      while (content.lastEventAt == null || content.lastEventAt < markerReleasedAt) {
        warning = (await events.next()).value;
        assert.equal(warning?.type, 'liveness_signal', warning?.error);
        content = JSON.parse(warning.content);
      }
      assert.equal(content.type, 'liveness_warning');
      assert.equal(content.level, 'alive_but_silent');
      assert.equal(content.processAlive, true);
      assert.ok(content.silenceDurationMs >= 125);
      assert.ok(content.firstEventAt <= content.lastEventAt);
      if (ending !== 'completion') {
        const pid = Number(await readFile(receipt, 'ascii'));
        assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
        assert.equal(process.kill(pid, 0), true, 'fixture process must still be alive at the warning');
        if (ending === 'iterator return') {
          const closed = await Promise.race([
            events.return(),
            delay(windows ? 12_000 : 3_000, undefined, { ref: false }),
          ]);
          assert.deepEqual(closed, { done: true, value: undefined });
        } else {
          caller.abort();
          const drained = await Array.fromAsync({ [Symbol.asyncIterator]: () => events });
          assert.deepEqual(
            drained.map(({ type, providerOutcome, providerTeardown }) => [type, providerOutcome, providerTeardown]),
            [['done', 'cancelled', undefined]],
          );
        }
        await waitForFixtureProcessExit(pid);
        await assert.rejects(readFile(timedOut), { code: 'ENOENT' });
        assert.deepEqual(
          await runtime.actions['codex.cancel']({
            sessionId: 'fixture-host',
            invocationId: 'fixture-turn',
            reason: 'abort',
          }),
          { ok: false, code: 'turn_ended' },
        );
        return;
      }
      assert.equal(warning.content.includes(stdoutMarker), false, 'the warning must omit the synthetic stdout marker');
      assert.equal(Object.hasOwn(content, 'lastEventType'), false, 'the Host must omit a provider stdout label');
      await writeFile(gate, '');
      const remainder = await Array.fromAsync({ [Symbol.asyncIterator]: () => events });
      assert.deepEqual(
        remainder.map(({ type, content }) => [type, content]),
        [
          ['text', 'resumed after silence'],
          ['done', undefined],
        ],
      );
      assert.equal(remainder.at(-1)?.providerOutcome, 'completed');
      const cliSpan = exporter.getFinishedSpans().find((span) => span.name === 'cat_cafe.cli_session');
      assert.ok(cliSpan, 'the real ordinary Codex launch must emit a cli_session span');
      assert.equal(cliSpan.parentSpanContext.spanId, parentSpan.spanContext().spanId);
      assert.equal(cliSpan.spanContext().traceId, parentSpan.spanContext().traceId);
    } finally {
      parentSpan?.end();
      await writeFile(gate, '');
      await events.return();
      await bridge.releaseAll('fixture ended');
    }
  });
