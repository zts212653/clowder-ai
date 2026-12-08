import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { invalidateCliCommand, resolveCliCommand } from '../../src/utils/cli-resolve.js';

export const nativeId = '11111111-1111-4111-8111-111111111111';

export async function installSyntheticCodex(t, root) {
  const bin = join(root, 'bin');
  const prefix = join(root, 'launches.ndjson');
  const script = join(bin, 'synthetic-codex.cjs');
  await mkdir(bin);
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const nativeId = ' + JSON.stringify(nativeId) + ';',
      'const receipt = ' + JSON.stringify(prefix) + ';',
      'const args = process.argv.slice(2);',
      'const cwd = process.cwd();',
      'const home = process.env.CODEX_HOME;',
      'const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");',
      'const provider = /^model_provider="([^"]+)"/m.exec(config)?.[1] ?? "openai";',
      'const envKey = /^env_key="([^"]+)"/m.exec(config)?.[1];',
      'const fileBearerPresent = /^experimental_bearer_token="fixture-only"/m.test(config);',
      'const receiptLine = value => fs.appendFileSync(receipt, JSON.stringify(value) + "\\n");',
      'receiptLine({ channel: args[0], cwd, home, provider, fileBearerPresent, envKeyPresent: !!envKey && !!process.env[envKey], apiKeyPresent: !!process.env.OPENAI_API_KEY, roguePresent: !!process.env.FIXTURE_AMBIENT_UNRELATED, forcedProvider: args.find(arg => arg.startsWith("model_provider=")), ignoredConfig: args.includes("--ignore-user-config"), modelOverride: args.includes("--model"), resume: args[1] === "resume" ? args[2] : null });',
      'const send = value => console.log(JSON.stringify(value));',
      'process.stdin.resume();',
      'process.stdin.once("end", () => {',
      '  send({ type: "thread.started", thread_id: nativeId });',
      '  send({ type: "turn.completed" });',
      '});',
    ].join('\n'),
  );
  const command = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  await writeFile(
    command,
    process.platform === 'win32'
      ? '@node "%~dp0\\synthetic-codex.cjs" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n',
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  invalidateCliCommand('codex');
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    invalidateCliCommand('codex');
  });
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(command), 'never run the installed Codex');
  return {
    script,
    async readReceipts() {
      return (await readFile(prefix, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
  };
}
