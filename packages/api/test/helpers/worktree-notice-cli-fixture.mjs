import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../../../scripts/lib/worktree-finish-fixture.mjs';

/** Isolate the GitHub executable used by the inventory subprocess in these Git fixtures. */
export function worktreeNoticeQueryEnv(f, head = null) {
  git(f.repo, 'config', 'remote.origin.url', 'https://github.com/fixture/repo.git');
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const gh = join(bin, 'gh');
  writeFileSync(
    gh,
    `#!/usr/bin/env node
    const head = ${JSON.stringify(head)};
    const args = process.argv.slice(2);
    if (args[0] === 'repo') console.log('fixture/repo');
    else if (args.some((arg) => arg.endsWith('/pulls'))) console.log('[]');
    else if (args.includes('--paginate')) console.log(head);
    else console.log(JSON.stringify({base:{repo:{full_name:'fixture/repo'},ref:'main'},state:'closed',merged:true,head:{sha:head},merge_commit_sha:head,commits:1,html_url:'https://github.com/fixture/repo/pull/42'}));
  `,
  );
  chmodSync(gh, 0o700);
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, CAT_CAFE_DATA_DIR: join(f.root, 'data') };
  if (process.platform === 'win32') {
    // Windows execFileSync does not interpret a shebang. Route only the child process's fake gh to Node.
    const preload = join(bin, 'fixture-gh.cjs');
    writeFileSync(
      preload,
      `const cp = require('node:child_process');
      const original = cp.execFileSync;
      cp.execFileSync = (file,args,opts) => file === 'gh' ? original(process.execPath,[${JSON.stringify(gh)},...args],opts) : original(file,args,opts);
      require('node:module').syncBuiltinESMExports();`,
    );
    env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  }
  return env;
}
