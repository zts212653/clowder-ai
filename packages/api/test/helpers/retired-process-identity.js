import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readWin32ProcessIdentity } from '../../dist/domains/plugin/declared/agent-adapter/native-profile-lease/win32-process-identity.js';
import { readUnixProcessSnapshotSync } from '../../dist/utils/cli-process-ownership.js';
import { queryWindowsJobStopEvidence } from '../../dist/utils/windows-job-queries.js';
import { prepareWindowsProviderHost } from '../../dist/utils/windows-provider-host.js';

/** A real, reaped PID is observable as absent; an out-of-range PID is only unknown. */
export async function retiredProfileOwnerEvidence(t, dataDir) {
  if (process.platform === 'win32') {
    const host = await prepareWindowsProviderHost({ dataDir });
    t.after(() => host.close());
    const { apiPid, jobName, sessionId } = host.job;
    const identity = await readWin32ProcessIdentity(apiPid);
    assert.ok(identity, 'the provider host has a verifiable birth identity');
    assert.equal((await queryWindowsJobStopEvidence(host.job)).verdict, 'present');
    assert.equal((await host.close()).verdict, 'absent');
    assert.equal(await readWin32ProcessIdentity(apiPid), null);
    return { identity, windowsCarrierJobs: [{ jobName, sessionId }] };
  }
  const child = spawn(
    process.execPath,
    ['-e', "process.send('ready'); process.on('message', () => process.exit(0));"],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  await once(child, 'message');
  const identity = readUnixProcessSnapshotSync({ pids: [child.pid] })?.get(child.pid);
  assert.ok(identity);
  const exited = once(child, 'exit');
  child.send('exit');
  await exited;
  assert.equal(readUnixProcessSnapshotSync({ pids: [identity.pid] })?.has(identity.pid), false);
  return { identity };
}
