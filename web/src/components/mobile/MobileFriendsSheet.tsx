import { X } from "lucide-react";
import { useState } from "react";
import { api, type Agent, type FriendsSnapshot, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { FriendsView } from "../FriendsView";
import { MobileBottomSheet } from "./MobileBottomSheet";

export default function MobileFriendsSheet({ agents, onClose, onOpenTopic }: {
  agents: Agent[];
  onClose: () => void;
  onOpenTopic: (topic: Topic) => void;
}) {
  const { L } = useI18n();
  const [snapshot, setSnapshot] = useState<FriendsSnapshot | null>(null);
  const title = L("猫猫好友", "Cat Friends");
  return (
    <MobileBottomSheet open initialExpanded ariaLabel={title} onClose={onClose} header={
      <>
        <h3>{title}</h3>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
          <X size={16} />
        </button>
      </>
    }>
      <FriendsView remoteMode agents={agents} snapshot={snapshot} onSnapshotChange={setSnapshot}
        onOpenFriendTopic={async id => onOpenTopic(await api.ensureFriendTopic(id))} />
    </MobileBottomSheet>
  );
}
