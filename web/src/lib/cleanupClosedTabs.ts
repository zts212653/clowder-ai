import { applyClosedTabs, isTabPinned, type CloseScope, type TopicWorkbench, type WorkbenchTab } from "./workbenchTabs.ts";

// A host browser_closed event may arrive before the destroy request resolves.
export async function cleanupClosedTabs(
  targets: WorkbenchTab[], anchor: string, scope: CloseScope,
  read: () => TopicWorkbench | undefined,
  commit: (next: TopicWorkbench) => void,
  pending: Set<string>,
  destroyBrowser: (id: string) => Promise<unknown>,
  deleteTerminal: (id: string) => Promise<unknown>,
) {
  const current = new Map(read()?.tabs.map(t => [t.id, t]));
  const closed: WorkbenchTab[] = [];
  const resources: WorkbenchTab[] = [];
  for (const target of targets) {
    const tab = current.get(target.id);
    if (!tab || tab.kind !== target.kind || isTabPinned(tab) || pending.has(tab.id)) continue;
    if (tab.kind === "terminal" && target.kind === "terminal" && tab.sessionId !== target.sessionId) continue;
    if (tab.kind === "browser" || (tab.kind === "terminal" && tab.sessionId)) {
      pending.add(tab.id);
      resources.push(tab);
    } else closed.push(tab);
  }
  const failed: WorkbenchTab[] = [];
  if (resources.length) {
    const results = await Promise.allSettled(resources.map(async tab => {
      if (tab.kind === "browser") await destroyBrowser(tab.id);
      if (tab.kind === "terminal" && tab.sessionId) await deleteTerminal(tab.sessionId);
    }));
    results.forEach((result, i) => {
      const tab = resources[i];
      pending.delete(tab.id);
      if (result.status === "fulfilled") closed.push(tab);
      else failed.push(tab);
    });
  }
  const state = read();
  if (state) {
    const next = applyClosedTabs(state, closed, anchor, scope);
    if (next !== state) commit(next);
  }
  return failed;
}
