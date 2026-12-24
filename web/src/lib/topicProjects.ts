import { api, type Project, type Topic } from "./api.ts";

export async function setPrimaryProject(
  topic: Pick<Topic, "id" | "projects">,
  projectId: string,
  onUpdated: (updated: Topic) => void,
  current: () => Topic | undefined,
): Promise<Project | undefined> {
  if (!projectId || topic.projects[0]?.id === projectId) return;
  const before = current();
  const projectIds = [...new Set([projectId, ...topic.projects.map((p) => p.id)])];
  const updated = await api.setTopicProjects(topic.id, { projectIds });
  // A local PUT can succeed while skipping a project that was just removed.
  if (updated.id !== topic.id || updated.projects[0]?.id !== projectId) return;
  // An SSE update (including archive or deletion) may already have superseded the PUT.
  const latest = current();
  if (latest !== before) {
    if (!latest || latest.archived) return;
    if (latest.projects[0]?.id === projectId) return latest.projects[0];
    // Reorders and read markers replace the snapshot without changing updatedAt.
    if (!before || latest.updatedAt !== before.updatedAt || latest.groupName !== before.groupName ||
        latest.projects.length !== before.projects.length ||
        latest.projects.some((p, index) => p.id !== before.projects[index].id)) return;
    onUpdated({ ...latest, projects: updated.projects, groupName: updated.groupName, updatedAt: updated.updatedAt });
    return updated.projects[0];
  }
  onUpdated(updated);
  return updated.projects[0];
}
