import { useCallback, useMemo, useState } from "react";
import type { LibraryProblem, LibraryViewData } from "../../lib/api";
import {
  PROBLEM_CODE_SKILL_UNMANAGED,
  libraryProblemKey,
  loadDismissedProblemKeys,
  pruneDismissedProblemKeys,
  saveDismissedProblemKeys,
  type LibraryTab,
} from "./helpers";

export function useLibraryProblems(
  data: LibraryViewData | null,
  tab: LibraryTab,
  setTab: (tab: LibraryTab) => void,
  bannerRef: React.RefObject<HTMLElement | null>,
) {
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() =>
    loadDismissedProblemKeys(),
  );

  const syncPrunedDismissed = useCallback((problems: LibraryProblem[]) => {
    setDismissedKeys((prev) => {
      const { next, changed } = pruneDismissedProblemKeys(prev, problems);
      if (changed) {
        saveDismissedProblemKeys(next);
      }
      return next;
    });
  }, []);

  const problems = data?.problems ?? [];
  const problemCount = problems.length;

  const visibleProblems = useMemo(
    () => problems.filter((p) => !dismissedKeys.has(libraryProblemKey(p))),
    [problems, dismissedKeys],
  );
  const hasSkillConflict = useMemo(
    () => problems.some((p) => p.code === PROBLEM_CODE_SKILL_UNMANAGED),
    [problems],
  );
  const hasVisibleNonConflict = useMemo(
    () => visibleProblems.some((p) => p.code !== PROBLEM_CODE_SKILL_UNMANAGED),
    [visibleProblems],
  );

  const hiddenCount = problemCount - visibleProblems.length;
  const bannerShowingHere =
    visibleProblems.length > 0 && (tab === "skills" || hasVisibleNonConflict);
  const showReopenButton =
    problemCount > 0 &&
    (hiddenCount > 0 || !bannerShowingHere || (hasSkillConflict && tab !== "skills"));

  const handleDismissProblems = useCallback(() => {
    const next = new Set(dismissedKeys);
    for (const p of problems) {
      next.add(libraryProblemKey(p));
    }
    saveDismissedProblemKeys(next);
    setDismissedKeys(next);
  }, [dismissedKeys, problems]);

  const handleReopenProblems = useCallback(() => {
    const next = new Set(dismissedKeys);
    for (const p of problems) {
      next.delete(libraryProblemKey(p));
    }
    saveDismissedProblemKeys(next);
    setDismissedKeys(next);
    if (hasSkillConflict) {
      setTab("skills");
    }
    window.requestAnimationFrame(() => {
      bannerRef.current?.focus();
      bannerRef.current?.scrollIntoView({ block: "nearest" });
    });
  }, [bannerRef, dismissedKeys, hasSkillConflict, problems, setTab]);

  return {
    visibleProblems,
    problemCount,
    showReopenButton,
    syncPrunedDismissed,
    handleDismissProblems,
    handleReopenProblems,
  };
}
