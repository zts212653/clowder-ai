import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Topic } from "../lib/api";
import { createFriendChatOpener, formatOpenFriendChatError } from "../lib/friendPrivacy";
import { relayClient } from "../lib/relayClient";
import { toast } from "../lib/toast";

export function useFriendChatOpener(opts: {
  onOpened: (
    topic: Topic,
    requestHostId: string,
    isCurrent: () => boolean,
    sourceTopicId?: string,
  ) => void | Promise<void>;
  onError?: (message: string) => void;
  L: (zh: string, en: string) => string;
}) {
  const [openingDeviceId, setOpeningDeviceId] = useState<string | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const openerRef = useRef<ReturnType<typeof createFriendChatOpener> | null>(null);
  if (!openerRef.current) {
    openerRef.current = createFriendChatOpener({
      ensureFriendTopic: (id) => api.ensureFriendTopic(id),
      getActiveHostId: () => relayClient.getActiveHostId(),
      onOpened: (tp, reqHostId, isCurrent, sourceTopicId) =>
        optsRef.current.onOpened(tp, reqHostId, isCurrent, sourceTopicId),
      onError: (err) => {
        const msg = formatOpenFriendChatError(err, optsRef.current.L);
        if (optsRef.current.onError) optsRef.current.onError(msg);
        else toast.error(msg, { id: "friend:open-chat", placement: "below-topbar" });
      },
      onBusyChange: setOpeningDeviceId,
    });
  }
  useEffect(() => {
    let prevHostId = relayClient.getActiveHostId();
    return relayClient.subscribe(() => {
      const nextHostId = relayClient.getActiveHostId();
      if (nextHostId !== prevHostId) {
        prevHostId = nextHostId;
        openerRef.current?.reset();
      }
    });
  }, []);
  const openFriendChat = useCallback(
    (deviceId: string, sourceTopicId?: string) => openerRef.current!.open(deviceId, sourceTopicId),
    [],
  );
  return { openFriendChat, openingDeviceId };
}
