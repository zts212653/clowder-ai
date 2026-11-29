import { realpathSync } from 'node:fs';
import { acquireAgyNativeProfileTurnAsync } from '../../agy-native/profile-turn/async.js';

interface ProfileCarriers {
  count: number;
  acquisition: Promise<() => Promise<void>>;
  closing?: Promise<void>;
}

const carriersByProfile = new Map<string, ProfileCarriers>();

/** Pooled carriers in one Host share the same profile slot used by explicit recovery. */
export async function retainAgyAcpProfileCarrier(home: string): Promise<() => Promise<void>> {
  const profileHome = realpathSync(home);
  let carriers = carriersByProfile.get(profileHome);
  while (carriers?.closing) {
    await carriers.closing;
    carriers = carriersByProfile.get(profileHome);
  }
  if (!carriers) {
    // Use the same slot as preparation, with live-carrier retirement proof after a Host crash.
    carriers = { count: 0, acquisition: acquireAgyNativeProfileTurnAsync(profileHome) };
    carriersByProfile.set(profileHome, carriers);
  }
  const retained = carriers;
  retained.count++;
  let release: () => Promise<void>;
  try {
    release = await retained.acquisition;
  } catch (error) {
    if (carriersByProfile.get(profileHome) === retained) carriersByProfile.delete(profileHome);
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (--retained.count > 0) return;
    retained.closing = release().finally(() => carriersByProfile.delete(profileHome));
    await retained.closing;
  };
}
