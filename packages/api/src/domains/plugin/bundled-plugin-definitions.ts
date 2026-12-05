import { validateManifest } from '@clowder-ai/plugin-contract';
import bundledAgentInputs from './bundled-agent-archive-inputs.json' with { type: 'json' };
import { CHATGPT_DOT_PLUGIN_MANIFEST } from './chatgpt-dot-manifest.js';

interface BundledAgentArchiveInput {
  readonly pluginId: string;
  readonly packageName: string;
  readonly version: string;
  readonly sha256: string;
  readonly manifest: unknown;
  readonly adapterDeclaration: {
    readonly protocolVersion: number;
    readonly adapters: readonly {
      readonly id: string;
      readonly clientId: string;
      readonly carriers: readonly string[];
      readonly legacyRefs?: readonly string[];
      readonly implicitBinding?: boolean;
      readonly catalogProbe?: unknown;
      readonly capabilities?: Readonly<Record<string, boolean>>;
    }[];
  };
}

const agentInputs: readonly BundledAgentArchiveInput[] = bundledAgentInputs.packages;

/** The tracked producer receipt is checked against the exact package bytes by the build. */
export const BUNDLED_AGENT_DEFINITIONS = agentInputs.map((input) => {
  if (input.adapterDeclaration.protocolVersion !== 2)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid adapter protocol`);
  const result = validateManifest(input.manifest);
  if (!result.valid || result.manifest.pluginId !== input.pluginId || result.manifest.version !== input.version)
    throw new TypeError(`Bundled Agent archive ${input.pluginId} has an invalid manifest identity`);
  return {
    catalogId: input.pluginId,
    manifest: result.manifest,
    prebuilt: { sha256: input.sha256 },
    producer: input,
  };
});

export const BUNDLED_AGENT_BINDINGS = BUNDLED_AGENT_DEFINITIONS.map(({ manifest, producer }) => ({
  pluginId: manifest.pluginId,
  contributions: producer.adapterDeclaration.adapters,
}));

/** A distribution selects packages here; generic admission never selects client names. */
export const BUNDLED_PLUGIN_DEFINITIONS = [
  ...BUNDLED_AGENT_DEFINITIONS,
  {
    catalogId: 'chatgpt-dot',
    manifest: CHATGPT_DOT_PLUGIN_MANIFEST,
    prebuilt: { sha256: '4c31b455e4243bf93d7d8d6edddd28a68f62144fa6ecfae75870545847bef0c9' },
  },
];
