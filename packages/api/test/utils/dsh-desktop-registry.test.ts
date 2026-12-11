import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDshDesktopInstallLocation, parseDshDesktopRegistryKeys } from '../../src/utils/dsh-desktop-launch.js';

const hkcuHit = [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{DSH-HKCU}',
  '    DisplayName    REG_SZ    DeepSeek Harness',
  '    InstallLocation    REG_EXPAND_SZ    G:\\DeepSeek Harness',
  '',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other',
  '    DisplayName    REG_SZ    Other App',
  '    InstallLocation    REG_SZ    C:\\Other',
].join('\r\n');

const hklmHit = [
  'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{DSH-HKLM}',
  '    DisplayName    REG_SZ    DeepSeek Harness',
  '    InstallLocation    REG_SZ    D:\\Apps\\DeepSeek Harness',
].join('\n');

test('reg.exe parsing finds HKCU and HKLM DisplayName keys', () => {
  assert.deepEqual(parseDshDesktopRegistryKeys(hkcuHit), [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{DSH-HKCU}',
  ]);
  assert.deepEqual(parseDshDesktopRegistryKeys(hklmHit), [
    'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{DSH-HKLM}',
  ]);
});

test('reg.exe parsing ignores unrelated values and non-DisplayName hits', () => {
  const unrelated = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other',
    '    DisplayName    REG_SZ    Other App',
    '    UninstallString    REG_SZ    C:\\DeepSeek Harness\\uninstall.exe',
  ].join('\r\n');
  assert.deepEqual(parseDshDesktopRegistryKeys(unrelated), []);
  assert.deepEqual(parseDshDesktopRegistryKeys(''), []);
  assert.deepEqual(
    parseDshDesktopRegistryKeys(
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other\r\n    InstallLocation    REG_SZ    G:\\DeepSeek Harness',
    ),
    [],
  );
  assert.deepEqual(
    parseDshDesktopRegistryKeys(
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Case\r\n    DisplayName    REG_SZ    deepseek harness',
    ),
    ['HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Case'],
  );
});

test('reg.exe parsing preserves InstallLocation paths with spaces', () => {
  assert.equal(parseDshDesktopInstallLocation(hkcuHit), 'G:\\DeepSeek Harness');
  assert.equal(parseDshDesktopInstallLocation(hklmHit), 'D:\\Apps\\DeepSeek Harness');
  assert.equal(
    parseDshDesktopInstallLocation(
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\X\r\n    DisplayName    REG_SZ    DeepSeek Harness',
    ),
    undefined,
  );
  assert.equal(parseDshDesktopInstallLocation(''), undefined);
});
