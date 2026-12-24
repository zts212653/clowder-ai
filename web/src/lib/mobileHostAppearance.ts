import type { topicsApi } from "./api/topics.ts";

export async function loadMobileHostAppearance(
  api: Pick<typeof topicsApi, "getUIStyle" | "listAgents">,
  isStale: () => boolean,
) {
  // The style snapshot includes agents and their inline avatars. Use the normal
  // relay GET budget so a slow transfer doesn't trigger an early tunnel probe.
  const styleSnap = await api.getUIStyle({ timeoutMs: 25_000 }).catch(() => null);
  // A fallback request targets the currently selected host. Skip it after a switch.
  const agents = styleSnap?.agents ?? (isStale() ? null : await api.listAgents());
  return { styleSnap, agents };
}
