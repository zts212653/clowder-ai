import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createAcp } from '../src/plugins/acp.mjs';
import { createNativePort } from '../src/plugins/native.mjs';

// The protocol peer exits after stdin EOF, but a short-lived child retains both pipes.
// Keep the child finite so a failed regression cannot leak a persistent process.
test('F01 completed ACP handshake can retire the peer while inherited output pipes stay open', async t => {
  const program = [
    "const { spawn } = require('node:child_process')",
    "process.stdin.once('data', data => {",
    "  const background = spawn(process.execPath, ['-e', 'setTimeout(()=>{},4400)'],",
    "    {stdio:['ignore','inherit','inherit'],windowsHide:true})",
    "  background.unref()",
    "  const result = {protocolVersion:1, agentCapabilities:{}}",
    "  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:JSON.parse(data).id,result})+'\\n')",
    "})",
    "process.stdin.once('end', () => process.exit(0))",
  ].join('\n');
  const before = process.env.SPIKE_EXEC_JSON;
  t.after(() => {
    if (before === undefined) delete process.env.SPIKE_EXEC_JSON;
    else process.env.SPIKE_EXEC_JSON = before;
  });
  process.env.SPIKE_EXEC_JSON = JSON.stringify({ fixture: [process.execPath, '-e', program] });
  const events = [];
  const port = createNativePort({
    adapter: { launchPlan: [], legacyAcp: { launchers: [{ executable: 'fixture', args: [] }] } },
    payload: { carrier: 'acp', workspace: process.cwd() },
    event: e => events.push({ ...e, at: performance.now() }), signal: AbortSignal.timeout(7000),
  });
  assert.equal((await port.inspect()).status, 'ready');
  const initialized = events.find(e => e.kind === 'acp.initialize');
  const elapsed = Math.round(performance.now() - initialized.at);
  t.diagnostic('handshake to readiness ' + elapsed + ' ms');
  assert.ok(elapsed < 2000, 'availability waited on a non-protocol child pipe');
  assert.equal(events.filter(e => e.kind === 'native.exit').length, 1);
  assert.equal(events.some(e => e.kind === 'native.terminate'), false);
});
test('F01 a confirmed ACP exit completes release independently of pipe close', async t => {
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  const exited = Promise.withResolvers();
  const closed = Promise.withResolvers();
  child.stdin.on('data', data => {
    const { id } = JSON.parse(data);
    child.stdout.write(JSON.stringify({ id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\n');
  });
  child.stdin.on('finish', () => exited.resolve({ code: 0 }));
  const timer = setTimeout(() => closed.resolve({ code: 0 }), 900);
  t.after(() => {
    clearTimeout(timer);
    child.stdout.end();
    child.stderr.end();
    closed.resolve({ code: 0 });
  });
  const acp = createAcp({ start: () => ({ child, exited: exited.promise, closed: closed.promise, terminate() {} }),
    payload: {}, signal: AbortSignal.timeout(3000), event() {} });
  const status = await acp.inspect();
  assert.equal(status.status, 'ready');
  assert.equal(child.stdout.destroyed, true, 'release must detach stdout after the peer is gone');
  assert.equal(child.stderr.destroyed, true, 'release must detach stderr after the peer is gone');
});
