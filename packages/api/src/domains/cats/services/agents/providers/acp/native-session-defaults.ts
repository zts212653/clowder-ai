import { beginDshNativeOverrides, dshDefaultsUnavailable } from './dsh/dsh-native-overrides.js';
import {
  applySessionConfiguration,
  replayableSessionPreferences,
  resolveSessionOption,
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

/**
 * Ask the installed carrier for its own defaults with one prompt-free session. The diagnostic
 * session is only observed and closed; the original conversation stays the sole prompt target.
 */
async function probeDshDefaults(
  client: SessionConfigurationClient,
  probe: (() => Promise<Session>) | undefined,
  preferences: Preferences,
): Promise<DshDefaults> {
  if (!probe) throw dshDefaultsUnavailable();
  let session: Session;
  try {
    session = await probe();
  } catch {
    throw dshDefaultsUnavailable();
  }
  try {
    // Reject an explicit effort against the tool-default model, never the old saved model,
    // so a locally invalid value cannot reach the original binding.
    if (preferences.effort !== undefined) resolveSessionOption(session, 'thought_level', preferences.effort);
    const base = replayableSessionPreferences(session);
    if (preferences.model === undefined && base.model === undefined) throw dshDefaultsUnavailable();
    return { base, modelEfforts: new Map<string, string>() };
  } finally {
    try {
      await client.closeSession?.(session.sessionId);
    } catch {
      // Best-effort cleanup of the diagnostic session; the original binding is untouched.
    }
  }
}

/**
 * This Host records every native binding it creates, so a missing record means an upgrade from a
 * Host that never tracked overrides. The saved selection may already be one, so recover the
 * carrier's own defaults before touching the original conversation.
 */
async function recoverUpgradedDshDefaults(
  client: SessionConfigurationClient,
  session: Session,
  preferences: Preferences,
  probe: (() => Promise<Session>) | undefined,
  tracked: boolean,
): Promise<DshDefaults | undefined> {
  if (tracked) return undefined;
  // Fail a locally invalid explicit model before spending a diagnostic session.
  if (preferences.model !== undefined) resolveSessionOption(session, 'model', preferences.model);
  if (preferences.model !== undefined && preferences.effort !== undefined) return undefined;
  return probeDshDefaults(client, probe, preferences);
}

/** DSH resumes its saved overrides and has no prompt-free reset for an existing session. */
export async function configureDshNativeSession(
  client: SessionConfigurationClient,
  session: Session,
  scope: string,
  preferences: Preferences,
  fresh: boolean,
  dshDefaultModel?: string,
  probe?: () => Promise<Session>,
) {
  const overrides = beginDshNativeOverrides(scope, {
    model: preferences.model !== undefined,
    effort: preferences.effort !== undefined,
  });
  const recorded = overrides.defaults;
  let cached = fresh ? undefined : dshDefaults.get(scope);
  if (!fresh && !cached && recorded) cached = { base: recorded.base, modelEfforts: new Map(recorded.modelEfforts) };
  if (!fresh && !cached && dshDefaultModel === undefined) {
    if (overrides.clearModel || overrides.clearEffort) throw dshDefaultsUnavailable();
    cached = await recoverUpgradedDshDefaults(client, session, preferences, probe, overrides.known);
    if (
      overrides.known &&
      !overrides.wasOverridden &&
      (preferences.model !== undefined || preferences.effort !== undefined)
    )
      cached = { base: replayableSessionPreferences(session), modelEfforts: new Map<string, string>() };
  }
  if (dshDefaultModel !== undefined) {
    // The audited Desktop reselects the model without an effort override, even for the same model.
    const configured = await applySessionConfiguration(
      client,
      session,
      {
        model: preferences.model ?? dshDefaultModel,
        effort: preferences.effort,
      },
      { reselectModel: !fresh && preferences.effort === undefined, beforeSend: overrides.mark },
    );
    overrides.finish(recorded);
    return configured;
  }
  if (!fresh && !cached) {
    // With no recorded override to clear, leave the provider's own settings in place.
    const configured = await applySessionConfiguration(client, session, preferences, {
      beforeSend: overrides.mark,
    });
    overrides.finish();
    return configured;
  }
  const defaults = cached ?? { base: replayableSessionPreferences(session), modelEfforts: new Map<string, string>() };
  if (overrides.clearModel && defaults.base.model === undefined) throw dshDefaultsUnavailable();

  const snapshot = () => ({ base: defaults.base, modelEfforts: [...defaults.modelEfforts] });
  const beforeSend: typeof overrides.mark = (kind) => overrides.mark(kind, snapshot());
  const selected = await applySessionConfiguration(
    client,
    session,
    { model: preferences.model ?? cached?.base.model },
    { beforeSend },
  );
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
  if (overrides.clearEffort && defaultEffort === undefined) throw dshDefaultsUnavailable();
  const configured = await applySessionConfiguration(
    client,
    selected,
    { effort: preferences.effort ?? defaultEffort },
    { beforeSend },
  );
  overrides.finish(snapshot());
  return configured;
}

function rememberDshDefaults(scope: string, defaults: DshDefaults) {
  dshDefaults.delete(scope);
  dshDefaults.set(scope, defaults);
  if (dshDefaults.size > MAX_DSH_DEFAULTS) {
    const oldest = dshDefaults.keys().next();
    if (!oldest.done) dshDefaults.delete(oldest.value);
  }
}
