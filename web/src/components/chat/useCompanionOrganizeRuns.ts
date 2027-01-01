import { useEffect, useState } from "react";
import { api, type CompanionOrganizeRun, type CompanionSnapshot } from "../../lib/api";

const NO_RUNS: CompanionOrganizeRun[] = [];

/**
 * Organize records for the open companion chat (null snapshot = some other chat).
 * `live` stays on until the records are re-read after a pass, so the running line turns
 * straight into its result instead of flashing the previous one.
 */
export function useCompanionOrganizeRuns(snapshot: CompanionSnapshot | null): {
  runs: CompanionOrganizeRun[];
  live: boolean;
} {
  const [runs, setRuns] = useState<CompanionOrganizeRun[]>(NO_RUNS);
  const [settling, setSettling] = useState(false);
  const enabled = snapshot !== null;
  const organizing = Boolean(snapshot?.organizing);
  const lastOrganizedAt = snapshot?.config.lastOrganizedAt;

  useEffect(() => {
    if (!enabled) {
      setSettling(false);
      return;
    }
    if (organizing) {
      setSettling(true);
      return;
    }
    let stale = false;
    api
      .listCompanionOrganizeRuns()
      .then((res) => {
        if (!stale) setRuns(res.runs ?? NO_RUNS);
      })
      .catch(() => {
        // Display-only: keep what is already shown.
      })
      .finally(() => {
        if (!stale) setSettling(false);
      });
    return () => {
      stale = true;
    };
  }, [enabled, organizing, lastOrganizedAt]);

  return { runs, live: organizing || settling };
}
