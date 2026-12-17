import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('only a desktop receipt declaring the DLL selects packaged interop for adoption and queries', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-job-interop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = 'dist/index.desktop.js';
  const asset = 'dist/native/ClowderJobInterop.dll';
  const jobName = 'Local\\ClowderApiJob-desktop';
  for (const hasInterop of [false, true]) {
    const dist = join(root, hasInterop ? 'new' : 'old');
    mkdirSync(join(dist, 'utils'), { recursive: true });
    writeFileSync(join(dist, 'index.desktop.js'), '');
    const receipt = hasInterop ? { entry, windowsJobInterop: { asset } } : { entry };
    writeFileSync(join(dist, 'desktop-bundle.json'), JSON.stringify(receipt));
    const native = join(dist, 'utils/windows-job-native.mjs');
    copyFileSync(new URL('../dist/utils/windows-job-native.js', import.meta.url), native);
    const { jobOwnerScript, jobQueryScript, WINDOWS_VOLUME_INTEROP } = await import(pathToFileURL(native).href);
    for (const script of [
      jobQueryScript([jobName]),
      jobOwnerScript({ jobName, targetPid: 1, expectedScript: 'host.js', ownerRecordPath: 'owner.json' }),
      WINDOWS_VOLUME_INTEROP,
    ]) {
      if (hasInterop) {
        assert.match(script, /\[Reflection\.Assembly\]::Load/);
        assert.match(script, /ClowderJobInterop\.dll/);
        assert.match(script, /JOB_FAILED_INTEROP_LOAD/);
        assert.doesNotMatch(script, /Add-Type -TypeDefinition/);
      } else {
        assert.match(script, /Add-Type -TypeDefinition/);
        assert.doesNotMatch(script, /Add-Type -LiteralPath/);
      }
    }
    if (!hasInterop) {
      assert.doesNotMatch(jobQueryScript([jobName]), /class ClowderVolumeIdentity/);
      assert.doesNotMatch(WINDOWS_VOLUME_INTEROP, /class ClowderJobInterop/);
    }
  }
});
