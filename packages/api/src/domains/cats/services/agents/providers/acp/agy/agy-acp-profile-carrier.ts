import { realpathSync } from 'node:fs';
import type { WindowsJobOwnerRecord } from '../../../../../../../utils/windows-job-owner.js';
import { acquireAgyNativeProfileTurnAsync } from '../../agy-native/profile-turn/async.js';

interface ProfileCarriers {
  count: number;
  acquisition: ReturnType<typeof acquireAgyNativeProfileTurnAsync>;
  trackWindowsCarrierJobs: boolean;
  exclusiveRead: boolean;
  closing?: Promise<void>;
}

const carriersByProfile = new Map<string, ProfileCarriers>();

/** Pooled carriers in one Host share the same profile slot used by explicit recovery. */
export async function retainAgyAcpProfileCarrier(home: string, trackWindowsCarrierJobs = false, exclusiveRead = false) {
  const profileHome = realpathSync(home);
  let carriers = carriersByProfile.get(profileHome);
  if (exclusiveRead && carriers) throw new Error('AGY ACP profile already has a carrier');
  while (carriers?.closing) {
    await carriers.closing;
    carriers = carriersByProfile.get(profileHome);
  }
  if (carriers?.exclusiveRead) throw new Error('AGY ACP profile already has a carrier');
  if (!carriers) {
    // Use the same slot as preparation, with live-carrier retirement proof after a Host crash.
    carriers = {
      count: 0,
      acquisition: acquireAgyNativeProfileTurnAsync(profileHome, undefined, {
        trackWindowsCarrierJobs,
        requireUnowned: exclusiveRead,
      }),
      trackWindowsCarrierJobs,
      exclusiveRead,
    };
    carriersByProfile.set(profileHome, carriers);
  }
  if (carriers.trackWindowsCarrierJobs !== trackWindowsCarrierJobs)
    throw new Error('ACP carriers sharing an AGY profile must agree on Windows Job tracking');
  const retained = carriers;
  retained.count++;
  let release: Awaited<ProfileCarriers['acquisition']>;
  try {
    release = await retained.acquisition;
  } catch (error) {
    if (carriersByProfile.get(profileHome) === retained) carriersByProfile.delete(profileHome);
    throw error;
  }

  let released = false;
  let forgetWindowsJob: (() => void) | undefined;
  const releaseCarrier = async () => {
    if (released) return;
    released = true;
    if (--retained.count > 0) {
      forgetWindowsJob?.();
      return;
    }
    retained.closing = release().finally(() => carriersByProfile.delete(profileHome));
    await retained.closing;
  };
  const bind = release.bindWindowsCarrierJob;
  return bind
    ? Object.assign(releaseCarrier, {
        bindWindowsJob(job: WindowsJobOwnerRecord) {
          forgetWindowsJob = bind(job);
        },
      })
    : releaseCarrier;
}
