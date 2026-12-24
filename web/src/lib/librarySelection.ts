export function editLibraryScope(resource: { agents: string[]; allAgents?: boolean; pausedAgents?: string[]; disabled?: boolean }) {
  const allAgents = Boolean(resource.allAgents);
  const agents = resource.disabled && !resource.agents.length ? resource.pausedAgents ?? [] : resource.agents;
  return { agents: allAgents ? [] : agents, allAgents };
}

export function librarySelection(groups: { ids: string[] }[], selected: string[], allAgents?: boolean) {
  const active = (group: { ids: string[] }) =>
    allAgents === true || group.ids.some((id) => selected.includes(id));
  const count = groups.filter(active).length;
  const ids = groups.flatMap((g) => g.ids);
  const all = allAgents ?? (count > 0 && count === groups.length);
  return {
    active, count, all,
    showAll: groups.length > 0,
    toggleAll: () => ({
      agents: !all && allAgents === undefined ? ids : [],
      allAgents: !all,
    }),
    toggleGroup: (group: { ids: string[] }) => ({
      agents: active(group)
        ? (allAgents ? ids : selected).filter((id) => !group.ids.includes(id))
        : [...selected, ...group.ids],
      allAgents: false,
    }),
  };
}
