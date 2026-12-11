import { CAT_CARRIERS } from '@cat-cafe/shared';
import { z } from 'zod';
import { AGENT_ADAPTER_OPTIONAL_OPERATIONS, agentAdapterMcpSchema } from './adapter-declaration.js';
import { agentAdapterDiscoveryMetadataSchema } from './adapter-discovery-metadata.js';
import { agentAdapterLaunchPlanSchema, agentAdapterProfileFieldSchema } from './adapter-launch-plan.js';
import { agentAdapterLegacyAcpSchema } from './adapter-legacy-acp.js';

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
const applicationPolicy = z.enum(['live', 'restart']);
const agentAdapterAppliesSchema = z.strictObject({
  prompt: applicationPolicy,
  tools: applicationPolicy,
  model: applicationPolicy,
  options: applicationPolicy,
});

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

const nativePathSegment = z.string().regex(/^\.?[a-z0-9][a-z0-9._-]{0,63}$/i);
const nativeRelativePath = z
  .string()
  .max(192)
  .refine((value) => value.split('/').every((part) => nativePathSegment.safeParse(part).success));
const privateResourcePath = z
  .string()
  .max(192)
  .refine((path) => nativeRelativePath.safeParse(path.replaceAll('{{role}}', 'member')).success);
const nativeJsonField = z
  .string()
  .regex(/^[a-z0-9_-]+(\.[a-z0-9_-]+){0,7}$/i)
  .max(192);
const nativeJsonProjection = z
  .strictObject({
    values: z.array(nativeJsonField).max(32).optional(),
    presence: z.array(nativeJsonField).max(32).optional(),
  })
  .refine(({ values, presence }) => Boolean(values?.length || presence?.length));
const nativeFileResource = z
  .discriminatedUnion('access', [
    z.strictObject({
      id: z.string().regex(segment),
      root: z.enum(['workspace', 'configuration', 'history', 'profile']),
      path: nativeRelativePath,
      access: z.literal('file'),
      json: nativeJsonProjection.optional(),
    }),
    z.strictObject({
      id: z.string().regex(segment),
      root: z.enum(['workspace', 'configuration', 'history', 'profile']),
      path: nativeRelativePath,
      access: z.literal('directory'),
      suffix: z.string().regex(/^\.[a-z0-9]{1,12}$/i),
      json: nativeJsonProjection.optional(),
    }),
    z.strictObject({
      id: z.string().regex(segment),
      root: z.literal('profile'),
      path: privateResourcePath,
      access: z.literal('stage'),
      immutable: z.literal(true).optional(),
    }),
  ])
  .refine((resource) => resource.root !== 'configuration' || ('json' in resource && resource.json !== undefined));
export type AgentAdapterFileResource = z.infer<typeof nativeFileResource>;
const localNativeHome = z.strictObject({
  directory: nativePathSegment,
  overrideEnv: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .optional(),
});
const catalogConfigInput = z.strictObject({
  home: localNativeHome.optional(),
  path: nativeRelativePath,
  projection: z
    .strictObject({
      syntax: z.literal('toml'),
      fields: z.array(nativeJsonField).max(16),
      table: z.strictObject({ name: catalogField, fields: z.array(nativeJsonField).min(1).max(16) }),
    })
    .optional(),
});
export type DeclaredCatalogConfigInput = z.infer<typeof catalogConfigInput>;
const catalogConfigInputs = z
  .array(catalogConfigInput)
  .min(1)
  .max(8)
  .refine((inputs) => inputs.filter(({ projection }) => projection).length <= 1);
const localSessionHistory = z.strictObject({
  home: localNativeHome,
  index: z.strictObject({
    path: nativeRelativePath,
    id: catalogField,
    directory: catalogField,
    workspace: catalogField,
  }),
  sessionsDirectory: nativeRelativePath,
  state: z.strictObject({
    path: nativeRelativePath,
    id: catalogField,
    workspace: catalogField,
    updatedAt: catalogField,
    archived: catalogField,
    recentPrompt: catalogField.optional(),
  }),
  firstPrompt: z.strictObject({
    path: nativeRelativePath,
    kind: catalogField,
    value: z.string().min(1).max(64),
    blocks: catalogField,
    blockKind: catalogField,
    blockValue: z.string().min(1).max(64),
    text: catalogField,
  }),
});
export type DeclaredLocalSessionHistory = z.infer<typeof localSessionHistory>;

const legacyProfileDirectory = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
const legacyProfile = z.strictObject({
  directory: legacyProfileDirectory,
  profileDirectory: legacyProfileDirectory,
  profileNameField: agentAdapterProfileFieldSchema.optional(),
  key: z
    .array(
      z.enum([
        'instance',
        'role',
        'project',
        'workspace',
        'operator',
        'thread',
        'accountRevision',
        'credentialVersion',
      ]),
    )
    .min(2)
    .max(8)
    .refine((keys) => keys.includes('role') && keys.includes('workspace') && new Set(keys).size === keys.length),
  unidentifiedAccount: z.enum(['native']).optional(),
});

const legacyAccountProfile = z.strictObject({
  directory: legacyProfileDirectory,
  key: z
    .array(z.enum(['role', 'project', 'workspace', 'accountRevision', 'accountEndpoint', 'durableSession']))
    .min(2)
    .max(6)
    .refine((key) => key.includes('workspace') && key.includes('project') && new Set(key).size === key.length),
});
const legacyAccountProfiles = z.strictObject({
  native: legacyAccountProfile,
  oauth: legacyAccountProfile,
  api_key: legacyAccountProfile,
});

// The manifest may use fixed-width ASCII segments and one variable-width final
// character class. This is enough for UUIDs and opaque IDs, without backtracking
// constructs such as alternatives, groups, lookarounds, or backreferences.
const sessionIdPatternSource =
  /^\^(?:[A-Za-z0-9_-]|\[[A-Za-z0-9_-]+\](?:\{[1-9][0-9]{0,2}\})?)+(?:\[[A-Za-z0-9_-]+\]\{[0-9]{1,3},[1-9][0-9]{0,2}\})?\$$/;
export const agentAdapterSessionIdPatternSchema = z
  .string()
  .max(256)
  .refine((pattern) => {
    if (!pattern.endsWith('$') || !sessionIdPatternSource.test(pattern)) return false;
    try {
      new RegExp(pattern);
      return true;
    } catch {
      return false;
    }
  }, 'Expected an anchored session ID pattern with fixed-width ASCII segments')
  .brand<'AgentAdapterSessionIdPattern'>();

export type AgentAdapterSessionIdPattern = z.infer<typeof agentAdapterSessionIdPatternSchema>;

export function matchesAgentAdapterSessionId(pattern: AgentAdapterSessionIdPattern, value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[^A-Za-z0-9_-]/.test(value) && new RegExp(pattern).test(value);
}

const adapterEntry = z
  .strictObject({
    ...identity,
    clientId: z.string().regex(segment),
    carriers: z
      .array(z.enum(CAT_CARRIERS))
      .nonempty()
      .refine((carriers) => new Set(carriers).size === carriers.length, 'Carriers must be unique'),
    implicitBinding: z.boolean().optional(),
    applies: agentAdapterAppliesSchema.optional(),
    catalogProbe: catalogProbe.optional(),
    catalogConfigInputs: catalogConfigInputs.optional(),
    sessionIdPattern: agentAdapterSessionIdPatternSchema.optional(),
    legacyAcp: agentAdapterLegacyAcpSchema.optional(),
    localSessionHistory: localSessionHistory.optional(),
    legacyHistoryLayout: z
      .strictObject({
        partition: z.literal('uuid7-local-day'),
        directory: nativeRelativePath,
        fileName: z.string().regex(/^[a-z0-9_.-]{0,40}\{timestamp\}[a-z0-9_.-]{0,20}\{session\}[a-z0-9_.-]{1,20}$/i),
        coordinator: nativeRelativePath,
        writer: z
          .string()
          .refine(
            (path) =>
              path.split('{session}').length === 2 &&
              nativeRelativePath.safeParse(path.replace('{session}', 'id')).success,
          ),
      })
      .optional(),
    nativeHistorySnapshot: z
      .strictObject({
        home: localNativeHome,
        accountType: z.enum(['api_key', 'oauth']),
        requiresMcpDisabled: z.literal(true).optional(),
      })
      .optional(),
    profileScope: z.enum(['session', 'member']).optional(),
    contextCarrier: z.string().regex(segment).optional(),
    sessionLifetime: z.literal('turn').optional(),
    nativeControls: z
      .strictObject({
        source: z.enum(['codex_app_server', 'claude_sdk', 'opencode_acp', 'kimi_acp', 'agy_cli']),
      })
      .optional(),
    legacyProfile: legacyProfile.optional(),
    legacyAccountProfiles: legacyAccountProfiles.optional(),
    nativeFileResources: z
      .array(nativeFileResource)
      .min(1)
      .max(24)
      .refine((resources) => new Set(resources.map(({ id }) => id)).size === resources.length)
      .optional(),
    nativeAssets: z
      .array(z.strictObject({ id: z.string().regex(segment), path: nativeRelativePath }))
      .min(1)
      .max(8)
      .refine((assets) => new Set(assets.map(({ id }) => id)).size === assets.length)
      .optional(),
    legacyAcpPreferenceDirectory: z.string().regex(segment).optional(),
    launchPlan: z
      .array(agentAdapterLaunchPlanSchema)
      .min(1)
      .max(16)
      .refine((plans) => new Set(plans.map(({ id }) => id)).size === plans.length, 'Launch plan IDs must be unique')
      .refine(
        (plans) => plans.filter(({ diagnosticOnly }) => diagnosticOnly).length <= 1,
        'An adapter may declare one diagnostic plan',
      )
      .optional(),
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
        nativeCompaction: z.boolean().optional(),
        nativeContextFromArtifact: z.boolean().optional(),
        nativeOutputSignatures: z.boolean().optional(),
        isolatedText: z.literal(true).optional(),
        isolatedTextAuth: z.strictObject({ protocol: z.string().regex(segment) }).optional(),
        staleIdentityRequiresHistory: z.literal(true).optional(),
        initialReadReceipt: z.literal(true).optional(),
        mcp: agentAdapterMcpSchema.optional(),
      })
      .optional(),
  })
  .refine(
    (declaration) => !declaration.profileScope || declaration.launchPlan,
    'A private profile requires declared launch plans',
  )
  .refine(
    (declaration) => !declaration.launchPlan?.some(({ carrier }) => carrier && !declaration.carriers.includes(carrier)),
    'Each launch plan carrier must be declared by its adapter',
  )
  .refine(
    ({ launchPlan, nativeControls, operations }) =>
      !launchPlan?.some(
        ({ action, executable }) =>
          (action === 'fork' || action === 'compact') &&
          (!nativeControls ||
            !operations.includes(action) ||
            executable.source !== 'packageNode' ||
            !executable.nativeInput),
      ),
    'Native controls require an admitted package helper and a declared operation',
  )
  .refine(
    (declaration) =>
      !(declaration.legacyProfile && declaration.legacyAccountProfiles) &&
      (!(declaration.legacyProfile || declaration.legacyAccountProfiles) || declaration.profileScope),
    'A legacy profile layout requires a declared private profile',
  )
  .refine(
    (declaration) => !declaration.nativeAssets || declaration.profileScope,
    'Native assets require a declared private profile',
  )
  .refine(
    (declaration) =>
      !declaration.launchPlan?.some(
        ({ executable }) => executable.source === 'packageNode' && executable.nativeInput,
      ) || declaration.profileScope,
    'Native helper input requires a declared private profile',
  )
  .refine(
    (declaration) =>
      !declaration.launchPlan?.some(({ credentialEnv, env }) => credentialEnv || env) || declaration.profileScope,
    'Declared process environments require a declared private profile',
  )
  .refine(
    (declaration) =>
      !(declaration.catalogProbe || declaration.catalogConfigInputs) || declaration.operations.includes('catalog'),
    'Native catalog configuration requires a catalog operation',
  )
  .refine(
    (declaration) =>
      !declaration.localSessionHistory ||
      (declaration.sessionIdPattern &&
        (declaration.operations.includes('listLocalSessions') ||
          declaration.operations.includes('inspectLocalSession'))),
    'A native history projection requires a session ID pattern and a read operation',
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

export function parseAgentAdapterDeclaration(input: unknown) {
  return agentAdapterDeclaration.safeParse(input);
}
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
export const agentAdapterDescription = z.strictObject({
  title: label,
  mcp: agentAdapterMcpSchema.optional(),
  applies: agentAdapterAppliesSchema.optional(),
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
  status: z.enum(['ready', 'not-installed', 'login-required', 'unavailable']),
  version: label.optional(),
  reason: z.string().trim().min(1).max(256).optional(),
  ...agentAdapterDiscoveryMetadataSchema.shape,
});
const choice = z.strictObject({ label, value });
const serviceTiers = z
  .array(z.enum(['standard', 'fast']))
  .max(2)
  .optional();
export const agentAdapterOptions = z.strictObject({
  models: z.array(choice.extend({ efforts: z.array(choice).max(32).optional(), serviceTiers })).max(256),
  configuredModel: agentAdapterDiscoveryMetadataSchema.shape.configuredModel,
  configuredEffort: agentAdapterDiscoveryMetadataSchema.shape.configuredEffort,
  effortOptions: z.array(choice).max(32).optional(),
  thinkingEnabled: z.boolean().optional(),
  serviceTiers,
  defaultServiceTier: z.enum(['standard', 'fast']).optional(),
  defaultServiceTierLabel: label.optional(),
});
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
