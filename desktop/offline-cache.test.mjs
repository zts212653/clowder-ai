import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import {
  electronCacheKey,
  electronFileName,
  seedElectronArchive,
  sha256File,
  verifyElectronArchive,
} from './scripts/offline-cache.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clowder-offline-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storedZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(value);
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

test('Electron cache key matches @electron/get directory hashing', () => {
  assert.equal(electronFileName('35.7.5'), 'electron-v35.7.5-win32-x64.zip');
  assert.equal(electronCacheKey('35.7.5', {}), 'f71d58b9535ad2f1d90f09dd91a30fea648c4fe7e710e38a47d6983edd09e53f');
});

test('seedElectronArchive verifies checksums and seeds the @electron/get cache key', (t) => {
  const root = tempDir(t);
  const zipPath = join(root, 'electron-v35.7.5-win32-x64.zip');
  writeFileSync(
    zipPath,
    storedZip({
      'electron.exe': 'electron fixture',
      version: '35.7.5\n',
    }),
  );
  const checksumsPath = join(root, 'checksums.json');
  writeFileSync(
    checksumsPath,
    JSON.stringify({
      electron: {
        file: 'electron-v35.7.5-win32-x64.zip',
        version: '35.7.5',
        sizeBytes: readFileSync(zipPath).length,
        sha256: sha256File(zipPath),
      },
    }),
  );
  const cacheRoot = join(root, 'work', 'electron-cache');

  const first = seedElectronArchive({
    version: '35.7.5',
    zipPath,
    cacheRoot,
    checksumsPath,
    env: {},
  });
  assert.equal(first.seeded, true);
  assert.equal(first.checksumSource, 'checksums.json');
  assert.equal(first.cacheKey, electronCacheKey('35.7.5', {}));
  assert.equal(first.cachePath, join(cacheRoot, first.cacheKey, 'electron-v35.7.5-win32-x64.zip'));
  assert.equal(sha256File(first.cachePath), first.sha256);
  assert.equal(sha256File(zipPath), first.sha256);

  const second = seedElectronArchive({
    version: '35.7.5',
    zipPath,
    cacheRoot,
    checksumsPath,
    env: {},
  });
  assert.equal(second.seeded, false);
  assert.equal(second.cachePath, first.cachePath);
});

test('verifyElectronArchive validates zip structure without a checksum manifest', (t) => {
  const root = tempDir(t);
  const zipPath = join(root, 'electron-v35.7.5-win32-x64.zip');
  writeFileSync(
    zipPath,
    storedZip({
      'electron.exe': 'electron fixture',
      version: '35.7.5\n',
    }),
  );
  const verified = verifyElectronArchive({ version: '35.7.5', zipPath, env: {} });
  assert.equal(verified.checksumSource, 'zip-structure');
  assert.equal(verified.sizeBytes, readFileSync(zipPath).length);
  assert.equal(verified.sha256, sha256File(zipPath));
});

test('a checksum mismatch rejects the Electron archive before seeding', (t) => {
  const root = tempDir(t);
  const zipPath = join(root, 'electron-v35.7.5-win32-x64.zip');
  writeFileSync(
    zipPath,
    storedZip({
      'electron.exe': 'electron fixture',
      version: '35.7.5\n',
    }),
  );
  const checksumsPath = join(root, 'checksums.json');
  writeFileSync(
    checksumsPath,
    JSON.stringify({
      electron: {
        file: 'electron-v35.7.5-win32-x64.zip',
        version: '35.7.5',
        sizeBytes: readFileSync(zipPath).length,
        sha256: '0'.repeat(64),
      },
    }),
  );

  assert.throws(
    () =>
      seedElectronArchive({
        version: '35.7.5',
        zipPath,
        cacheRoot: join(root, 'cache'),
        checksumsPath,
        env: {},
      }),
    /SHA-256 mismatch/,
  );
  assert.equal(readFileSync(zipPath, 'utf8').length > 0, true);
});
