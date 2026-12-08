import type { NativeProfileLeaseLayout } from '../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';
import { AGY_NATIVE_CREDENTIAL_DIR } from './agy-native-credential-file.js';
import { AGY_NATIVE_RUNS } from './agy-native-run-profile.js';

/** Installed layout for legacy ACP sessions that have not moved to their declared plan. */
export const legacyAgyLeaseLayout = {
  runDirectory: AGY_NATIVE_RUNS,
  runMarker: { prefix: '--gemini_dir=', path: '.gemini' },
  orphanCredentialDirectory: ['.gemini', 'config', AGY_NATIVE_CREDENTIAL_DIR],
  preparationCommand: (command) =>
    /\/security (?:create-keychain|unlock-keychain|set-keychain-settings|default-keychain|list-keychains)\b/.test(
      command,
    ),
} satisfies NativeProfileLeaseLayout;
