import { resolve,sep } from 'node:path';
import { mkdirSync,realpathSync } from 'node:fs';
import assert from 'node:assert/strict';

const folder=process.env.SPIKE_EVIDENCE || 'm32';
assert.match(folder,/^m3[123](?:\/[a-zA-Z0-9_-]+)*$/);
export const evidenceRoot=resolve('reports',folder);
assert.ok(evidenceRoot.startsWith(resolve('reports')+sep));
mkdirSync(evidenceRoot,{recursive:true});
assert.equal(realpathSync(evidenceRoot),evidenceRoot);
