import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const { pipe, token } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const ipc = connect(pipe);
const pending = new Map();
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const transmit = data => ipc.write(JSON.stringify({ ...data, token, pid: process.pid }) + '\n');
const input = createInterface({ input: process.stdin });
const messages = createInterface({ input: ipc });
ipc.on('error', () => ipc.destroy());
messages.on('error', () => ipc.destroy());
ipc.on('close', () => {
  input.close();
  process.stdin.destroy();
});
input.on('close', () => ipc.end());
messages.on('line', line => {
  const { id, value, tools, skill, error } = JSON.parse(line);
  if (!pending.delete(id)) return;
  if (tools) return send({ id, result: { tools } });
  let text = error || JSON.stringify(value);
  let isError = !!error;
  if (skill) {
    const bytes = readFileSync(skill.path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    isError = hash !== skill.sha256;
    text = isError ? 'Skill content mismatch' : bytes.toString('utf8');
    if (!isError) transmit({ method: 'read', name: skill.name, hash });
  }
  send({ id, result: { content: [{ type: 'text', text }], isError } });
});

input.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: 'clowder', version: '2.0.0' },
  } });
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list' || method === 'tools/call') {
    pending.set(id, method);
    return transmit({ id, method: method.slice(6), name: params?.name, args: params?.arguments });
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } });
});
