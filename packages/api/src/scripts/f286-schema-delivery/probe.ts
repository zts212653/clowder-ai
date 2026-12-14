import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalJson, MCP_SCHEMA_DELIVERY_REQUESTED_MODES } from '@cat-cafe/shared';
import { z } from 'zod';
import { findMonorepoRoot } from '../../utils/monorepo-root.js';

const execFileAsync = promisify(execFile);

const nonEmpty = z.string().trim().min(1);
const publicDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const MCP_SCHEMA_DELIVERY_DISCOVERY_SURFACES = [
  'provider-tool-search',
  'host-catalog',
  'upfront-schema-set',
  'none',
  'unknown',
] as const;

export const mcpSchemaDeliveryCapabilitySubjectSchema = z
  .object({
    provider: nonEmpty.max(80),
    carrier: nonEmpty.max(80),
    modelFamily: nonEmpty.max(160),
    hostVersion: nonEmpty.max(160),
    configDigest: publicDigest,
    profileId: nonEmpty.max(80),
  })
  .strict();

export const mcpSchemaDeliveryCapabilityAttestationSchema = z
  .object({
    v: z.literal(1),
    subject: mcpSchemaDeliveryCapabilitySubjectSchema,
    deliveryMode: z.enum(MCP_SCHEMA_DELIVERY_REQUESTED_MODES).refine((mode) => mode !== 'unknown'),
    discoverySurface: z.enum(MCP_SCHEMA_DELIVERY_DISCOVERY_SURFACES),
    evidence: z
      .object({
        kind: z.enum(['provider-output', 'host-probe', 'first-person-fixture']),
        ref: nonEmpty.max(320),
      })
      .strict(),
    fixtureRevision: nonEmpty.max(160),
    resultDigest: publicDigest,
    createdAt: z.string().datetime(),
  })
  .strict();

export type McpSchemaDeliveryCapabilitySubject = z.infer<typeof mcpSchemaDeliveryCapabilitySubjectSchema>;

export function mcpSchemaDeliveryDigest(value: unknown): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

export function createMcpSchemaDeliveryConfigDigest(config: unknown): `sha256:${string}` {
  return mcpSchemaDeliveryDigest(config);
}

function parseHostVersion(output: string): string | undefined {
  return output.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0];
}

async function defaultVersionProbe(command: string): Promise<string> {
  const { stdout } = await execFileAsync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 2_000,
    maxBuffer: 16 * 1024,
  });
  return stdout;
}

export function createMemoizedHostVersionProbe(
  probe: (command: string) => string | Promise<string> = defaultVersionProbe,
): (command: string) => Promise<string | undefined> {
  const cache = new Map<string, Promise<string | undefined>>();
  return (command: string): Promise<string | undefined> => {
    const cached = cache.get(command);
    if (cached) return cached;
    const pending = Promise.resolve()
      .then(() => probe(command))
      .then(parseHostVersion, () => undefined);
    cache.set(command, pending);
    return pending;
  };
}

export const getMemoizedMcpHostVersion = createMemoizedHostVersionProbe();

function safeFileSegment(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unknown'
  );
}

export function mcpSchemaDeliveryAttestationFileName(subject: McpSchemaDeliveryCapabilitySubject): string {
  const parsed = mcpSchemaDeliveryCapabilitySubjectSchema.parse(subject);
  return [
    parsed.provider,
    parsed.carrier,
    parsed.modelFamily,
    parsed.hostVersion,
    parsed.profileId,
    parsed.configDigest.slice('sha256:'.length, 'sha256:'.length + 12),
  ]
    .map(safeFileSegment)
    .join('--')
    .concat('.json');
}

export function persistMcpSchemaDeliveryAttestation(
  path: string,
  value: unknown,
): { readonly digest: string; readonly created: boolean } {
  const attestation = mcpSchemaDeliveryCapabilityAttestationSchema.parse(value);
  const digest = mcpSchemaDeliveryDigest(attestation);
  if (existsSync(path)) {
    const existing = mcpSchemaDeliveryCapabilityAttestationSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    const existingDigest = mcpSchemaDeliveryDigest(existing);
    if (existingDigest !== digest) throw new Error('mcp_schema_delivery_attestation_conflicting_subject');
    return { digest, created: false };
  }
  writeFileSync(path, `${JSON.stringify(attestation, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return { digest, created: true };
}

type Args = Record<string, string>;

const REQUIRED = [
  'provider',
  'carrier',
  'model-family',
  'profile-id',
  'delivery-mode',
  'discovery-surface',
  'config-json',
  'evidence-kind',
  'evidence-ref',
  'fixture-revision',
  'result-digest',
] as const;

function parseArgs(argv: readonly string[]): Args {
  const parsed: Args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith('--') || !value || value.startsWith('--')) {
      throw new Error(`f286_probe_invalid_argument:${flag ?? 'missing'}`);
    }
    parsed[flag.slice(2)] = value;
  }
  for (const key of REQUIRED) {
    if (!parsed[key]) throw new Error(`f286_probe_missing_argument:${key}`);
  }
  if (!parsed['host-version'] && !parsed['host-command']) {
    throw new Error('f286_probe_missing_argument:host-version_or_host-command');
  }
  return parsed;
}

function assertEvidenceOutputPath(repoRoot: string, requested: string, expectedFileName: string): string {
  const evidenceRoot = resolve(repoRoot, 'docs/features/evidence/F286/provider-schema-delivery');
  const output = isAbsolute(requested) ? resolve(requested) : resolve(repoRoot, requested);
  const relativePath = relative(evidenceRoot, output);
  if (relativePath.startsWith('..') || isAbsolute(relativePath) || relativePath !== expectedFileName) {
    throw new Error(`f286_probe_evidence_output_must_equal:${resolve(evidenceRoot, expectedFileName)}`);
  }
  return output;
}

export async function runF286McpSchemaDeliveryProbe(argv: readonly string[]): Promise<{
  readonly attestation: unknown;
  readonly digest?: string;
  readonly output?: string;
}> {
  const args = parseArgs(argv);
  const hostVersion = args['host-version'] ?? (await getMemoizedMcpHostVersion(args['host-command']));
  if (!hostVersion) throw new Error('f286_probe_host_version_unavailable');
  let config: unknown;
  try {
    config = JSON.parse(args['config-json']);
  } catch {
    throw new Error('f286_probe_config_json_invalid');
  }
  const attestation = mcpSchemaDeliveryCapabilityAttestationSchema.parse({
    v: 1,
    subject: {
      provider: args.provider,
      carrier: args.carrier,
      modelFamily: args['model-family'],
      hostVersion,
      configDigest: createMcpSchemaDeliveryConfigDigest(config),
      profileId: args['profile-id'],
    },
    deliveryMode: args['delivery-mode'],
    discoverySurface: args['discovery-surface'],
    evidence: {
      kind: args['evidence-kind'],
      ref: args['evidence-ref'],
    },
    fixtureRevision: args['fixture-revision'],
    resultDigest: args['result-digest'],
    createdAt: args['created-at'] ?? new Date().toISOString(),
  });

  if (!args['evidence-output']) return { attestation };
  const repoRoot = findMonorepoRoot(process.cwd());
  const output = assertEvidenceOutputPath(
    repoRoot,
    args['evidence-output'],
    mcpSchemaDeliveryAttestationFileName(attestation.subject),
  );
  mkdirSync(dirname(output), { recursive: true });
  const persisted = persistMcpSchemaDeliveryAttestation(output, attestation);
  return { attestation, digest: persisted.digest, output };
}

async function main(): Promise<void> {
  const result = await runF286McpSchemaDeliveryProbe(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) await main();
