import { readCodexAccountIdentity, sameCodexIdentity } from '../../dist/config/codex-account-identity.js';
import { loadCodexControlAccount } from './declared-codex-exec.js';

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
export async function validateCodexAccountConfiguration(wire, request) {
  const expected = expectedByWire.get(wire);
  if (!expected) return;
  if (!expected.sqliteHome) throw new Error('codex_native_account_configuration_unavailable');
  const cleanup = [];
  const verify = await loadCodexControlAccount({ after: (action) => cleanup.push(action) });
  try {
    await verify(
      (method, params) =>
        method === 'clowder/account/activate'
          ? request('account/login/start', { type: 'apiKey', apiKey: expected.apiKey })
          : request(method, params),
      {
        account: {
          mode: expected.authMode,
          stateDirectory: expected.sqliteHome,
          cwd: expected.cwd,
          principalScopeId: expected.identity?.workspaceId,
          ...(expected.apiKey && { credentialSlot: true }),
        },
        ...(expected.identity && {
          async readCurrentPrincipal() {
            const current = readCodexAccountIdentity(expected.credentialHome);
            if (!current || !sameCodexIdentity(expected.identity, current))
              throw new Error('codex_native_account_configuration_conflict:account_identity');
            return { email: current.email };
          },
        }),
      },
    );
  } finally {
    await Promise.all(cleanup.map((action) => action()));
  }
}
