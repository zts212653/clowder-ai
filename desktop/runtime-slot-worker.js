// Runs off the Electron event loop. Only the installed shell supplies this
// module and its tar implementation, never the candidate runtime.
const { parentPort, workerData } = require('node:worker_threads');
const { extractRuntimeArchive, hashInventory, resolveTar, walkTree } = require('./scripts/fast-runtime-archive.cjs');

async function inspect() {
  const { archive, root, installRoot, expectedSha256 } = workerData;
  const extracted = archive
    ? await extractRuntimeArchive({ archive, expectedSha256, destination: root, tar: resolveTar({ installRoot }) })
    : undefined;
  const tree = extracted?.tree ?? walkTree(root);
  parentPort.postMessage({ sha256: hashInventory(tree), files: tree.files.length, bytes: tree.bytes });
}

inspect().catch((error) => parentPort.postMessage({ error: error.message, code: error.code }));
