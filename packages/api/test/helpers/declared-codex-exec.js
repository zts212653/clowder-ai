import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { projectAgentAdapterPorts } from '../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { projectAgentAdapterProcess } from '../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentLaunchHome } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-transport.js';
import { agentNativeEffectScripts } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-native-effect-scripts.js';
import { ModuleExecutionWorker } from '../../dist/domains/plugin/execution-worker/client.js';
import { officialAgentArchiveFixture } from './official-agent-archive-fixture.js';

export async function loadCodexFixturePackage(t) {
  let packageRoot = process.env.CLOWDER_TEST_CODEX_PLUGIN_SOURCE;
  if (packageRoot) {
    packageRoot = await realpath(packageRoot);
  } else {
    const parent = await createAgentLaunchHome();
    t.after(() => rm(parent, { recursive: true, force: true }));
    packageRoot = parent;
    const { admission } = officialAgentArchiveFixture('official.agent-codex', 'codex');
    const { version, packageDigest } = admission.packageRecord;
    const archive = fileURLToPath(
      new URL(
        '../../src/domains/plugin/bundled-packages/official.agent-codex/' + version + '/package.tgz',
        import.meta.url,
      ),
    );
    assert.equal(
      'sha512-' +
        createHash('sha512')
          .update(await readFile(archive))
          .digest('base64'),
      packageDigest,
    );
    await promisify(execFile)('tar', ['-xf', archive, '-C', packageRoot, '--strip-components', '1'], {
      windowsHide: true,
    });
  }
  const manifest = agentAdapterDeclaration.parse(
    JSON.parse(await readFile(join(packageRoot, 'agent-adapter-v2.json'), 'utf8')),
  );
  return { packageRoot, manifest };
}

export async function signedCodexAppServerArgs(t, launch, env) {
  const { packageRoot } = await loadCodexFixturePackage(t);
  const { applyLaunchRecipe } = await import(
    pathToFileURL(join(packageRoot, 'src', 'app-server', 'launch-recipe.mjs')).href
  );
  return applyLaunchRecipe(launch.args, launch.recipe, env ?? { ...launch.env });
}

export async function loadCodexEffectGuard(t) {
  const { packageRoot } = await loadCodexFixturePackage(t);
  const { buildCodexNativeEffectGuardArgs, ...guard } = await import(
    pathToFileURL(join(packageRoot, 'src', 'app-server', 'native-effect-guard.mjs')).href
  );
  return {
    ...guard,
    buildCodexNativeEffectGuardArgs: (options) =>
      buildCodexNativeEffectGuardArgs({ ...agentNativeEffectScripts(), ...options }),
  };
}

export async function loadCodexControlAccount(t) {
  const { packageRoot } = await loadCodexFixturePackage(t);
  const { verifyControlAccount } = await import(
    pathToFileURL(join(packageRoot, 'src', 'app-server', 'control-account.mjs')).href
  );
  return verifyControlAccount;
}

export async function declaredCodexExecFixture(t, { worker = false } = {}) {
  const { packageRoot, manifest } = await loadCodexFixturePackage(t);
  const { runDeclaredExec } = await import(pathToFileURL(join(packageRoot, 'src', 'declared-exec.mjs')).href);
  const entry = manifest.adapters.find(({ id }) => id === 'codex');
  const plans = entry.launchPlan;
  assert.ok(plans?.length);
  const instance = { packageDigest: 'source-test', lifecycleRevision: 1 };
  let nativeBinding;
  let active;
  if (worker) {
    const lease = await new ModuleExecutionWorker().lease('declared-codex-exec');
    t.after(() => lease.close());
    active = await (await lease.call('definition', join(packageRoot, 'src', 'index.mjs'), {})).start();
  }
  const transport = createAgentLaunchTransport({
    activation: t.signal,
    packageDigest: instance.packageDigest,
    packageRoot,
    plans,
    managedProfile: { scope: 'member', implementation: 'official.agent-codex/codex' },
    readAuthority: async () => ({ instance, lifetime: t.signal }),
    assertMember() {},
    async invoke(action, input, signal, ports) {
      if (active) {
        const projected = projectAgentAdapterPorts(entry, action, signal, ports);
        const nativeRuntime = projected?.openProcess
          ? { ...projected, openProcess: projectAgentAdapterProcess(projected.openProcess, signal, t.signal) }
          : projected;
        const result = await active.actions['codex.' + action](input, { nativeRuntime, signal });
        if (action !== 'startTurn') return result;
        const events = [];
        for await (const event of result) {
          if (event.type === 'native_bound') await nativeBinding?.(event.nativeSessionId);
          events.push(event);
        }
        return events;
      }
      if (action === 'openSession') return ports.prepare({ hostSessionId: input.sessionId }, signal);
      if (action !== 'startTurn') return;
      const frames = [];
      const prepared = await ports.prepare({ hostSessionId: input.sessionId }, signal);
      const plan = prepared.scopedMcpServer
        ? 'codex-exec-scoped'
        : prepared.readOnly
          ? 'codex-exec-readonly'
          : 'codex-exec';
      for await (const frame of runDeclaredExec(input, ports, signal, plan)) {
        if (frame.kind === 'record' && frame.value?.type === 'thread.started')
          await nativeBinding?.(frame.value.thread_id);
        frames.push(frame);
      }
      return frames;
    },
  });
  const open = (session, context) => transport('openSession', session, t.signal, { ...context, action: 'openSession' });
  const turn = (session, context) =>
    transport('startTurn', session, t.signal, {
      recordPreparedWorkerTurn: async () => {},
      onNativeBound(fn) {
        nativeBinding = fn;
      },
      ...context,
      action: 'startTurn',
    });
  const release = (session) => transport('release', { sessionId: session.sessionId, reason: 'complete' }, t.signal);
  return { open, turn, release };
}
