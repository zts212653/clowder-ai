import { useCallback, useMemo, useRef, useState } from "react";
import {
  api,
  type Approval,
  type PaseoSchedulePreview,
  type Schedule,
  type Work,
} from "../lib/api";
import {
  applyApprovalUpdate,
  reconcileInboxApprovals,
  type InboxApprovalsState,
} from "../lib/inbox";
import { forgetPlaces } from "../lib/navHistory";
import { collectActiveScheduleTopicIds } from "../lib/scheduleTopics";

export function useWorkspaceSecondaryResources(
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [works, setWorks] = useState<Work[]>([]);
  const worksLoadedRef = useRef(false);
  const worksInFlightRef = useRef<Promise<void> | null>(null);
  const [{ pending: pendingApprovals, handled: handledApprovals }, setInboxApprovals] =
    useState<InboxApprovalsState>({ pending: [], handled: [] });
  const pendingApprovalsRef = useRef<Approval[]>(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;
  const inFlightInboxRef = useRef<Approval[] | null>(null);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const schedulesRef = useRef<Schedule[]>(schedules);
  schedulesRef.current = schedules;
  const [paseoAvailable, setPaseoAvailable] = useState<PaseoSchedulePreview[]>([]);
  const [schedulesRevision, setSchedulesRevision] = useState(0);

  const refreshWorks = useCallback(async () => {
    const p = api.listWorks().then((res) => {
      worksLoadedRef.current = true;
      setWorks(res.works ?? []);
    });
    worksInFlightRef.current = p;
    try {
      await p;
    } finally {
      if (worksInFlightRef.current === p) worksInFlightRef.current = null;
    }
  }, []);

  const ensureWorksLoaded = useCallback(() => {
    if (worksLoadedRef.current || worksInFlightRef.current) return;
    void refreshWorks().catch(() => {});
  }, [refreshWorks]);

  const refreshSchedules = useCallback(async () => {
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
      setPaseoAvailable(res.paseoAvailable ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshInbox = useCallback(async (opts?: { pendingOnly?: boolean }) => {
    const buffered: Approval[] = [];
    inFlightInboxRef.current = buffered;
    const pendingOnly = Boolean(opts?.pendingOnly);
    try {
      const snap = await api.getInbox(pendingOnly ? { pendingOnly: true } : undefined);
      if (inFlightInboxRef.current !== buffered) return;
      inFlightInboxRef.current = null;
      setInboxApprovals((prev) =>
        reconcileInboxApprovals(
          snap.pendingApprovals ?? [],
          pendingOnly ? prev.handled : (snap.handledApprovals ?? []),
          buffered,
        ),
      );
    } catch {
      if (inFlightInboxRef.current === buffered) inFlightInboxRef.current = null;
    }
  }, []);

  const upsertApproval = useCallback((a: Approval) => {
    inFlightInboxRef.current?.push(a);
    setInboxApprovals((prev) => applyApprovalUpdate(prev, a));
  }, []);

  const removeTopicApprovals = useCallback((topicId: string) => {
    setInboxApprovals((prev) => ({
      pending: prev.pending.filter((item) => item.topicId !== topicId),
      handled: prev.handled.filter((item) => item.topicId !== topicId),
    }));
  }, []);

  const upsertWork = useCallback((w: Work) => {
    setWorks((prev) => [w, ...prev.filter((item) => item.id !== w.id)]);
  }, []);

  const removeWork = useCallback(
    (workId: string) => {
      forgetPlaces((place) => place.id === workId);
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
    works, worksLoadedRef, refreshWorks, ensureWorksLoaded, upsertWork, removeWork,
    pendingApprovals, pendingApprovalsRef, handledApprovals, refreshInbox, upsertApproval, removeTopicApprovals,
    schedules, schedulesRef, paseoAvailable, schedulesRevision, setSchedulesRevision,
    refreshSchedules, schedulesActiveCount, schedulesRunning, schedulesErrorCount, activeScheduleTopicIds,
  };
}
