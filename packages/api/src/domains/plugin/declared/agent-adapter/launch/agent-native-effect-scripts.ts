import { realpathSync } from 'node:fs';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';

export function agentNativeEffectScripts() {
  return {
    effects: realpathSync(secretRuntimeScript('native-effect-target-guard.mjs')),
    secrets: realpathSync(secretRuntimeScript('secret-native-hook.mjs')),
  };
}
