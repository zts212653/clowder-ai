import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassageVectorStore } from '../../dist/domains/memory/PassageVectorStore.js';

// Only the file-backed child serving this test's database pauses. Its actual KNN has already returned.
const directory = process.env.TEST_PASSAGE_KNN_BARRIER;
if (directory && process.send) {
  const search = PassageVectorStore.prototype.search;
  PassageVectorStore.prototype.search = function (vector, k) {
    const rows = search.call(this, vector, k);
    const armed = join(directory, 'armed');
    if (!existsSync(armed) || readFileSync(armed, 'utf8') !== this.db.name) return rows;
    renameSync(armed, join(directory, 'claimed'));
    writeFileSync(join(directory, 'knn-row-count'), String(rows.length));
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 3000;
    while (!existsSync(join(directory, 'write-completed'))) {
      if (Date.now() >= deadline) throw new Error('Fixture writer did not release the KNN boundary');
      Atomics.wait(gate, 0, 0, 3);
    }
    return rows;
  };
}
