import { addAbortListener, once } from 'node:events';
import { homedir } from 'node:os';
import { isAbsolute, join, parse as parsePath } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type AgentAdapterEntry,
  type AgentAdapterNativeRuntime,
  type DeclaredCatalogConfigInput,
  type DeclaredCatalogProbe,
} from '@clowder-ai/agent-contract';
import { parse } from 'smol-toml';
import { buildChildEnv } from '../../../../utils/cli-spawn.js';
import { resolveWindowsSpawnPlan } from '../../../../utils/cli-spawn-win.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import { prepareWindowsProviderHost } from '../../../../utils/windows-provider-host.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../bundled-plugin-definitions.js';
import { readAgentResourceFile } from './agent-file-resources.js';
import { createUnixProviderHost } from './launch/agent-adapter-platform-process.js';

const CAPTURE_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 4_000_000;

type ReadCatalog = NonNullable<AgentAdapterNativeRuntime['readCatalog']>;
type CatalogProcess = { command: string; cwd: string; args: readonly string[] };

/** The active signed package may use only the scope shipped for this contribution. */
export function boundCatalogProbe(pluginId: string, entry: AgentAdapterEntry) {
  if (!('catalogProbe' in entry) || !entry.catalogProbe) return;
  const signed = BUNDLED_AGENT_DEFINITIONS.find(
    ({ manifest }) => manifest.pluginId === pluginId,
  )?.producer.adapterDeclaration.adapters.find(({ id }) => id === entry.id)?.catalogProbe;
  if (isDeepStrictEqual(signed, entry.catalogProbe)) return entry.catalogProbe;
}

async function captureCatalogStdout({ command, cwd, args }: CatalogProcess, signal: AbortSignal) {
  const plan = process.platform === 'win32' ? resolveWindowsSpawnPlan(command, [...args]) : { command, args };
  const host = process.platform === 'win32' ? await prepareWindowsProviderHost() : createUnixProviderHost();
  let stopped: ReturnType<typeof host.close> | undefined;
  const stop = () => (stopped ??= host.close());
  const listener = addAbortListener(signal, () => {
    void stop().catch(() => undefined);
  });
  let stdout: string;
  let evidence: Awaited<ReturnType<typeof host.close>>;
  try {
    signal.throwIfAborted();
    const child = host.launch({
      ...plan,
      cwd,
      env: buildChildEnv(undefined, { workingDirectory: cwd }),
      stdin: 'ignore',
    });
    const exited = once(child, 'exit');
    void exited.catch(() => undefined);
    child.stderr?.resume();
    if (!child.stdout) throw new Error('catalog_unavailable');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > MAX_STDOUT_BYTES) throw new Error('catalog_unavailable');
      chunks.push(chunk);
    }
    const [code] = await exited;
    if (code !== 0) throw new Error('catalog_unavailable');
    stdout = Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    listener[Symbol.dispose]();
    evidence = await stop();
  }
  if (evidence.verdict !== 'absent') throw new Error('catalog_unavailable');
  return stdout;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function textFields(row: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(fields.flatMap((field) => (typeof row[field] === 'string' ? [[field, row[field]]] : [])));
}

/** Parse admitted native settings but disclose only the manifest's projected model fields. */
export function createDeclaredConfigCatalogReader(
  input: DeclaredCatalogConfigInput,
  cwd: string,
  lifetime: AbortSignal,
): ReadCatalog {
  let started = false;
  return async (requested) => {
    if (started) throw new Error('catalog_request_not_approved');
    started = true;
    const signal = AbortSignal.any([lifetime, requested, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
    signal.throwIfAborted();
    const { projection, home, path } = input;
    const base = home ? (home.overrideEnv && process.env[home.overrideEnv]) || join(homedir(), home.directory) : cwd;
    const empty = { config: {}, rows: [] };
    if (!projection || !isAbsolute(base) || (process.platform === 'win32' && parsePath(base).root.length === 1))
      return empty;
    try {
      const selected = await readAgentResourceFile(base, path, signal, async (handle, size) => {
        if (size > 256 * 1024) return;
        const raw = Buffer.alloc(size + 1);
        const { bytesRead } = await handle.read(raw, 0, raw.length, 0);
        if (bytesRead !== size) return;
        const document = record(parse(raw.toString('utf8', 0, bytesRead)));
        const redact = (value: string) => sanitizeCliStderr(value).slice(0, 512);
        const fields = (row: Record<string, unknown>, keys: readonly string[]) =>
          Object.fromEntries(
            keys.flatMap<[string, string | boolean | string[]]>((key) => {
              const value = key.split('.').reduce<unknown>((parent, part) => {
                const object = record(parent);
                return Object.hasOwn(object, part) ? object[part] : undefined;
              }, row);
              if (typeof value === 'string') return [[key, redact(value)]];
              if (typeof value === 'boolean') return [[key, value]];
              return Array.isArray(value) && value.every((part) => typeof part === 'string')
                ? [[key, value.map(redact)]]
                : [];
            }),
          );
        return {
          config: fields(document, projection.fields),
          rows: Object.entries(record(document[projection.table.name])).map(([key, data]) => ({
            key: redact(key),
            fields: fields(record(data), projection.table.fields),
          })),
        };
      });
      return selected ?? empty;
    } catch {
      signal.throwIfAborted();
      return empty;
    }
  };
}

export function createDeclaredCatalogReader(
  { args, format, result }: DeclaredCatalogProbe,
  target: Omit<CatalogProcess, 'args'>,
  lifetime: AbortSignal,
  capture = captureCatalogStdout,
): ReadCatalog {
  let started = false;
  return async (requested) => {
    if (started) throw new Error('catalog_request_not_approved');
    started = true;
    const signal = AbortSignal.any([lifetime, requested, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
    try {
      signal.throwIfAborted();
      const stdout = await capture({ ...target, args }, signal);
      signal.throwIfAborted();
      if (Buffer.byteLength(stdout) > MAX_STDOUT_BYTES) throw new Error('catalog_unavailable');
      if (format === 'model-id-lines') {
        const ids = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        if (ids.some((id) => !/^[a-z0-9._-]+\/[a-z0-9][a-z0-9._:/-]{0,254}$/i.test(id)))
          throw new Error('catalog_unavailable');
        return { [result.list]: [...new Set(ids)].map((id) => ({ id })) };
      }
      const rows = record(JSON.parse(stdout))[result.list];
      const project = (row: unknown) => {
        const model = record(row);
        if (!result.nested) return textFields(model, result.fields);
        const { name, fields } = result.nested;
        const nestedRows = model[name];
        return {
          ...textFields(model, result.fields),
          ...(Array.isArray(nestedRows) && {
            [name]: nestedRows
              .map((item) => textFields(record(item), fields))
              .filter((item) => Object.keys(item).length),
          }),
        };
      };
      return { [result.list]: Array.isArray(rows) ? rows.map(project).filter((row) => Object.keys(row).length) : [] };
    } catch {
      throw new Error('catalog_unavailable');
    }
  };
}
