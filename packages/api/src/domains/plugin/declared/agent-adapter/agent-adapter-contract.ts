import { CAT_CARRIERS } from '@cat-cafe/shared';
import {
  AGENT_ADAPTER_OPTIONAL_OPERATIONS,
  agentAccessModelCatalogSchema,
  agentAdapterDiscoveryMetadataSchema,
  agentAdapterMcpSchema,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';

export const AGENT_ADAPTER_FILE = 'agent-adapter-v2.json';
const required = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'] as const;
const operation = z.enum([
  ...required,
  'options',
  'account',
  'catalog',
  'runIsolatedText',
  ...AGENT_ADAPTER_OPTIONAL_OPERATIONS.filter((name) => name !== 'modelCatalog'),
]);
const segment = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const identity = {
  id: z.string().regex(segment),
  operations: z
    .array(operation)
    .refine(
      (operations) => new Set(operations).size === operations.length && required.every((op) => operations.includes(op)),
      'Required operations must be present and unique',
    ),
};
const singletonAdapter = z
  .strictObject({ protocolVersion: z.literal(2), ...identity })
  .refine(({ operations }) => !operations.includes('runIsolatedText'), 'Isolated text requires an adapter capability');
const catalogField = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/i);
const catalogFields = z.array(catalogField).min(1).max(16);
const catalogProbe = z.strictObject({
  args: z.array(z.string().min(1).max(128)).min(1).max(16),
  format: z.literal('model-id-lines').optional(),
  result: z.strictObject({
    list: catalogField,
    fields: catalogFields,
    nested: z.strictObject({ name: catalogField, fields: catalogFields }).optional(),
  }),
});
export type DeclaredCatalogProbe = z.infer<typeof catalogProbe>;
const adapterEntry = z
  .strictObject({
    ...identity,
    clientId: z.string().regex(segment),
    carriers: z
      .array(z.enum(CAT_CARRIERS))
      .nonempty()
      .refine((carriers) => new Set(carriers).size === carriers.length, 'Carriers must be unique'),
    implicitBinding: z.boolean().optional(),
    catalogProbe: catalogProbe.optional(),
    legacyRefs: z
      .array(z.string().regex(/^plugin:[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,63}$/))
      .max(16)
      .refine((refs) => new Set(refs).size === refs.length, 'Legacy references must be unique')
      .optional(),
    capabilities: z
      .strictObject({
        interaction: z.boolean().optional(),
        watcher: z.boolean().optional(),
        watcherPanel: z.boolean().optional(),
        liveCompanion: z.boolean().optional(),
        memoryCuration: z.boolean().optional(),
        providerSummary: z.boolean().optional(),
        remoteHttp: z.boolean().optional(),
        requiredToolsPreflight: z.boolean().optional(),
        resumeFallbackInstructions: z.boolean().optional(),
        mcp: agentAdapterMcpSchema.optional(),
        isolatedText: z.literal(true).optional(),
        isolatedTextAuth: z.strictObject({ protocol: z.string().regex(segment) }).optional(),
      })
      .optional(),
  })
  .refine(
    (declaration) => !declaration.catalogProbe || declaration.operations.includes('catalog'),
    'A native catalog probe requires a catalog operation',
  )
  .refine(
    ({ operations, capabilities }) => operations.includes('runIsolatedText') === (capabilities?.isolatedText === true),
    'Isolated text must declare both the capability and its operation',
  )
  .refine(
    ({ capabilities }) => !capabilities?.isolatedTextAuth || capabilities.isolatedText === true,
    'Isolated account authority requires the isolated text capability',
  );
const packageAdapters = z.strictObject({
  protocolVersion: z.literal(2),
  adapters: z
    .array(adapterEntry)
    .nonempty()
    .max(16)
    .refine((entries) => {
      const ids = entries.map(({ id }) => id);
      const carriers = entries.flatMap(({ clientId, carriers }) => carriers.map((carrier) => `${clientId}/${carrier}`));
      return new Set(ids).size === ids.length && new Set(carriers).size === carriers.length;
    }, 'Adapter IDs and client/carrier pairs must be unique within the package'),
});

export const agentAdapterDeclaration = z.union([singletonAdapter, packageAdapters]);
export type AgentAdapterDeclaration = z.infer<typeof agentAdapterDeclaration>;
export type AgentAdapterOperation = z.infer<typeof operation>;
export type AgentAdapterEntry = z.infer<typeof adapterEntry> | z.infer<typeof singletonAdapter>;

export function agentAdapterEntries(declaration: AgentAdapterDeclaration): readonly AgentAdapterEntry[] {
  return 'adapters' in declaration ? declaration.adapters : [declaration];
}

export function agentAdapterActionName(
  declaration: AgentAdapterDeclaration,
  entry: AgentAdapterEntry,
  operation: AgentAdapterOperation,
): string {
  return 'adapters' in declaration ? `${entry.id}.${operation}` : operation;
}

export function missingAgentAdapterAction(
  declaration: AgentAdapterDeclaration,
  actions: unknown,
  handledByHost?: (entry: AgentAdapterEntry, operation: AgentAdapterOperation) => boolean,
): string | undefined {
  const names = agentAdapterEntries(declaration).flatMap((entry) =>
    entry.operations
      .filter((operation) => !handledByHost?.(entry, operation))
      .map((operation) => agentAdapterActionName(declaration, entry, operation)),
  );
  if (!actions || typeof actions !== 'object' || Array.isArray(actions)) return names[0];
  const available = actions as Record<string, unknown>;
  return names.find((operation) => !Object.hasOwn(available, operation) || typeof available[operation] !== 'function');
}

const label = z.string().trim().min(1).max(120);
const value = z.string().min(1).max(512);
const applies = z.enum(['live', 'restart']);
export const agentAdapterDescription = z.strictObject({
  title: label,
  mcp: agentAdapterMcpSchema.optional(),
  applies: z.strictObject({ prompt: applies, tools: applies, model: applies, options: applies }).optional(),
  input: z
    .strictObject({
      steer: z.boolean().optional(),
      readReceipt: z.boolean().optional(),
      completionReceipt: z.boolean().optional(),
      inspect: z.boolean().optional(),
      initialReadReceipt: z.boolean().optional(),
    })
    .optional(),
});
export const agentAdapterDetection = z.strictObject({
  ...agentAdapterDiscoveryMetadataSchema.shape,
  status: z.enum(['ready', 'not-installed', 'login-required', 'unavailable']),
  version: label.optional(),
  reason: z.string().trim().min(1).max(256).optional(),
});
const choice = z.strictObject({ label, value });
const serviceTiers = z
  .array(z.enum(['standard', 'fast']))
  .max(2)
  .optional();
export const agentAdapterOptions = z.strictObject({
  models: z.array(choice.extend({ efforts: z.array(choice).max(32).optional(), serviceTiers })).max(256),
  effortOptions: z.array(choice).max(32).optional(),
  configuredModel: agentAdapterDiscoveryMetadataSchema.shape.configuredModel,
  configuredEffort: agentAdapterDiscoveryMetadataSchema.shape.configuredEffort,
  thinkingEnabled: z.boolean().optional(),
  serviceTiers,
});
export const agentAdapterCatalog = agentAccessModelCatalogSchema.strict();
export const agentAdapterAccount = z.strictObject({
  protocols: z.array(label).max(16),
  // Locations are relative to the Host-owned account directory.
  credentialFiles: z
    .array(
      z
        .string()
        .max(512)
        .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
        .refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
    )
    .max(32),
  env: z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), z.string().max(4096)).readonly(),
  login: z.strictObject({ command: value, args: z.array(value).max(32) }).optional(),
});
