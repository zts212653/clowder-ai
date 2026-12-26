import { useState } from "react";
import { api, type Agent, type FriendsSnapshot, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { FriendsView } from "../FriendsView";

export default function MobileFriendsSheet({
  agents,
  onOpenTopic,
}: {
  agents: Agent[];
  onOpenTopic: (topic: Topic) => void;
}) {
  const { L } = useI18n();
  const [snapshot, setSnapshot] = useState<FriendsSnapshot | null>(null);
  return (
    <div className="m-tab-page">
      <header className="m-page-header">
        <h1 className="m-page-title">{L("猫友与群聊", "Friends & Groups")}</h1>
      </header>
      <div className="m-page-scroll m-friends-host">
        <FriendsView
          remoteMode
          agents={agents}
          snapshot={snapshot}
          onSnapshotChange={setSnapshot}
          onOpenFriendTopic={async (id) => onOpenTopic(await api.ensureFriendTopic(id))}
        />
      </div>
    </div>
  );
}
