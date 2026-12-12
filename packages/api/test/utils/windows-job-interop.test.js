/**
 * #DEF-002: the provider host must not fail every turn when Add-Type's compiler path is unavailable.
 *
 * Two independent protections are covered here:
 *  - a source build loads the precompiled interop DLL with `Add-Type -LiteralPath`, so the runtime
 *    never enters CodeDom's temp-directory/ACE path under a restricted token;
 *  - if the interop still cannot load, the host reports `degraded` and the provider can run without
 *    a kernel job instead of being rejected before launch, while the real reason keeps its UTF-8
 *    Chinese text.
 */

import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

const NATIVE_MODULE = new URL('../../dist/utils/windows-job-native.js', import.meta.url);
const PROVIDER_HOST_MODULE = new URL('../../dist/utils/windows-provider-host.js', import.meta.url);

function copyNativeModule(root) {
  mkdirSync(join(root, 'utils'), { recursive: true });
  const target = join(root, 'utils', 'windows-job-native.js');
  copyFileSync(NATIVE_MODULE, target);
  return pathToFileURL(target).href;
}

test('a source build loads the precompiled interop and never compiles with Add-Type', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'def002-built-interop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'native'), { recursive: true });
  const dll = join(root, 'native', 'ClowderJobInterop.dll');
  writeFileSync(dll, '');
  const { jobOwnerScript, jobQueryScript, WINDOWS_VOLUME_INTEROP } = await import(copyNativeModule(root));
  const owner = jobOwnerScript({
    targetPid: 1,
    expectedScript: 'host.js',
    jobName: 'Local\\ClowderProviderJob-test',
    ownerRecordPath: join(root, 'owner.json'),
    controllerPid: 1,
  });
  for (const script of [owner, jobQueryScript(['Local\\ClowderProviderJob-test']), WINDOWS_VOLUME_INTEROP]) {
    assert.match(script, /\[Reflection\.Assembly\]::Load/);
    assert.ok(script.includes(dll.replaceAll("'", "''")), 'the script names the built assembly');
    assert.doesNotMatch(script, /Add-Type -TypeDefinition/);
  }
  // The helper keeps Chinese diagnostics readable and marks an unloadable interop distinctly.
  assert.match(owner, /\[Console\]::OutputEncoding = \[Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(owner, /JOB_FAILED_INTEROP_UNAVAILABLE/);
  assert.equal(owner.match(/Get-CimInstance Win32_Process/g)?.length, 1, 'one query reads the provider and its parent');
  assert.match(owner, /-Property ProcessId,ParentProcessId,CommandLine,CreationDate/);
  assert.match(owner, /\$targetRow\.ParentProcessId -ne \$ControllerPid/);
  assert.match(owner, /\$controllerRow\.CreationDate\.ToUniversalTime\(\)\.ToString\('o'\)/);
});

test('without a built DLL the source checkout keeps the Add-Type fallback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'def002-source-interop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { jobOwnerScript } = await import(copyNativeModule(root));
  const script = jobOwnerScript({
    targetPid: 1,
    expectedScript: 'host.js',
    jobName: 'Local\\ClowderProviderJob-test',
    ownerRecordPath: join(root, 'owner.json'),
  });
  assert.match(script, /Add-Type -TypeDefinition/);
  assert.doesNotMatch(script, /Add-Type -LiteralPath/);
  assert.doesNotMatch(script, /\[Reflection\.Assembly\]::Load/);
});

function fakeHost(message) {
  const host = new EventEmitter();
  host.pid = 4242;
  host.exitCode = null;
  host.signalCode = null;
  host.connected = true;
  host.stdin = new EventEmitter();
  host.stdout = new EventEmitter();
  host.stderr = new EventEmitter();
  host.send = (request, callback) => {
    setImmediate(() => host.emit('message', { type: 'held-cwd', path: request.path }));
    callback?.();
  };
  host.kill = () => {
    if (host.exitCode !== null) return;
    host.exitCode = 1;
    host.emit('exit', 1, null);
  };
  setImmediate(() => host.emit('message', message));
  return host;
}

test('an Add-Type privilege failure keeps its UTF-8 Chinese diagnostic in the host error', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'def002-failed-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { prepareWindowsProviderHost } = await import(PROVIDER_HOST_MODULE.href);
  await assert.rejects(
    prepareWindowsProviderHost({
      dataDir,
      spawnHost: () =>
        fakeHost({ type: 'failed', reason: 'JOB_FAILED_EXIT:1:客户端没有所需的特权，无法编译 Add-Type' }),
    }),
    /客户端没有所需的特权/,
  );
});

test('an unavailable interop degrades the host and still reports a settled close', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'def002-degraded-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { prepareWindowsProviderHost } = await import(PROVIDER_HOST_MODULE.href);
  const host = await prepareWindowsProviderHost({
    dataDir,
    spawnHost: () =>
      fakeHost({
        type: 'degraded',
        reason: 'JOB_FAILED_INTEROP_UNAVAILABLE:客户端没有所需的特权，无法编译 Add-Type',
      }),
  });
  assert.equal(host.job, undefined, 'a degraded host owns no kernel job');
  assert.match(host.degradedReason ?? '', /客户端没有所需的特权/);
  const evidence = await host.close();
  assert.equal(evidence.verdict, 'absent');
  assert.match(evidence.reason, /windows_provider_job_unavailable/);
});

test('only interop failures permit degradation', async () => {
  const { isInteropUnavailableReason } = await import(NATIVE_MODULE.href);
  assert.equal(isInteropUnavailableReason('JOB_FAILED_INTEROP_UNAVAILABLE:reason'), true);
  assert.equal(isInteropUnavailableReason('JOB_FAILED_INTEROP_LOAD'), true);
  assert.equal(isInteropUnavailableReason('JOB_FAILED_EXIT:12'), true);
  assert.equal(isInteropUnavailableReason('JOB_FAILED_NOT_OUR_PROCESS'), false);
  assert.equal(isInteropUnavailableReason('JOB_FAILED_ASSIGN 5'), false);
});
