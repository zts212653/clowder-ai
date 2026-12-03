import { AcpSessionBindingError } from './active-session-cache.js';
import {
  applySessionConfiguration,
  replayableSessionPreferences,
  type SessionConfigurationClient,
} from './session-configuration.js';

type Session = { sessionId: string; configOptions?: unknown; models?: unknown };
type Preferences = { model?: string; effort?: string };
// A concrete client belongs to one spawn generation (account + profile). Cwd and
// requested model are separate cache keys; no defaults cross identities/workspaces.
const defaults = new WeakMap<SessionConfigurationClient, Map<string, Preferences>>();
const MAX_DSH_DEFAULTS = 2048;
type DshDefaults = { base: Preferences; modelEfforts: Map<string, string> };
// The original binding can outlive its child and the AcpAgentService instance.
const dshDefaults = new Map<string, DshDefaults>();

function key(cwd: string, model?: string) {
  return JSON.stringify([cwd, model || '']);
}
function cache(client: SessionConfigurationClient) {
  let result = defaults.get(client);
  if (!result) {
    result = new Map();
    defaults.set(client, result);
  }
  return result;
}
/** Called only on an untouched session/new result, before role effort overrides. */
export async function captureNativeDefaults(
  client: SessionConfigurationClient,
  session: Session,
  cwd: string,
  model?: string,
) {
  cache(client).set(key(cwd), replayableSessionPreferences(session));
  const selected = model ? await applySessionConfiguration(client, session, { model }) : session;
  const result = replayableSessionPreferences(selected);
  cache(client).set(key(cwd, model), result);
  return result;
}

export async function defaultsForNativeResume(
  client: SessionConfigurationClient,
  cwd: string,
  preferences: Preferences,
  probe: () => Promise<Session>,
): Promise<Preferences> {
  if (preferences.model && preferences.effort) return {};
  const existing = cache(client).get(key(cwd, preferences.model));
  if (existing) return existing;
  // ACP has no universal "clear override". A prompt-free session reports native
  // defaults; the caller subsequently loads the original conversation, never
  // adopting this diagnostic session as its history or prompt target.
  const session = await probe();
  try {
    return await captureNativeDefaults(client, session, cwd, preferences.model);
  } finally {
    await client.closeSession?.(session.sessionId);
  }
}

/** DSH resumes its saved overrides and has no prompt-free reset for an existing session. */
export async function configureDshNativeSession(
  client: SessionConfigurationClient,
  session: Session,
  scope: string,
  preferences: Preferences,
  fresh: boolean,
  dshDefaultModel?: string,
) {
  if (dshDefaultModel !== undefined) {
    // The audited Desktop reselects the model without an effort override, even for the same model.
    return applySessionConfiguration(
      client,
      session,
      {
        model: preferences.model ?? dshDefaultModel,
        effort: preferences.effort,
      },
      { reselectModel: !fresh && preferences.effort === undefined },
    );
  }
  const cached = fresh ? undefined : dshDefaults.get(scope);
  if (!fresh && !cached) {
    if (preferences.model === undefined || preferences.effort === undefined) {
      throw new AcpSessionBindingError(
        'dsh_native_defaults_unavailable: 无法确认 DSH 会话的原生默认模型或强度，原会话已保留。',
      );
    }
    // Resume reports the current selection, which may already contain old Host overrides.
    return applySessionConfiguration(client, session, preferences);
  }
  const defaults = cached ?? { base: replayableSessionPreferences(session), modelEfforts: new Map<string, string>() };

  const selected = await applySessionConfiguration(client, session, {
    model: preferences.model ?? cached?.base.model,
  });
  const observed = replayableSessionPreferences(selected);
  // DSH selecting a different model clears the previous effort override.
  if ((fresh || selected !== session) && observed.model !== undefined && observed.effort !== undefined) {
    defaults.modelEfforts.set(observed.model, observed.effort);
  }
  const defaultEffort =
    preferences.model === undefined || observed.model === defaults.base.model
      ? defaults.base.effort
      : defaults.modelEfforts.get(observed.model ?? '');
  rememberDshDefaults(scope, defaults);
  return applySessionConfiguration(client, selected, { effort: preferences.effort ?? defaultEffort });
}

function rememberDshDefaults(scope: string, defaults: DshDefaults) {
  dshDefaults.delete(scope);
  dshDefaults.set(scope, defaults);
  if (dshDefaults.size > MAX_DSH_DEFAULTS) {
    const oldest = dshDefaults.keys().next();
    if (!oldest.done) dshDefaults.delete(oldest.value);
  }
}
