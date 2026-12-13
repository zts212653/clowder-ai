import { readPanels } from './panels.mjs';
import { localPath } from './path.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x } from 'tar';
import { parse } from 'yaml';

export const digest = data => createHash('sha256').update(data).digest('hex');
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function fingerprint(root) {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return [];
    if (!entry.isFile()) throw new Error('Non-file entry in plugin');
    const path = join(entry.parentPath, entry.name);
    return [[path.slice(root.length), digest(readFileSync(path))]];
  });
  return digest(JSON.stringify(entries.sort()));
}

export function discover(folder, expected) {
  const manifest = parse(readFileSync(join(folder, 'plugin.yaml'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  const { pluginId: id, version, name, contractVersion, runtime, contributions = [], dependencies = [] } = manifest;
  if (!identifier.test(id ?? '') || !identifier.test(version ?? '') || pkg.version !== version ||
      ![0, 2, 3].some(n => contractVersion === '0.4.0-candidate.' + n) || runtime?.transport !== 'builtin') {
    throw new Error('Unsupported plugin manifest');
  }
  if (expected.contractVersion !== undefined && expected.contractVersion !== contractVersion ||
      expected.id !== undefined && expected.id !== id || expected.version !== undefined && expected.version !== version) {
    throw Object.assign(Error('Receipt identity mismatch'), { status: 422 });
  }
  const entry = localPath(folder, runtime.entrypoint);
  if (!existsSync(entry)) throw new Error('Plugin entrypoint unavailable');
  const declarationFile = join(folder, 'agent-adapter-v2.json');
  const declaration = existsSync(declarationFile) ? JSON.parse(readFileSync(declarationFile, 'utf8')) : undefined;
  if (declaration && declaration.protocolVersion !== 2) throw new Error('Unsupported adapter protocol');
  const adapters = declaration?.adapters ?? [];
  const tools = contributions.filter(c => c.type === 'tool');
  const routes = contributions.filter(c => c.type === 'webhook');
  const skills = contributions.filter(c => c.type === 'skill').map(({ id, path }) => {
    if (!identifier.test(id)) throw new Error('Invalid skill id');
    const source = localPath(folder, path);
    const text = readFileSync(join(source, 'SKILL.md'), 'utf8');
    const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
    const { triggers = [], description = '' } = front ? parse(front[1]) : {};
    return { id, source, triggers, description, sha256: digest(text) };
  });
  const panels = readPanels(folder, routes);
  const requires = dependencies.map(d => typeof d === 'string' ? { id: d } : { id: d.id ?? d.pluginId, version: d.version });
  return { id, version, name, contractVersion, manifest, folder, entry, adapters, tools, skills, routes, panels, requires };
}

// Never load a cached extraction whose files differ from the originally admitted tree.
export function unpack(root, tgzPath, expected = {}, declarationOnly = false) {
  const bytes = readFileSync(tgzPath);
  const sha256 = digest(bytes);
  if (expected.bytes !== undefined && expected.bytes !== bytes.length ||
      expected.sha256 !== undefined && sha256 !== expected.sha256) throw Object.assign(Error('Receipt digest mismatch'), { status: 422 });
  const objects = join(root, 'objects');
  const archive = join(objects, sha256 + '.tgz');
  const folder = join(objects, sha256);
  const marker = join(objects, sha256 + '.tree');
  if (!existsSync(folder)) {
    const staging = join(objects, 'stage-' + randomUUID());
    mkdirSync(staging, { recursive: true });
    if (!existsSync(archive)) writeFileSync(archive, bytes, { flag: 'wx' });
    if (digest(readFileSync(archive)) !== sha256) throw Object.assign(Error('Stored archive digest mismatch'), { status: 422 });
    const seen = new Set();
    x({ file: archive, sync: true, cwd: staging, strict: true, strip: 1, filter(path, entry) {
      if (entry.type === 'Directory') return false;
      if (!path.startsWith('package/') || entry.type !== 'File' || seen.has(path.toLowerCase())) {
        throw new Error('Unexpected plugin archive entry');
      }
      localPath(staging, path);
      seen.add(path.toLowerCase());
      return true;
    } });
    writeFileSync(marker, fingerprint(staging));
    renameSync(staging, folder);
  }
  const tree = fingerprint(folder);
  if (tree !== readFileSync(marker, 'utf8') || expected.tree !== undefined && tree !== expected.tree) {
    throw Object.assign(Error('Installed plugin content mismatch'), { status: 422 });
  }
  if (declarationOnly) {
    const { pluginId: id, version, contractVersion } = parse(readFileSync(join(folder, 'plugin.yaml'), 'utf8'), { maxAliasCount: 0 });
    const data = parse(readFileSync(join(folder, 'console', 'pdl.yaml'), 'utf8'), { maxAliasCount: 0 });
    if (expected.id !== id || expected.version !== version || expected.sha256 !== sha256 ||
      !identifier.test(id ?? '') || !identifier.test(version ?? '') || ![0, 2, 3].some(n => contractVersion === '0.4.0-candidate.' + n) ||
      !identifier.test(data?.ns ?? '') || !identifier.test(data?.icon ?? '') || Object.keys(data).some(k => !['ns', 'icon'].includes(k))) {
      throw Object.assign(Error('Invalid passive declaration'), { status: 422 });
    }
    return { id, version, sha256, ns: data.ns, icon: data.icon };
  }
  return { ...discover(folder, expected), sha256, tree };
}
