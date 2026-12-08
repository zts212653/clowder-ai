import { acquireNativeProfileTurnAsync } from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/acquire.js';
import type { NativeProfileTurnScope } from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';
import { legacyAgyLeaseLayout } from '../legacy-lease-layout.js';

export function acquireAgyNativeProfileTurnAsync(
  home: string,
  invocationId?: string,
  scope: NativeProfileTurnScope = {},
  signal?: AbortSignal,
) {
  return acquireNativeProfileTurnAsync(home, legacyAgyLeaseLayout, invocationId, scope, signal);
}
