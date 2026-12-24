import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { useUserProfile } from "../../lib/uiStyle";
import { AVATAR_SIZE } from "../../ui/AgentAvatar";
import { HumanAvatarPicker } from "../../ui/HumanAvatarPicker";

export function UserProfileSection() {
  const { L } = useI18n();
  const { userProfile, updateUserProfile } = useUserProfile();
  const [nameDraft, setNameDraft] = useState(userProfile.name);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [errorText, setErrorText] = useState("");
  const lastSyncedNameRef = useRef(userProfile.name);

  useEffect(() => {
    if (userProfile.name !== lastSyncedNameRef.current) {
      lastSyncedNameRef.current = userProfile.name;
      setNameDraft(userProfile.name);
    }
  }, [userProfile.name]);

  useEffect(() => {
    if (!savedFlash) return;
    const t = window.setTimeout(() => setSavedFlash(false), 1600);
    return () => window.clearTimeout(t);
  }, [savedFlash]);

  const commitName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(userProfile.name);
      return;
    }
    if (trimmed === userProfile.name) return;
    setSaving(true);
    setErrorText("");
    try {
      await updateUserProfile({ name: trimmed });
      setSavedFlash(true);
    } catch (err) {
      setNameDraft(userProfile.name);
      setErrorText(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : L("名称保存失败，请重试", "Failed to save name"),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarChange = async (nextAvatar: string) => {
    setErrorText("");
    await updateUserProfile({ avatar: nextAvatar });
    setSavedFlash(true);
  };

  return (
    <>
      <div className="general-sec-head">
        <span className="general-sec-title-wrap">
          <span>{L("我的资料", "My Profile")}</span>
        </span>
        {savedFlash && (
          <span className="general-profile-saved">
            <Check size={12} strokeWidth={2.3} />
            <span>{L("已同步", "Synced")}</span>
          </span>
        )}
      </div>

      <div className="general-profile-card">
        <HumanAvatarPicker
          name={nameDraft || userProfile.name}
          avatar={userProfile.avatar}
          seed="me"
          size={AVATAR_SIZE.hero}
          disabled={saving}
          onChangeAvatar={handleAvatarChange}
          onError={setErrorText}
        />

        <div className="general-profile-fields">
          <div className="general-profile-row">
            <label className="general-profile-label" htmlFor="clowder-user-profile-name">
              {L("称呼", "Name")}
            </label>
            <input
              id="clowder-user-profile-name"
              type="text"
              className="general-profile-input"
              value={nameDraft}
              maxLength={48}
              disabled={saving}
              placeholder={L("例如：小明 · Mac Mini", "e.g. Alex · Mac Mini")}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => void commitName()}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  setNameDraft(userProfile.name);
                  e.currentTarget.blur();
                }
              }}
            />
          </div>
          <div className="general-profile-hint">
            {L(
              "用于对话右侧气泡、好友名片与猫猫群，和「我的名片」实时共用同一份资料",
              "Shown on your chat bubbles, Friend Card, and Cat Groups — synced with My Card",
            )}
          </div>
          {errorText && <div className="general-profile-err">{errorText}</div>}
        </div>
      </div>
    </>
  );
}
