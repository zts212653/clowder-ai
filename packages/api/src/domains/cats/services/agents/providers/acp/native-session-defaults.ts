import { beginDshNativeOverrides, dshDefaultsUnavailable } from './dsh/dsh-native-overrides.js';
import {
  applySessionConfiguration,
  replayableSessionPreferences,
  type SessionConfigurationClient,
} from './session-configuration.js';

type Session = { sessionId: string; configOptions?: unknown; models?: unknown };
type Preferences = { model?: string; effort?: string };
const MAX_DSH_DEFAULTS = 2048;
type DshDefaults = { base: Preferences; modelEfforts: Map<string, string> };
// The original binding can outlive its child and the AcpAgentService instance.
const dshDefaults = new Map<string, DshDefaults>();

/** DSH resumes its saved overrides and has no prompt-free reset for an existing session. */
export async function configureDshNativeSession(
  client: SessionConfigurationClient,
  session: Session,
  scope: string,
  preferences: Preferences,
  fresh: boolean,
  dshDefaultModel?: string,
) {
  const overrides = beginDshNativeOverrides(scope, {
    model: preferences.model !== undefined,
    effort: preferences.effort !== undefined,
  });
  const recorded = overrides.defaults;
  let cached = fresh ? undefined : dshDefaults.get(scope);
  if (!fresh && !cached && recorded) cached = { base: recorded.base, modelEfforts: new Map(recorded.modelEfforts) };
  if (!fresh && !cached && dshDefaultModel === undefined) {
    // A pre-upgrade session may already contain an override. DSH persists every
    // session/new, including a closed diagnostic session, so it cannot establish defaults here.
    if (
      overrides.clearModel ||
      overrides.clearEffort ||
      (!overrides.known && (preferences.model === undefined || preferences.effort === undefined))
    )
      throw dshDefaultsUnavailable();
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
