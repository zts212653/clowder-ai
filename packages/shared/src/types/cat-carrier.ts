import type { ClientId } from './cat.js';

/**
 * Member access mode. This is deliberately separate from wire transports such
 * as MCP stdio/HTTP and ACP stdio/httpstream.
 */
export const CAT_CARRIERS = ['cli', 'sdk', 'app_server', 'acp'] as const;
export type CatCarrier = (typeof CAT_CARRIERS)[number];

/** Clients whose native configuration can be inherited without a managed account binding. */
export const NATIVE_TOOL_CLIENTS = ['anthropic', 'openai', 'acp', 'kimi', 'pi', 'opencode'] as const;

/**
 * Host-resolved discovery metadata a plugin declares for its carrier. The Host
 * prefers this declaration over the static client family so a newly supported
 * carrier never has to be added here first.
 */
export interface CatAdapterNativeToolCapability {
  readonly status?: 'ready' | 'not-installed' | 'login-required' | 'unavailable';
  readonly clientId?: string;
  readonly onboardingEligible?: boolean;
  readonly requiresSetup?: boolean;
  readonly defaultCarrier?: CatCarrier;
  readonly supportedCarriers?: readonly CatCarrier[];
  readonly supportsNativeTool?: boolean | Readonly<Partial<Record<CatCarrier, boolean>>>;
}

function declaredNativeToolSupport(
  capability: CatAdapterNativeToolCapability | undefined,
  carrier: CatCarrier | undefined,
): boolean | undefined {
  const declared = capability?.supportsNativeTool;
  if (declared === undefined) return undefined;
  if (declared === true || declared === false) return declared;
  const selected = carrier ?? capability?.defaultCarrier;
  const value = selected === undefined ? undefined : declared[selected];
  return value === undefined ? undefined : value;
}

/** The plugin declaration wins over the static client family when both are present. */
export function catClientSupportsNativeTool(
  clientId: ClientId | string,
  capability?: CatAdapterNativeToolCapability,
  carrier?: CatCarrier,
): boolean {
  const declared = declaredNativeToolSupport(capability, carrier);
  if (declared !== undefined) return declared;
  return NATIVE_TOOL_CLIENTS.some((client) => client === clientId);
}

/**
 * A member may be created without a managed account only when the active
 * adapter is ready and its own declaration says this carrier has native tools.
 */
export function catAdapterReadyForNativeTool(
  capability: CatAdapterNativeToolCapability | undefined,
  carrier: CatCarrier,
): boolean {
  return (
    capability?.status === 'ready' &&
    declaredNativeToolSupport(capability, carrier) === true &&
    capability.requiresSetup !== true &&
    capability.onboardingEligible !== false
  );
}

const CARRIERS_BY_CLIENT: Readonly<Record<string, readonly CatCarrier[]>> = Object.freeze({
  anthropic: ['cli', 'sdk'],
  openai: ['cli', 'app_server'],
  google: ['cli', 'acp'],
  kimi: ['cli', 'acp'],
  pi: ['cli', 'acp'],
  opencode: ['cli', 'acp'],
  acp: ['acp'],
  antigravity: ['cli'],
  catagent: ['cli'],
  codeagent: ['app_server', 'cli'],
  a2a: ['cli'],
});

export function getCatCarrierOptions(clientId: ClientId | string): readonly CatCarrier[] {
  return CARRIERS_BY_CLIENT[clientId] ?? ['cli'];
}

export function catClientSupportsCarrier(clientId: ClientId | string, carrier: CatCarrier): boolean {
  return getCatCarrierOptions(clientId).includes(carrier);
}
