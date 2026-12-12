import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { digest } from './package.mjs';

// The agent receives only a skill index. Reading a published copy is an observable
// operation in a different process, separate from tool discovery and execution.
export async function connectTools({ extensions, caller, team, emit, signal }) {
  const skills = new Map();
  const actions = new Map();
  const tools = [];
  for (const plugin of extensions) {
    for (const skill of plugin.skills) {
      const folder = join(mkdtempSync(join(tmpdir(), 'skills-')), skill.id);
      cpSync(skill.source, folder, { recursive: true, errorOnExist: true, force: false });
      const path = join(folder, 'SKILL.md');
      if (digest(readFileSync(path)) !== skill.sha256) throw new Error('Published skill digest mismatch');
      skills.set(skill.id, { ...skill, path });
      emit({ kind: 'skill.published', name: skill.id, sha256: skill.sha256, path, owner: plugin.id });
    }
    for (const tool of plugin.tools) {
      actions.set(tool.name, { plugin, tool });
      tools.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
    }
  }

  const skillTool = 'clowder_read_skill';
  if (skills.size) tools.push({
    name: skillTool,
    description: 'Read the signed-in member’s available skill instructions before carrying out the requested skill.',
    inputSchema: { type: 'object', required: ['name'], additionalProperties: false,
      properties: { name: { type: 'string', enum: [...skills.keys()] } } },
  });
  const toolNames = tools.map(t => t.name);
  const trigger = team.messages.find(m => m.id === caller.originTriggerMessageId && m.role === 'user');
  const words = new Set(trigger?.text.split(/\s+/u));
  const selected = [...skills.values()].filter(s => s.triggers.some(word => words.has(word)));
  const instructions = selected.map(s => '本轮人类触发技能 ' + s.id + '。即使是接力也必须首先调用 ' + skillTool +
    '，参数 ' + JSON.stringify({ name: s.id }) + '，读取本轮已发布的完整技能。然后立即按原文依次调用独立工具。' +
    '直接使用已装载的工具，勿运行命令或探索工作区。').join('\n');

  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\spike-' + randomUUID() : join(tmpdir(), randomUUID());
  const sockets = new Set();
  const hub = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const requests = createInterface({ input: socket });
    requests.on('error', () => socket.destroy());
    requests.on('line', async line => {
      const { id, pid, method, name, args, hash } = JSON.parse(line);
      const reply = data => socket.write(JSON.stringify({ id, ...data }) + '\n');
      if (method === 'list') {
        emit({ kind: 'mcp.list', pid, names: toolNames });
        return reply({ tools });
      }
      if (method === 'read') {
        const skill = skills.get(name);
        if (skill && hash === skill.sha256) emit({ kind: 'skill.read', pid, name, sha256: hash });
        return;
      }
      if (name === skillTool) {
        const skill = skills.get(args?.name);
        if (!skill) return reply({ error: 'Unknown skill' });
        return reply({ skill: { name: skill.id, path: skill.path, sha256: skill.sha256 } });
      }
      const action = actions.get(name);
      if (!action) return reply({ error: 'Unknown tool' });
      const { plugin, tool } = action;
      const log = { kind: 'mcp.call', pid, name, owner: plugin.id, sha256: plugin.sha256 };
      try {
        signal.throwIfAborted();
        const result = await plugin.call(tool, args ?? {}, caller, team, signal);
        emit({ ...log, ok: true, resultSha256: digest(JSON.stringify(result)) });
        reply({ value: result });
      } catch (error) {
        emit({ ...log, ok: false, error: error.message });
        reply({ error: error.message });
      }
    });
  });
  hub.listen(pipe);
  await once(hub, 'listening');
  const env = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR', 'NODE_COMPILE_CACHE', 'XDG_CACHE_HOME']
    .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  const server = { name: 'clowder', command: process.execPath,
    args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url)), pipe], env };
  return { instructions, server, toolNames, async close() {
    sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => hub.close(resolve));
  } };
}
