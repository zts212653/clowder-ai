/**
 * Shared pure helpers for rolling fix-churn / rework metrics.
 * No IO, no git, no new tables: collect.mjs and rsi_probe.mjs both replay the same
 * commit stream through the same definitions so their numbers cannot drift apart.
 */

export const isFixCommitSubject = (subject) =>
  /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subject) || subject.includes("修复");

/** Parse `git log --first-parent -100 --name-status -M -z --format=%x00%x01%s` output. */
export function parseChurnLog(log) {
  return log.split("\0\x01").slice(1).map((commit) => {
    const [subject, ...fields] = commit.split("\0");
    const files = [];
    for (let i = 0; i < fields.length && fields[i];) {
      const status = fields[i++].trim();
      const oldPath = fields[i++];
      const newPath = status.startsWith("R") ? fields[i++] : oldPath;
      files.push([oldPath, status === "D" ? null : newPath]);
    }
    return { subject, files };
  });
}


export const churnLogArgs = ["log", "--first-parent", "-100", "--name-status", "-M", "-z", "--format=%x00%x01%s"];

export function recentBusinessChurn(log, classifyFile) {
  const summary = summarizeRecentChurn(parseChurnLog(log).reverse());
  for (const [file, entry] of summary) {
    if (!entry.fixCount || !classifyFile(file).cat.endsWith("_biz")) summary.delete(file);
  }
  return summary;
}

// Replay oldest first. The last touch follows the same lifetime as the counters.
export function summarizeRecentChurn(commits, { windowSize = 100, reworkWindowSize = 20 } = {}) {
  const files = new Map();
  const lastTouch = new Map();
  for (const [index, commit] of commits.slice(-windowSize).entries()) {
    const fix = isFixCommitSubject(commit.subject);
    const touched = new Set();
    for (const [oldPath, newPath] of commit.files) {
      if (newPath === null) {
        files.delete(oldPath);
        lastTouch.delete(oldPath);
        continue;
      }
      if (oldPath && oldPath !== newPath && files.has(oldPath)) {
        files.set(newPath, files.get(oldPath));
        lastTouch.set(newPath, lastTouch.get(oldPath));
        files.delete(oldPath);
        lastTouch.delete(oldPath);
      }
      touched.add(newPath);
    }
    for (const file of touched) {
      const entry = files.get(file) || { fixCount: 0, totalCount: 0, reworkCount: 0 };
      entry.totalCount++;
      if (fix) {
        entry.fixCount++;
        if (index - lastTouch.get(file) <= reworkWindowSize) entry.reworkCount++;
      }
      lastTouch.set(file, index);
      files.set(file, entry);
    }
  }
  return files;
}
