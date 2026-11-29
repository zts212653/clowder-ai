import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { classifyShellSegment } from '../../../scripts/native-effect-shell-classifier.mjs';
import { isConstrainedSqliteRead } from '../../../scripts/native-effect-sqlite-classifier.mjs';
import { decideNativeHookPayload } from '../../../scripts/native-effect-target-guard.mjs';

// Incident 1003: command strings only. No SQLite process or database is opened.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'f306-sqlite-argv-')));
const ordinary = join(root, 'ordinary');
const runtime = join(root, 'cat-cafe-runtime');
for (const path of [ordinary, runtime]) mkdirSync(path);
after(() => rmSync(root, { recursive: true, force: true }));
const database = `${runtime}/evidence.sqlite`;

function admission(command, expected, effect) {
  for (const tool_name of ['Bash', 'exec_command']) {
    const decision = decideNativeHookPayload(
      { tool_name, cwd: ordinary, tool_input: { command, cmd: command } },
      { selfHost: () => ({ confidence: 'none' }) },
    );
    assert.equal(decision.decision, expected, `${command}: ${JSON.stringify(decision)}`);
    if (effect) assert.equal(decision.effect, effect, command);
  }
}

test('SQLite column display and equivalent output modes preserve constrained reads', () => {
  for (const mode of ['column', 'ascii', 'box', 'html', 'markdown', 'quote', 'table', 'tabs']) {
    for (const dash of ['-', '--']) {
      const command = `sqlite3 ${dash}readonly ${dash}header ${dash}${mode} ${database} 'SELECT 1'`;
      assert.equal(isConstrainedSqliteRead(command), true, command);
      assert.equal(classifyShellSegment(command), 'read', command);
      admission(command, 'allow', 'read');
    }
  }
  admission(`sqlite3 -column 'file:${database}?mode=ro' 'SELECT 1'`, 'allow', 'read');
});

test('resolved SQLite writes stay writes under execution prefixes', () => {
  for (const prefix of ['', 'time ', 'time -p ', '/usr/bin/time ', 'env LC_ALL=C ', 'nice -n 5 ', 'command ']) {
    const command = `${prefix}sqlite3 ${database} 'UPDATE facts SET value=1'`;
    assert.equal(classifyShellSegment(command), 'write', command);
    admission(command, 'deny', 'write');
  }
});

test('readonly mode and formatting never authorize SQL, extension, startup or output writes', () => {
  for (const prefix of ['', 'time ']) {
    for (const query of [
      'SELECT 1; DELETE FROM facts',
      "SELECT writefile('/tmp/export', 'data')",
      "SELECT load_extension('/tmp/extension')",
      '.output /tmp/export',
    ])
      admission(`${prefix}sqlite3 -readonly -column ${database} "${query}"`, 'deny', 'write');
    for (const option of ['-cmd ".shell touch /tmp/output"', '-init /tmp/startup.sql', '-unknown'])
      admission(`${prefix}sqlite3 -readonly -column ${option} ${database} 'SELECT 1'`, 'deny', 'write');
  }
  admission(`sqlite3 -readonly -column ${database} 'SELECT 1' > ${runtime}/export`, 'deny', 'write');
});

test('a queried SQLite program or quoted SQL text is data rather than an executed writer', () => {
  admission(`command -v sqlite3 ${database} 'UPDATE facts SET value=1'`, 'allow', 'read');
  admission(`printf '%s' "sqlite3 ${database} 'UPDATE facts SET value=1'"`, 'allow', 'read');
  const command = `time sqlite3 -readonly -column ${database} 'SELECT 1'`;
  // A child read does not certify its whole launcher. Preserve the ordinary unknown policy.
  admission(command, 'allow', 'unknown');
});
