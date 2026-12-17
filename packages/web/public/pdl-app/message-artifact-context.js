/* Optional, project-scoped context. Rendering never waits for the repository lookup. */
'use strict';
const MESSAGE_ARTIFACT_REPOSITORIES = new Map();
function messageArtifactRepository() {
  const data = sidebarData();
  const thread = data.threads.find(function (t) {
    return t.id === chatDataSnapshot.chat.threadId;
  });
  const project = thread && thread.projectPath;
  if (!project) return null;
  const old = MESSAGE_ARTIFACT_REPOSITORIES.get(project);
  if (old && old.until > Date.now()) return old.repo;
  if (MESSAGE_ARTIFACT_REPOSITORIES.size >= 64)
    MESSAGE_ARTIFACT_REPOSITORIES.delete(MESSAGE_ARTIFACT_REPOSITORIES.keys().next().value);
  const entry = { repo: null, until: Date.now() + 60000 };
  MESSAGE_ARTIFACT_REPOSITORIES.set(project, entry);
  Promise.resolve()
    .then(function () {
      return api.get('/api/workspace/chat-repository', { threadId: thread.id });
    })
    .then(function (result) {
      const repo = result && result.repository;
      if (typeof repo !== 'string' || !ARTIFACT_REPO.test(repo)) return;
      entry.repo = repo.toLowerCase();
      chatDataRender();
    })
    .catch(function () {
      /* An unavailable context leaves shorthand as literal text. */
    });
  return null;
}
