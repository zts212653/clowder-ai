import { type PluginManifest, validateManifest } from '@clowder-ai/plugin-contract';
import bundledAgentInputs from './bundled-agent-archive-inputs.json' with { type: 'json' };
import bundledFeatureInputs from './bundled-feature-archive-inputs.json' with { type: 'json' };

export type BundledFeedbackVariant = 'public' | 'intern';

export interface BundledPluginDefinition {
  readonly catalogId: string;
  readonly manifest: PluginManifest;
  readonly agentProvider?: unknown;
  readonly files?: readonly string[];
  readonly prebuilt?: { readonly sha256: string; readonly size?: number; readonly sri?: string };
  /** Distribution policy; absent means enabled and `false` installs without activating. */
  readonly defaultEnabled?: boolean;
}

interface BundledAgentArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly defaultEnabled?: boolean;
  readonly sha256: string;
  readonly size: number;
  readonly sri: string;
  readonly manifest: unknown;
  readonly adapterDeclaration: {
    readonly protocolVersion: number;
    readonly adapters: readonly {
      readonly id: string;
      readonly clientId: string;
      readonly carriers: readonly string[];
      readonly sessionIdPattern?: string;
      readonly legacyRefs?: readonly string[];
      readonly implicitBinding?: boolean;
      readonly legacyAcp?: unknown;
      readonly nativeControls?: { readonly source: string };
      readonly catalogProbe?: unknown;
      readonly catalogConfigInputs?: readonly { readonly path: string; readonly projection?: unknown }[];
      readonly launchPlan?: readonly {
        readonly id: string;
        readonly action: string;
        readonly executable: { readonly source: string; readonly nativeInput?: unknown };
        readonly requiresNativeProfile?: boolean;
      }[];
      readonly capabilities?: Readonly<Record<string, unknown>>;
    }[];
  };
}

const agentInputs: readonly BundledAgentArchiveInput[] = bundledAgentInputs.packages;

/** The tracked producer receipt is checked against the exact package bytes by the build. */
export const BUNDLED_AGENT_DEFINITIONS = agentInputs.map((input) => {
  if (input.adapterDeclaration.protocolVersion !== 2)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid adapter protocol`);
  if (input.defaultEnabled !== undefined && typeof input.defaultEnabled !== 'boolean')
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid defaultEnabled flag`);
  const result = validateManifest(input.manifest);
  if (!result.valid || result.manifest.pluginId !== input.pluginId || result.manifest.version !== input.version)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid manifest identity`);
  return {
    catalogId: input.pluginId,
    manifest: result.manifest,
    prebuilt: { sha256: input.sha256, size: input.size, sri: input.sri },
    ...(input.defaultEnabled === undefined ? {} : { defaultEnabled: input.defaultEnabled }),
    producer: input,
  };
});

export interface BundledFeatureArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly defaultEnabled?: boolean;
  /** Distribution-specific first-install default; absent keeps `defaultEnabled`. */
  readonly defaultEnabledByVariant?: Readonly<Partial<Record<BundledFeedbackVariant, boolean>>>;
  readonly sha256: string;
  readonly size: number;
  readonly sri: string;
  readonly manifest: unknown;
  readonly target?: { readonly platform: string; readonly arch: string };
}

export interface BundledFeatureArchiveInputs {
  readonly packages: readonly BundledFeatureArchiveInput[];
  readonly feedbackIntern?: BundledFeatureArchiveInput;
}

export interface BundledFeatureDefinition extends BundledPluginDefinition {
  readonly producer: BundledFeatureArchiveInput;
}

const PUBLIC_FEEDBACK_PACKAGE = '@clowder-ai/feedback';
const INTERN_FEEDBACK_PACKAGE = '@clowder-ai/feedback-intern';
export const PUBLIC_FEEDBACK_PLUGIN = 'official.feedback';
export const INTERN_FEEDBACK_PLUGIN = 'official.feedback-intern';

function isPublicFeedback(input: BundledFeatureArchiveInput): boolean {
  return input.packageName === PUBLIC_FEEDBACK_PACKAGE || input.pluginId === PUBLIC_FEEDBACK_PLUGIN;
}

function isInternFeedback(input: BundledFeatureArchiveInput): boolean {
  return input.packageName === INTERN_FEEDBACK_PACKAGE || input.pluginId === INTERN_FEEDBACK_PLUGIN;
}

function assertVariantDefaults(input: BundledFeatureArchiveInput): void {
  for (const [variant, value] of Object.entries(input.defaultEnabledByVariant ?? {})) {
    if ((variant !== 'public' && variant !== 'intern') || typeof value !== 'boolean')
      throw new TypeError(`Bundled feature archive ${input.pluginId} has an invalid defaultEnabledByVariant entry`);
  }
}

function withVariantDefaults(
  input: BundledFeatureArchiveInput,
  variant: BundledFeedbackVariant,
): BundledFeatureArchiveInput {
  assertVariantDefaults(input);
  const override = input.defaultEnabledByVariant?.[variant];
  return override === undefined ? input : { ...input, defaultEnabled: override };
}

/** Only the exact values select a variant; an absent value is the public default. */
export function resolveBundledFeedbackVariant(value: string | undefined): BundledFeedbackVariant {
  if (value === undefined || value === 'public') return 'public';
  if (value === 'intern') return 'intern';
  throw new TypeError(`CLOWDER_FEEDBACK_VARIANT must be exactly "public" or "intern"; received "${value}"`);
}

/**
 * Selects the single feedback package for a distribution. A receipt without a
 * `feedbackIntern` entry is already baked, so its packages stay independent of
 * the environment and switching variants cannot alter a compiled result.
 */
export function selectBundledFeatureArchiveInputs(
  inputs: BundledFeatureArchiveInputs,
  variant: string | undefined = process.env.CLOWDER_FEEDBACK_VARIANT,
): readonly BundledFeatureArchiveInput[] {
  const intern = inputs.feedbackIntern;
  if (intern === undefined) return inputs.packages;
  const selected = resolveBundledFeedbackVariant(variant);
  if (intern.packageName !== INTERN_FEEDBACK_PACKAGE || intern.pluginId !== INTERN_FEEDBACK_PLUGIN)
    throw new TypeError('Bundled feature receipt has an invalid intern feedback identity');
  const feedback = inputs.packages.filter(isPublicFeedback);
  if (
    inputs.packages.length !== 7 ||
    inputs.packages.some(isInternFeedback) ||
    feedback.length !== 1 ||
    feedback[0]?.packageName !== PUBLIC_FEEDBACK_PACKAGE ||
    feedback[0]?.pluginId !== PUBLIC_FEEDBACK_PLUGIN
  )
    throw new TypeError('Bundled feature selection requires six shared features and one public feedback receipt');
  if (selected === 'public') return inputs.packages.map((input) => withVariantDefaults(input, selected));
  return inputs.packages.map((input) => withVariantDefaults(input === feedback[0] ? intern : input, selected));
}

export function createBundledFeatureDefinitions(
  inputs: readonly BundledFeatureArchiveInput[],
): readonly BundledFeatureDefinition[] {
  const pluginIds = new Set<string>();
  let hasPublicFeedback = false;
  let hasInternFeedback = false;
  return inputs.map((input) => {
    if (/^official\.rsi(?:-|$)/u.test(input.pluginId) || /^@clowder-ai\/rsi(?:-|$)/u.test(input.packageName))
      throw new TypeError(`RSI is not part of the bundled feature selection: ${input.pluginId}`);
    if (input.defaultEnabled !== undefined && typeof input.defaultEnabled !== 'boolean')
      throw new TypeError(`Bundled feature archive ${input.pluginId} has an invalid defaultEnabled flag`);
    assertVariantDefaults(input);
    const result = validateManifest(input.manifest);
    if (!result.valid || result.manifest.pluginId !== input.pluginId || result.manifest.version !== input.version)
      throw new TypeError(`Bundled feature archive ${input.pluginId} has an invalid manifest identity`);
    if (pluginIds.has(input.pluginId))
      throw new TypeError(`Bundled feature archive ${input.pluginId} appears more than once`);
    pluginIds.add(input.pluginId);
    hasPublicFeedback ||= isPublicFeedback(input);
    hasInternFeedback ||= isInternFeedback(input);
    if (hasPublicFeedback && hasInternFeedback)
      throw new TypeError('A bundled distribution cannot contain both feedback packages');
    return {
      catalogId: input.pluginId,
      manifest: result.manifest,
      prebuilt: { sha256: input.sha256, size: input.size, sri: input.sri },
      ...(input.defaultEnabled === undefined ? {} : { defaultEnabled: input.defaultEnabled }),
      producer: input,
    };
  });
}

const selectedFeatureInputs = selectBundledFeatureArchiveInputs(bundledFeatureInputs);

export const BUNDLED_FEATURE_DEFINITIONS = createBundledFeatureDefinitions(selectedFeatureInputs);

export const BUNDLED_AGENT_BINDINGS = BUNDLED_AGENT_DEFINITIONS.map(({ manifest, producer }) => ({
  pluginId: manifest.pluginId,
  contributions: producer.adapterDeclaration.adapters,
}));

/** A distribution selects packages here; generic admission never selects client names. */
export const BUNDLED_PLUGIN_DEFINITIONS = [...BUNDLED_AGENT_DEFINITIONS, ...BUNDLED_FEATURE_DEFINITIONS];

/** Only the feedback packages are opposed by variant; other plugins never match. */
function isBundledFeedbackPlugin(pluginId: string): boolean {
  return pluginId === PUBLIC_FEEDBACK_PLUGIN || pluginId === INTERN_FEEDBACK_PLUGIN;
}

function selectBundledFeedbackPluginId(pluginIds: readonly string[]): string | undefined {
  return pluginIds.find(isBundledFeedbackPlugin);
}

/** The feedback plugin this build baked into its receipts, if it carries one. */
export const BUNDLED_FEEDBACK_PLUGIN_ID = selectBundledFeedbackPluginId(
  BUNDLED_PLUGIN_DEFINITIONS.map(({ manifest }) => manifest.pluginId),
);

/**
 * An upgrade can leave the other feedback variant installed. That old console
 * must not register a second entry beside the one this distribution baked in.
 * Without a baked feedback plugin nothing is suppressed, so independent and
 * third-party installs keep their registrations.
 */
export function isSupersededBundledFeedbackPlugin(
  pluginId: string,
  bundledFeedbackPluginId: string | undefined,
): boolean {
  return (
    bundledFeedbackPluginId !== undefined && isBundledFeedbackPlugin(pluginId) && pluginId !== bundledFeedbackPluginId
  );
}

export const PLATFORM_BUNDLED_PLUGIN_DEFINITIONS = [
  ...BUNDLED_AGENT_DEFINITIONS,
  ...BUNDLED_FEATURE_DEFINITIONS.filter(
    ({ producer: { target } }) =>
      target === undefined || (target.platform === process.platform && target.arch === process.arch),
  ),
];
