import { Archive, ArchiveRestore, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useI18n } from "../../lib/i18n";
import "./ChatArchivedBanner.css";

export function ChatArchivedBanner({
  topicId,
  archived,
  onUnarchiveTopic,
  onDeleteTopicPermanently,
}: {
  topicId: string;
  archived: boolean;
  onUnarchiveTopic?: () => Promise<void>;
  onDeleteTopicPermanently?: () => Promise<void>;
}) {
  const { L } = useI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [topicId, archived]);

  if (!archived) return null;

  return (
    <div className="archived-banner" role="status">
      <div className="archived-banner-text">
        <Archive size={13} className="archived-banner-icon" />
        <span>
          {L(
            "此话题已归档，仅隐藏于侧边栏；发送消息会自动恢复",
            "This topic is archived and hidden from the sidebar; sending a message restores it automatically",
          )}
        </span>
      </div>
      <div className="archived-banner-actions">
        {confirmDelete ? (
          <>
            <span className="archived-delete-warn">
              {L(
                "彻底删除后无法恢复（不会删除本地工作区文件）？",
                "Delete permanently? (Local workspace files are untouched)",
              )}
            </span>
            <button
              type="button"
              className="archived-banner-btn is-danger"
              onClick={() => void onDeleteTopicPermanently?.()}
            >
              {L("确认删除", "Delete")}
            </button>
            <button
              type="button"
              className="archived-banner-btn"
              onClick={() => setConfirmDelete(false)}
            >
              {L("取消", "Cancel")}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="archived-banner-btn is-primary"
              onClick={() => void onUnarchiveTopic?.()}
            >
              <ArchiveRestore size={12.5} />
              <span>{L("恢复到列表", "Restore")}</span>
            </button>
            <button
              type="button"
              className="archived-banner-btn is-muted-danger"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={12} />
              <span>{L("彻底删除", "Delete permanently")}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
