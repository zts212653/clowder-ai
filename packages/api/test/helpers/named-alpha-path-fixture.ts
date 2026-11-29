import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { namedAlphaEnvironment } from '../../../../scripts/lib/alpha-coordinates.mjs';

// Real named API processes have one immutable tuple, including their pooled SQLite children.
// Recreate files between cases while keeping that tuple stable within this test process.
let processRoot: string | undefined;

export function namedAlphaPathFixture(t: { after(callback: () => Promise<void>): void }) {
  if (!processRoot) processRoot = realpathSync(mkdtempSync(join(tmpdir(), 'named-consumer-')));
  const root = processRoot;
  const main = join(root, 'main');
  const alpha = join(root, 'alpha');
  const data = join(alpha, '.cat-cafe');
  const outside = join(root, 'synthetic-outside');
  for (const p of [join(main, 'docs'), data, outside]) mkdirSync(p, { recursive: true });
  const env = namedAlphaEnvironment({
    v: 1,
    instance: 'consumer-fixture',
    mainRoot: main,
    alphaRoot: alpha,
    branch: 'alpha/consumer-fixture-main-sync',
    targetSha: 'a'.repeat(40),
    ports: { frontend: 5511, api: 5512, preview: 5611, redis: 15398 },
  });
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const disposers: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  return { root, main, alpha, data, outside, env, disposers, write };
}
