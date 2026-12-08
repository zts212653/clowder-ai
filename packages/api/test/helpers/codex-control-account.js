import { validateCodexNativeAccount } from '../../dist/config/codex-account-native-validation.js';

// A protocol observation input, not a resource/admission owner. The connection retains its launch snapshot.
const expectedByWire = new WeakMap();
export function bindCodexAccountConfiguration(wire, options) {
  const env = options.env;
  if (env?.CODEX_AUTH_MODE) {
    expectedByWire.set(
      wire,
      Object.freeze({
        authMode: env.CODEX_AUTH_MODE === 'api_key' ? 'api_key' : env.CODEX_AUTH_MODE === 'auto' ? 'auto' : 'oauth',
        sqliteHome: env.CODEX_SQLITE_HOME ?? '',
        cwd: options.cwd ?? process.cwd(),
        ...(env.CODEX_AUTH_MODE === 'api_key' && env.CODEX_API_KEY ? { apiKey: env.CODEX_API_KEY } : {}),
        ...(env.CODEX_CAT_EXPECTED_USER_ID && env.CODEX_CAT_EXPECTED_WORKSPACE_ID
          ? {
              credentialHome: env.CODEX_CAT_EXPECTED_CREDENTIAL_HOME ?? '',
              identity: { userId: env.CODEX_CAT_EXPECTED_USER_ID, workspaceId: env.CODEX_CAT_EXPECTED_WORKSPACE_ID },
            }
          : {}),
      }),
    );
  }
  return wire;
}
/** Called on the same initialized connection before any thread, control or inventory business RPC. */
export async function validateCodexAccountConfiguration(wire, request, config = {}) {
  const expected = expectedByWire.get(wire);
  if (!expected) return;
  if (!expected.sqliteHome) throw new Error('codex_native_account_configuration_unavailable');
  await validateCodexNativeAccount(request, expected, config);
}
