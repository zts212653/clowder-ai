import { CAT_CARRIERS } from '@cat-cafe/shared';
import { z } from 'zod';

const planId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const packagePath = z
  .string()
  .max(512)
  .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine((path) => !path.split('/').some((part) => part === '.' || part === '..'));

const positionalInput = z.enum(['sessionId', 'resumeSessionId', 'model', 'workspace', 'privateHome', 'prompt']);
const flaggedInput = z.enum(['resumeSessionId', 'model', 'messageImagePaths']);
const credentialName = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/);
const nativeDirectoryName = credentialName.regex(/(?:_HOME|_DIR|_ROOT)$|^(?:PROGRAMDATA|LOCALAPPDATA)$/);
const historyRelativeRoot = z.strictObject({
  directory: z
    .string()
    .max(512)
    .regex(/^[\w. -]+(?:\/[\w. -]+)*$/)
    .refine((value) => value.split('/').every((piece) => piece.trim() === piece && piece !== '.' && piece !== '..')),
  environment: nativeDirectoryName.optional(),
  environmentDirectory: packagePath.optional(),
});
const option = z.string().regex(/^--?[a-zA-Z][\w-]{0,62}$/);
const pathCommand = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const agentAdapterProfileFieldSchema = z
  .string()
  .regex(/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*){0,5}$/)
  .max(160);
const inputToken = '{{input}}';
const frozenInputTemplate = z
  .string()
  .min(1)
  .max(2_048)
  .refine((template) => {
    const pieces = template.split(inputToken);
    if (pieces.length !== 2 || template.includes('\n') || template.includes('\r')) return false;
    try {
      const value: unknown = JSON.parse(pieces.join('""'));
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    } catch {
      return false;
    }
  });

const readOnlyDiscoveryAction = (action: string) => action === 'detect' || action === 'catalog';
const readOnlyDiscoveryNativeInputKeys = new Set(['command', 'nativePathEnvironment', 'catalogEnvironment']);

/** `detect` / `catalog` run stateless probes: only literal argv and no stateful native grants. */
function isReadOnlyDiscoveryArgument(arg: unknown, action: string) {
  return (
    typeof arg === 'string' ||
    (action === 'catalog' &&
      typeof arg === 'object' &&
      arg !== null &&
      'input' in arg &&
      arg.input === 'model' &&
      'flag' in arg &&
      typeof arg.flag === 'string')
  );
}

export const agentAdapterLaunchPlanSchema = z
  .strictObject({
    id: planId,
    action: z.enum([
      'openSession',
      'startTurn',
      'fork',
      'compact',
      'listLocalSessions',
      'inspectLocalSession',
      'detect',
      'catalog',
    ]),
    carrier: z.enum(CAT_CARRIERS).optional(),
    configurationSource: z.enum(['managed_account', 'native_tool']).optional(),
    carrierFallback: z.literal(true).optional(),
    diagnosticOnly: z.literal(true).optional(),
    mode: z.enum(['normal', 'read_only']).optional(),
    requiresNativeProfile: z.literal(true).optional(),
    executable: z.discriminatedUnion('source', [
      z.strictObject({ source: z.literal('path'), command: pathCommand }),
      z.strictObject({ source: z.literal('package'), command: packagePath }),
      z.strictObject({
        source: z.literal('packageNode'),
        command: packagePath.refine((path) => /\.[cm]js$/.test(path)),
        nativeInput: z
          .strictObject({
            command: pathCommand.optional(),
            useFrozenAccountProfile: z.literal(true).optional(),
            historyAppend: z
              .strictObject({ directory: packagePath, suffix: z.string().regex(/^\.[a-z0-9]{1,16}$/) })
              .optional(),
            registeredAcp: z
              .strictObject({
                homeEnvironment: credentialName.regex(/_HOME$/).optional(),
              })
              .optional(),
            accountSlots: z
              .strictObject({ apiKey: credentialName.optional(), endpoint: credentialName.optional() })
              .optional(),
            accountModels: z.literal(true).optional(),
            catalogEnvironment: z
              .array(credentialName.regex(/(?:_MODEL|_EFFORT_LEVEL)$/))
              .max(4)
              .optional(),
            nativeSettings: z.literal(true).optional(),
            compactionHook: z
              .strictObject({
                identity: planId,
                script: packagePath.refine((path) => path.endsWith('.mjs')),
              })
              .optional(),
            scopedWorkspaceRead: z.literal(true).optional(),
            existingProfile: z
              .strictObject({
                homeEnvironment: credentialName,
                homeDirectory: packagePath,
                profileFiles: z.array(packagePath).max(8),
                userFiles: z.array(packagePath).max(8),
                workspaceConfigDirectory: packagePath,
                workspaceFiles: z.array(packagePath).max(8),
                stateDirectory: planId,
                allowLocalReader: z.literal(true).optional(),
                localReadOnlyGroup: z
                  .string()
                  .regex(/^[\w.-](?:[\w. -]{0,126}[\w.-])?$/)
                  .optional(),
              })
              .optional(),
            fileAccount: z.literal(true).optional(),
            mcpConfiguration: z.union([z.literal(true), planId]).optional(),
            workspaceMcpFile: packagePath.optional(),
            messageImages: z.literal(true).optional(),
            generatedImages: z.strictObject({ directory: packagePath, provider: planId, tool: planId }).optional(),
            workspaceInstructions: packagePath.optional(),
            secretHookAsset: packagePath
              .refine((path) => /^secret-[a-z0-9-]+-(?:plugin|hook)\.mjs$/.test(path))
              .optional(),
            nativeConfiguration: z
              .strictObject({
                defaultDirectory: packagePath,
                overrideEnvironment: credentialName,
                identityFile: packagePath,
              })
              .optional(),
            accountStorage: z
              .strictObject({
                homeEnvironment: credentialName,
                lockFile: z
                  .string()
                  .regex(/^\.[a-z0-9][a-z0-9._-]{0,95}$/i)
                  .optional(),
              })
              .optional(),
            nativePathEnvironment: z.array(nativeDirectoryName).max(8).optional(),
            nativeFileEnvironment: z
              .array(
                z.strictObject({
                  name: credentialName.regex(/(?:_DB|_FILE)$/),
                  relativeTo: z
                    .strictObject({
                      win32: historyRelativeRoot.optional(),
                      darwin: historyRelativeRoot.optional(),
                      default: historyRelativeRoot.optional(),
                    })
                    .optional(),
                }),
              )
              .max(4)
              .optional(),
            configuredProfile: z
              .strictObject({
                rootField: agentAdapterProfileFieldSchema,
                rootEnvironment: credentialName.regex(/^CAT_CAFE_[A-Z0-9_]+_PROFILE_ROOT$/).optional(),
                defaultRoot: packagePath,
                nameField: agentAdapterProfileFieldSchema,
                directory: packagePath,
              })
              .optional(),
            acpMcpConfiguration: z.literal(true).optional(),
            scopedMemberMcp: z.union([z.literal(true), z.literal('oauth'), z.literal('selected-account')]).optional(),
            isolatedProfile: z.literal(true).optional(),
            accountCredentialFile: packagePath.optional(),
            accountHistoryControl: z.literal(true).optional(),
            legacyStorageRoots: z
              .array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/))
              .min(1)
              .max(4)
              .optional(),
            resumeBinding: z.literal(true).optional(),
            profileFields: z.array(agentAdapterProfileFieldSchema).max(16).optional(),
            runDirectory: packagePath.optional(),
            profileLease: z
              .strictObject({
                runMarker: z.strictObject({
                  prefix: z.string().regex(/^--[a-zA-Z][\w-]{0,61}=$/),
                  path: packagePath,
                }),
                orphanCredentialDirectory: packagePath,
                scope: z.enum(['profile', 'conversation']).optional(),
              })
              .optional(),
            effectGuard: z.literal(true).optional(),
            approvalBridge: z
              .strictObject({
                providerId: planId,
                method: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_./-]{0,63}$/),
                titlePrefix: z.string().trim().min(1).max(96),
              })
              .optional(),
            skillMount: z
              .string()
              .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
              .optional(),
            recordPreparedInput: z.literal(true).optional(),
          })
          .optional(),
      }),
    ]),
    args: z
      .array(
        z.union([
          z
            .string()
            .max(2048)
            .refine((value) => !value.includes('\0')),
          z.strictObject({ input: positionalInput }),
          z.strictObject({ input: flaggedInput, flag: option }),
          z.strictObject({
            input: z.literal('role'),
            prefix: z
              .string()
              .regex(/^[a-z][a-z0-9._-]{0,63}$/i)
              .optional(),
            suffix: z
              .string()
              .regex(/^[a-z0-9._-]{1,64}$/i)
              .optional(),
          }),
          z.strictObject({
            input: z.literal('privateHome'),
            path: packagePath,
            prefix: z
              .string()
              .regex(/^--[a-zA-Z][\w-]{0,62}=$/)
              .optional(),
          }),
        ]),
      )
      .max(64)
      .refine((args) =>
        args.every(
          (arg, index) =>
            typeof arg === 'string' ||
            arg.input !== 'prompt' ||
            (index === args.length - 1 && args[index - 1] === '--'),
        ),
      ),
    cwd: z.enum(['workspace', 'privateHome']),
    privateCwd: z
      .union([packagePath, z.strictObject({ directory: packagePath, suffix: z.literal('workspaceHash') })])
      .optional(),
    transport: z.literal('stdio'),
    env: z
      .record(
        credentialName,
        z
          .string()
          .max(2_048)
          .refine((value) => !value.includes('\0')),
      )
      .refine((values) => Object.keys(values).length <= 24)
      .optional(),
    credentialEnv: z
      .array(credentialName)
      .min(1)
      .max(16)
      .refine((names) => new Set(names).size === names.length)
      .optional(),
    frozenStdin: z
      .strictObject({
        input: z.enum(['prompt', 'instructions']),
        jsonLine: frozenInputTemplate,
        controlMethods: z
          .array(z.enum(['input', 'inspectInput', 'readConfiguration', 'setConfiguration', 'cancel']))
          .min(1)
          .max(5)
          .optional(),
      })
      .optional(),
  })
  .refine(
    ({ action, diagnosticOnly, executable, cwd, frozenStdin }) =>
      !diagnosticOnly ||
      (action === 'openSession' &&
        executable.source === 'packageNode' &&
        !!executable.nativeInput &&
        !executable.nativeInput.command &&
        !executable.nativeInput.registeredAcp &&
        cwd === 'privateHome' &&
        !frozenStdin),
    'A diagnostic launch requires a private package helper',
  )
  .refine(
    ({ executable, frozenStdin }) =>
      !frozenStdin?.controlMethods || (executable.source === 'packageNode' && !!executable.nativeInput),
    'Frozen input controls require a declared native helper',
  )
  .refine(
    ({ action, executable }) =>
      executable.source !== 'packageNode' ||
      !executable.nativeInput?.nativeFileEnvironment ||
      action === 'listLocalSessions' ||
      action === 'inspectLocalSession',
    'Native history files require a local history operation',
  )
  .refine(({ cwd, privateCwd }) => !privateCwd || cwd === 'privateHome', 'A private cwd must belong to the profile')
  .refine(
    ({ action, executable, frozenStdin }) =>
      executable.source !== 'packageNode' ||
      !executable.nativeInput?.recordPreparedInput ||
      (action === 'startTurn' && (!frozenStdin || frozenStdin.input === 'prompt')),
    'Recording native input requires a turn process',
  )
  .refine(
    ({ action, executable }) =>
      executable.source !== 'packageNode' ||
      !executable.nativeInput?.profileLease ||
      (Boolean(executable.nativeInput.runDirectory) &&
        (action === 'startTurn' ||
          (executable.nativeInput.profileLease.scope === 'profile' &&
            (action === 'listLocalSessions' || action === 'inspectLocalSession')))),
    'A native profile lease requires a private turn directory',
  )
  .refine(
    ({ action, credentialEnv, requiresNativeProfile, frozenStdin, privateCwd, diagnosticOnly, cwd }) =>
      !readOnlyDiscoveryAction(action) ||
      (credentialEnv === undefined &&
        requiresNativeProfile === undefined &&
        frozenStdin === undefined &&
        privateCwd === undefined &&
        diagnosticOnly === undefined &&
        (action !== 'detect' || cwd === 'privateHome')),
    'A read-only discovery plan cannot declare session, credential or private-profile controls',
  )
  .refine(
    ({ action, args }) =>
      !readOnlyDiscoveryAction(action) || args.every((arg) => isReadOnlyDiscoveryArgument(arg, action)),
    'A read-only discovery plan accepts literal arguments only',
  )
  .refine(
    ({ action, executable }) =>
      !readOnlyDiscoveryAction(action) ||
      executable.source !== 'packageNode' ||
      !executable.nativeInput ||
      Object.entries(executable.nativeInput).every(
        ([key, value]) => value === undefined || readOnlyDiscoveryNativeInputKeys.has(key),
      ),
    'A read-only discovery helper cannot declare stateful native inputs',
  );

export type AgentAdapterLaunchPlan = z.infer<typeof agentAdapterLaunchPlanSchema>;

export const agentAdapterPlannedProcessRequestSchema = z.strictObject({
  hostSessionId: z.string().min(1).max(1024),
  planId,
});

export type AgentAdapterPlannedProcessRequest = z.infer<typeof agentAdapterPlannedProcessRequestSchema>;
