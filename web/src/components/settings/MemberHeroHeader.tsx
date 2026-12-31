import { Camera, ImagePlus, Pencil, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Agent, CatCafePreset, Locale, UIStyle } from "../../lib/api";
import {
  FAMILY_AVATARS,
  FAMILY_AVATAR_SUBGROUPS,
  getInitialAvatarGroup,
  localizeFamilyAvatarLabel,
  localizeFamilySubgroupTitle,
  type AvatarGroupId,
} from "../../lib/avatarCatalog";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { deriveMentionHandle } from "../../lib/memberDraft";
import { AVATAR_GLYPH_SENTINEL, findCatCafePreset } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../../ui/AgentAvatar";
import { RelayAssetImg } from "../../ui/RelayImage";
import type { MemberPopover } from "./useMembersDraft";

export interface MemberHeroHeaderProps {
  draft: Agent;
  aliasesText: string;
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  avatarGroup: AvatarGroupId;
  setAvatarGroup: (g: AvatarGroupId) => void;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  onUploadAvatar: (file: File) => void;
  onResetDefaultName: () => void;
}

interface MemberAvatarPopoverProps {
  draft: Agent;
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  avatarGroup: AvatarGroupId;
  setAvatarGroup: (g: AvatarGroupId) => void;
  onSelectAvatar: (nextAvatar: string) => void;
  onClose: () => void;
  onRequestUpload: () => void;
}

function MemberFamilyAvatarGrid({
  currentAvatar, resolvedLocale, onSelectAvatar,
}: {
  currentAvatar: string;
  resolvedLocale: Locale;
  onSelectAvatar: (nextAvatar: string) => void;
}) {
  return (
    <>
      {FAMILY_AVATAR_SUBGROUPS.map((group) => {
        const groupTitle = localizeFamilySubgroupTitle(group, resolvedLocale);
        return (
          <div key={group.id} className="member-avatar-group">
            <div className="member-avatar-subsec">{groupTitle}</div>
            <div className="member-cat-grid">
              {group.items.map((item) => {
                const label = localizeFamilyAvatarLabel(item, resolvedLocale);
                const active = currentAvatar === item.src;
                return (
                  <button
                    key={item.id} type="button"
                    className={`member-cat-pick${active ? " is-active" : ""}`}
                    title={`${label} · ${groupTitle}`}
                    aria-label={label} aria-pressed={active}
                    onClick={() => onSelectAvatar(item.src)}
                  >
                    <img src={item.src} alt={label} loading="lazy" decoding="async" />
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </>
  );
}

function MemberAvatarPopover({
  draft, presets, uiStyle, resolvedLocale, avatarGroup, setAvatarGroup,
  onSelectAvatar, onClose, onRequestUpload,
}: MemberAvatarPopoverProps) {
  const { L } = useI18n();
  return (
    <div className="custom-pop member-avatar-pop" style={{ top: "calc(100% + 6px)", left: 0 }}>
      <div className="seg seg-full member-avatar-tabs" role="tablist" aria-label={L("头像分组", "Avatar groups")}>
        <button
          type="button" role="tab" aria-selected={avatarGroup === "builtin"}
          className={`seg-btn${avatarGroup === "builtin" ? " is-active" : ""}`}
          onClick={() => setAvatarGroup("builtin")}
        >
          <span>{L("内置猫咪", "Classic")}</span>
          <span className="member-avatar-tab-count">{presets.length}</span>
        </button>
        <button
          type="button" role="tab" aria-selected={avatarGroup === "family"}
          className={`seg-btn${avatarGroup === "family" ? " is-active" : ""}`}
          onClick={() => setAvatarGroup("family")}
        >
          <span>{L("定制家族", "Family")}</span>
          <span className="member-avatar-tab-count">{FAMILY_AVATARS.length}</span>
        </button>
      </div>

      <div className="member-avatar-body thin-scroll" role="tabpanel">
        {avatarGroup === "builtin" ? (
          <div className="member-cat-grid">
            {presets.map((p) => {
              const active =
                draft.avatar === p.avatar ||
                (!draft.avatar && uiStyle === "catcafe" && draft.adapter === p.adapter);
              return (
                <button
                  key={p.adapter} type="button"
                  className={`member-cat-pick${active ? " is-active" : ""}`}
                  title={`${p.nickname} · ${p.breed} (${p.minimalName})`}
                  aria-label={`${p.nickname} · ${p.breed}`}
                  aria-pressed={active}
                  onClick={() => onSelectAvatar(uiStyle === "catcafe" && draft.adapter === p.adapter ? "" : p.avatar)}
                >
                  <RelayAssetImg src={p.avatar} alt={p.nickname} />
                </button>
              );
            })}
          </div>
        ) : (
          <MemberFamilyAvatarGrid
            currentAvatar={draft.avatar}
            resolvedLocale={resolvedLocale}
            onSelectAvatar={onSelectAvatar}
          />
        )}
      </div>
      <div className="custom-pop-div" />
      <button type="button" className="custom-pop-item" onClick={() => { onClose(); onRequestUpload(); }}>
        <ImagePlus size={14} />
        <span className="custom-pop-label">{L("上传自定义图片…", "Upload custom image…")}</span>
      </button>
      {draft.avatar.trim() !== "" && (
        <button type="button" className="custom-pop-item" onClick={() => onSelectAvatar("")}>
          <RotateCcw size={13} />
          <span className="custom-pop-label">{L("恢复风格默认头像", "Restore default style avatar")}</span>
        </button>
      )}
      {uiStyle === "catcafe" && draft.avatar !== AVATAR_GLYPH_SENTINEL && (
        <button type="button" className="custom-pop-item" onClick={() => onSelectAvatar(AVATAR_GLYPH_SENTINEL)}>
          <HarnessGlyph adapter={draft.adapter} size={14} />
          <span className="custom-pop-label">{L("固定使用官方图标", "Always use official icon")}</span>
        </button>
      )}
    </div>
  );
}

export function MemberHeroHeader({
  draft, aliasesText, presets, uiStyle, resolvedLocale, openPop, setOpenPop,
  avatarGroup, setAvatarGroup, updateMemberDraft,
  onUploadAvatar, onResetDefaultName,
}: MemberHeroHeaderProps) {
  const { L } = useI18n();
  const avatarFileInputRef = useRef<HTMLInputElement>(null);
  const nameTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const editingName = nameDraft !== null;
  const label = draft.displayName || draft.name || L("未命名成员", "Unnamed member");

  useEffect(() => {
    if (!editingName && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      nameTriggerRef.current?.focus();
    }
  }, [editingName]);

  const autoHandle = !draft.name.trim() || draft.name.toLowerCase() === deriveMentionHandle(draft.displayName).toLowerCase();
  const previewHandle = editingName && autoHandle ? deriveMentionHandle(nameDraft) : draft.name;

  const commitDisplayName = () => {
    const displayName = nameDraft?.trim();
    setNameDraft(null);
    if (displayName && displayName !== draft.displayName.trim()) {
      updateMemberDraft({ ...draft, displayName, name: previewHandle }, aliasesText, true);
    }
  };

  return (
    <div className="member-hero-b">
      <div className="member-avatar-box" onClick={(e) => e.stopPropagation()}>
        <input
          ref={avatarFileInputRef} type="file" accept="image/png,image/jpeg,image/webp" style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onUploadAvatar(f);
            e.target.value = "";
          }}
        />
        <button
          type="button" className="member-avatar-edit"
          title={L("点击选择猫咪头像、上传图片或还原默认", "Pick a cat avatar, upload an image, or reset to default")}
          onClick={() => {
            if (openPop === "avatar") {
              setOpenPop("none");
            } else {
              setAvatarGroup(getInitialAvatarGroup(draft.avatar));
              setOpenPop("avatar");
            }
          }}
        >
          <AgentAvatar agent={draft} size={AVATAR_SIZE.hero} showHarnessCorner />
          <span className="member-avatar-hover">
            <Camera size={14} />
          </span>
        </button>

        {openPop === "avatar" && (
          <MemberAvatarPopover
            draft={draft} presets={presets} uiStyle={uiStyle} resolvedLocale={resolvedLocale}
            avatarGroup={avatarGroup} setAvatarGroup={setAvatarGroup}
            onSelectAvatar={(nextAvatar) => { updateMemberDraft({ ...draft, avatar: nextAvatar }, aliasesText, true); setOpenPop("none"); }}
            onClose={() => setOpenPop("none")}
            onRequestUpload={() => avatarFileInputRef.current?.click()}
          />
        )}
      </div>

      <div className="member-hero-b-txt">
        {editingName ? (
          <input
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            className="member-name-seamless"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitDisplayName}
            onKeyDown={(e) => {
              if (isImeComposing(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
              e.preventDefault();
              e.stopPropagation();
              restoreFocusRef.current = true;
              if (e.key === "Enter") e.currentTarget.blur();
              else setNameDraft(null);
            }}
            placeholder={L("未命名成员", "Unnamed member")}
            aria-label={L("成员名称", "Member name")}
          />
        ) : (
          <button
            ref={nameTriggerRef}
            type="button"
            className="member-name-trigger"
            title={L("点击修改成员名称", "Click to rename member")}
            aria-label={L(`修改成员名称：${label}`, `Rename member: ${label}`)}
            onClick={() => setNameDraft(draft.displayName)}
          >
            <span className="member-name-text">{label}</span>
            <Pencil size={13} strokeWidth={1.85} className="member-name-pencil" aria-hidden="true" />
          </button>
        )}
        <div className="member-hero-b-handle-row">
          <div className="member-hero-b-handle">@{previewHandle || "member"}</div>
          {draft.customName && findCatCafePreset(presets, draft.adapter) && (
            <button
              type="button" className="member-reset-name-btn"
              title={L("恢复跟随当前风格默认名称（猫咖/简约自动切换）", "Restore default style name (switches automatically with style)")}
              onMouseDown={(e) => { if (editingName) e.preventDefault(); }}
              onClick={() => { setNameDraft(null); onResetDefaultName(); }}
            >
              <RotateCcw size={11} />
              <span>{L("恢复默认名", "Reset name")}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
