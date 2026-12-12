import {
  acquireNativeProfileTurnAsync,
  waitForNativeProfileLease,
} from '../../dist/domains/plugin/declared/agent-adapter/native-profile-lease/acquire.js';
import {
  evaluateWin32NativeTurnRetirement,
  isWin32NativeTurnRetired,
} from '../../dist/domains/plugin/declared/agent-adapter/native-profile-lease/win32-process-identity.js';

const layout = {
  runDirectory: '.cat-cafe-native-runs',
  runMarker: { prefix: '--gemini_dir=', path: '.gemini' },
  orphanCredentialDirectory: ['.gemini', 'config', 'cat-cafe-credentials'],
};

export const acquireProfileTurn = (home, invocationId, coordinate) =>
  acquireNativeProfileTurnAsync(home, layout, invocationId, coordinate);

export const waitForProfileTurn = (home, invocationId, signal, coordinate) =>
  waitForNativeProfileLease(home, { ...coordinate, layout, invocationId, signal });

export const evaluateWindowsRetirement = (owner, home, jobs, evidence, boot) =>
  evaluateWin32NativeTurnRetirement(owner, home, jobs, evidence, boot, layout);

export const isWindowsRetired = (owner, home) => isWin32NativeTurnRetired(owner, home, layout);
