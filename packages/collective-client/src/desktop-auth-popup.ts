/**
 * Capability-side registration for a desktop auth popup. The desktop shell only
 * opens a child window for an exact, short-lived grant tied to this page's origin,
 * callback and destinations. In a plain browser there is no desktop bridge and
 * `window.open` keeps its normal behavior.
 */
export interface DesktopAuthPopupGrant {
  readonly windowName: string;
  readonly openerOrigin: string;
  readonly callbackOrigin: string;
  readonly destinations: readonly string[];
}

interface DesktopAuthPopupBridge {
  registerAuthPopupGrant?: (grant: DesktopAuthPopupGrant) => Promise<{ id?: unknown } | undefined>;
  revokeAuthPopupGrant?: (grantId: string) => Promise<boolean>;
}

function desktopBridge(): DesktopAuthPopupBridge | undefined {
  const value = (globalThis as { desktopBridge?: unknown }).desktopBridge;
  return value && typeof value === 'object' ? (value as DesktopAuthPopupBridge) : undefined;
}

export async function registerDesktopAuthPopup(
  windowName: string,
  destinations: readonly string[],
): Promise<string | undefined> {
  const bridge = desktopBridge();
  if (!bridge?.registerAuthPopupGrant) return undefined;
  const result = await bridge.registerAuthPopupGrant({
    windowName,
    openerOrigin: location.origin,
    callbackOrigin: location.origin,
    destinations,
  });
  return typeof result?.id === 'string' ? result.id : undefined;
}

export async function revokeDesktopAuthPopup(grantId: string | undefined): Promise<void> {
  if (!grantId) return;
  try {
    await desktopBridge()?.revokeAuthPopupGrant?.(grantId);
  } catch {
    // The desktop shell also revokes the grant when the popup closes or expires.
  }
}
