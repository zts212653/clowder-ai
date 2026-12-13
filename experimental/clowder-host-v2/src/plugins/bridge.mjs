import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { digest } from './package.mjs';

export function publishSkill(skill) {
  if (!/^[\w][\w.-]{0,127}$/.test(skill.id)) throw Error('Invalid skill id');
  try {
    const folder = join(mkdtempSync(join(tmpdir(), 'skills-')), skill.id);
    const path = join(folder, 'SKILL.md');
    if (typeof skill.text === 'string') {
      mkdirSync(folder);
      writeFileSync(path, skill.text, { flag: 'wx', mode: 0o600 });
    } else cpSync(skill.source, folder, { recursive: true, errorOnExist: true, force: false });
    const sha256 = digest(readFileSync(path));
    if (sha256 !== (skill.sha256 ?? digest(skill.text))) throw new Error('Published skill digest mismatch');
    return { path, sha256 };
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    throw Object.assign(Error('技能发布失败，请检查临时目录或技能来源的访问权限。'), { code: error.code });
  }
}

// The agent receives only a skill index. Reading a published copy is an observable
// operation in a different process, separate from tool discovery and execution.
export async function connectTools({ extensions, caller, team, emit, signal, assertCurrent }) {
  const skillTool = 'clowder_read_skill';
  const skills = new Map();
  const actions = new Map();
  const tools = [];
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  for (const plugin of extensions) {
    for (const skill of plugin.skills) {
      if (skills.has(skill.id)) throw Error('Invalid or duplicate skill grant');
      const { path, sha256 } = publishSkill(skill);
      skills.set(skill.id, { ...skill, path, sha256 });
      emit({ kind: 'skill.published', name: skill.id, sha256, path, owner: plugin.id });
    }
    for (const tool of plugin.tools) {
      if (tool.name === skillTool || actions.has(tool.name)) throw Error('Duplicate tool grant');
      actions.set(tool.name, { plugin, tool });
      tools.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        ...(tool.readOnly === true ? { annotations } : {}) });
    }
  }

  if (skills.size) tools.push({
    name: skillTool, annotations,
    description: 'Read the signed-in member’s available skill instructions before carrying out the requested skill.',
    inputSchema: { type: 'object', required: ['name'], additionalProperties: false,
      properties: { name: { type: 'string', enum: [...skills.keys()] } } },
  });
  const toolNames = tools.map(t => t.name);
  const trigger = team.messages.find(m => m.id === caller.originTriggerMessageId && m.role === 'user');
  const words = new Set(trigger?.text.split(/\s+/u));
  const selected = [...skills.values()].filter(s => (s.triggers ?? ['/' + s.id]).some(word => words.has(word)));
  const catalog = [...skills.values()].map(s => s.id + ' · ' + String(s.description ?? '').slice(0, 180));
  const instructions = [
    'Clowder 为本轮成员授予的 MCP 工具清单 ' + JSON.stringify(toolNames) + '。权限在调用时实时复核。',
    actions.size ? '应用操作仅限用户明确请求的事项，必须通过本轮单独授权的对应工具完成，并遵守客户端权限。读取技能本身不构成操作授权。只有取得成功回执后才能说明已完成。' : '',
    catalog.length ? '下列 Clowder 应用技能与终端本地技能分开。可通过 ' + skillTool + ' 读取已授权技能。' +
      JSON.stringify(catalog) : '',
    ...selected.map(s => '本轮人类触发技能 ' + s.id + '。即使是接力也必须首先调用 ' + skillTool +
    '，参数 ' + JSON.stringify({ name: s.id }) + '，读取本轮已发布的完整技能。仅按用户请求使用清单内的独立工具。缺少授权时请说明缺项。' +
    '直接使用已装载的工具，勿运行命令或探索工作区。')].filter(Boolean).join('\n');

  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\spike-' + randomUUID() : join(tmpdir(), randomUUID());
  const token = randomUUID();
  const file = join(mkdtempSync(join(tmpdir(), 'mcp-')), 'link.json');
  writeFileSync(file, JSON.stringify({ pipe, token }), { flag: 'wx', mode: 0o600 });
  const sockets = new Set();
  const hub = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const requests = createInterface({ input: socket });
    requests.on('error', () => socket.destroy());
    requests.on('line', async line => {
      let message;
      try { message = JSON.parse(line); } catch { return socket.destroy(); }
      if (message?.token !== token) return socket.destroy();
      const { id, pid, method, name, args, hash } = message;
      const reply = data => socket.write(JSON.stringify({ id, ...data }) + '\n');
      try {
        signal.throwIfAborted();
        await assertCurrent?.();
      } catch { return reply({ error: 'Grant revoked' }); }
      if (method === 'list') {
        emit({ kind: 'mcp.list', pid, names: toolNames });
        return reply({ tools });
      }
      if (method === 'read') {
        const skill = skills.get(name);
        if (skill && hash === skill.sha256) emit({ kind: 'skill.read', pid, name, sha256: hash });
        return;
      }
      if (method !== 'call') return reply({ error: 'Unknown request' });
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
        const result = await plugin.call(tool, args ?? {}, caller, team, signal, assertCurrent);
        signal.throwIfAborted();
        await assertCurrent?.();
        emit({ ...log, ok: true, resultSha256: digest(JSON.stringify(result ?? null)) });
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
    args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url)), file], env };
  return { instructions, server, toolNames, async close() {
    unlinkSync(file);
    sockets.forEach(socket => socket.destroy());
    await new Promise(resolve => hub.close(resolve));
  } };
}
