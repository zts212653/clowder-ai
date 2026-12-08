import type { NativeProfileLeaseLayout } from '../../../../../plugin/declared/agent-adapter/native-profile-lease/store.js';

/** Installed layout for legacy ACP sessions that have not moved to their declared plan. */
export const legacyAgyLeaseLayout = {
  runDirectory: '.cat-cafe-native-runs',
  runMarker: { prefix: '--gemini_dir=', path: '.gemini' },
  orphanCredentialDirectory: ['.gemini', 'config', 'cat-cafe-credentials'],
  preparationCommand: (command) =>
    /\/security (?:create-keychain|unlock-keychain|set-keychain-settings|default-keychain|list-keychains)\b/.test(
      command,
    ),
} satisfies NativeProfileLeaseLayout;
