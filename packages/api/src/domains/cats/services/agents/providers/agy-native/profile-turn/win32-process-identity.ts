import type { ProfileTurnOwner } from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';
import {
  evaluateWin32NativeTurnRetirement as evaluate,
  isWin32NativeTurnRetired as isRetired,
  isWin32NativeTurnRetiredSync as isRetiredSync,
  type Win32JobRetirementEvidence,
  type Win32ProcessSnapshotRow,
} from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/win32-process-identity.js';
import { legacyAgyLeaseLayout } from '../legacy-lease-layout.js';

export {
  readWin32ProcessIdentity,
  readWin32ProcessIdentitySync,
} from '../../../../../../plugin/declared/agent-adapter/native-profile-lease/win32-process-identity.js';

export const evaluateWin32NativeTurnRetirement = (
  owner: ProfileTurnOwner,
  home: string,
  snapshot: readonly Win32ProcessSnapshotRow[] | null,
  jobEvidence: Win32JobRetirementEvidence,
  bootedAt?: string,
) => evaluate(owner, home, snapshot, jobEvidence, bootedAt, legacyAgyLeaseLayout);

export const isWin32NativeTurnRetired = (owner: ProfileTurnOwner, home: string) =>
  isRetired(owner, home, legacyAgyLeaseLayout);

export const isWin32NativeTurnRetiredSync = (owner: ProfileTurnOwner, home: string) =>
  isRetiredSync(owner, home, legacyAgyLeaseLayout);
