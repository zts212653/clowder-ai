import type { UnixProcessSnapshotEntry } from '../../../../../../../utils/cli-process-ownership.js';
import {
  isNativeTurnRetiredFromSnapshot as isRetired,
  nativeTurnEnvironmentMarkers as environmentMarkers,
  parseNativeTurnOwner as parseOwner,
  type ProfileTurnOwner,
  retireOrphanCredentials as retireCredentials,
} from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';
import { legacyAgyLeaseLayout } from '../legacy-lease-layout.js';

export {
  NativeProfileBusyError as AgyNativeProfileBusyError,
  type NativeProfileTurnScope as AgyNativeTurnScope,
  openNativeTurnStore,
  type ProfileTurnOwner,
  type ProfileTurnWindowsJob,
} from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';

export const nativeTurnEnvironmentMarkers = (owner: ProfileTurnOwner, home: string) =>
  environmentMarkers(owner, home, legacyAgyLeaseLayout);

export const parseNativeTurnOwner = (raw: string, home: string) => parseOwner(raw, home, legacyAgyLeaseLayout);

export const retireOrphanCredentials = (home: string, accountHome: string) =>
  retireCredentials(home, accountHome, legacyAgyLeaseLayout);

export const isNativeTurnRetiredFromSnapshot = (
  owner: ProfileTurnOwner,
  home: string,
  snapshot: ReadonlyMap<number, UnixProcessSnapshotEntry>,
) => isRetired(owner, home, snapshot, legacyAgyLeaseLayout);
