import { useCallback, useMemo, useRef, useState } from "react";
import {
  api,
  type Approval,
  type PaseoSchedulePreview,
  type Schedule,
  type Work,
} from "../lib/api";
import { collectActiveScheduleTopicIds } from "../lib/scheduleTopics";

export function useWorkspaceSecondaryResources(
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [works, setWorks] = useState<Work[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const pendingApprovalsRef = useRef<Approval[]>(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const schedulesRef = useRef<Schedule[]>(schedules);
  schedulesRef.current = schedules;
  const [paseoAvailable, setPaseoAvailable] = useState<PaseoSchedulePreview[]>([]);
  const [schedulesRevision, setSchedulesRevision] = useState(0);

  const refreshWorks = useCallback(async () => {
    setWorks((await api.listWorks()).works ?? []);
  }, []);

  const refreshSchedules = useCallback(async () => {
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
      setPaseoAvailable(res.paseoAvailable ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshInbox = useCallback(async () => {
    try {
      const snap = await api.getInbox();
      setPendingApprovals(snap.pendingApprovals ?? []);
      setHandledApprovals(snap.handledApprovals ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const upsertApproval = useCallback((a: Approval) => {
    if (a.status === "pending") {
      setPendingApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)]);
      setHandledApprovals((prev) => prev.filter((item) => item.id !== a.id));
    } else {
      setPendingApprovals((prev) => prev.filter((item) => item.id !== a.id));
      setHandledApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)].slice(0, 100));
    }
  }, []);

  const removeTopicApprovals = useCallback((topicId: string) => {
    setPendingApprovals((prev) => prev.filter((item) => item.topicId !== topicId));
    setHandledApprovals((prev) => prev.filter((item) => item.topicId !== topicId));
  }, []);

  const upsertWork = useCallback((w: Work) => {
    setWorks((prev) => [w, ...prev.filter((item) => item.id !== w.id)]);
  }, []);

  const removeWork = useCallback(
    (workId: string) => {
      setWorks((prev) => prev.filter((item) => item.id !== workId));
      setActiveWorkId((curr) => (curr === workId ? null : curr));
    },
    [setActiveWorkId],
  );

  const schedulesActiveCount = useMemo(() => schedules.filter((s) => s.enabled).length, [schedules]);
  const schedulesRunning = useMemo(() => schedules.some((s) => s.lastStatus === "running"), [schedules]);
  const schedulesErrorCount = useMemo(
    () =>
      schedules.filter(
        (s) => s.enabled && (s.lastStatus === "error" || s.lastCheckStatus === "error"),
      ).length,
    [schedules],
  );
  const activeScheduleTopicIds = useMemo(() => collectActiveScheduleTopicIds(schedules), [schedules]);

  return {
    works, refreshWorks, upsertWork, removeWork,
    pendingApprovals, pendingApprovalsRef, handledApprovals, refreshInbox, upsertApproval, removeTopicApprovals,
    schedules, schedulesRef, paseoAvailable, schedulesRevision, setSchedulesRevision,
    refreshSchedules, schedulesActiveCount, schedulesRunning, schedulesErrorCount, activeScheduleTopicIds,
  };
}
