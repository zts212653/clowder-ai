import { Camera, ImagePlus, RotateCcw } from "lucide-react";
import { useRef, type RefObject } from "react";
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
import { deriveMentionHandle } from "../../lib/memberDraft";
import { AVATAR_GLYPH_SENTINEL, findCatCafePreset } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../../ui/AgentAvatar";
import { MemberPopoverPortal } from "./MemberPopoverPortal";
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
  isComposingRef: React.RefObject<boolean>;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  flushPendingMemberSave: () => void;
  onUploadAvatar: (file: File) => void;
  onResetDefaultName: () => void;
}

interface MemberAvatarPopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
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
  anchorRef, draft, presets, uiStyle, resolvedLocale, avatarGroup, setAvatarGroup,
  onSelectAvatar, onClose, onRequestUpload,
}: MemberAvatarPopoverProps) {
  const { L } = useI18n();
  return (
    <MemberPopoverPortal anchorRef={anchorRef} align="left" gap={6} role="dialog" className="member-avatar-pop">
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
                  <img src={p.avatar} alt={p.nickname} />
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
    </MemberPopoverPortal>
  );
}

export function MemberHeroHeader({
  draft, aliasesText, presets, uiStyle, resolvedLocale, openPop, setOpenPop,
  avatarGroup, setAvatarGroup, isComposingRef, updateMemberDraft,
  flushPendingMemberSave, onUploadAvatar, onResetDefaultName,
}: MemberHeroHeaderProps) {
  const { L } = useI18n();
  const avatarFileInputRef = useRef<HTMLInputElement>(null);
  const avatarTriggerRef = useRef<HTMLButtonElement>(null);

  const handleDisplayNameChange = (nextDisplayName: string) => {
    const prevAutoHandle = deriveMentionHandle(draft.displayName);
    const shouldSyncName =
      !draft.name.trim() || draft.name.toLowerCase() === prevAutoHandle.toLowerCase();
    updateMemberDraft(
      { ...draft, displayName: nextDisplayName, name: shouldSyncName ? deriveMentionHandle(nextDisplayName) : draft.name },
      aliasesText,
    );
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
          ref={avatarTriggerRef}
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
            anchorRef={avatarTriggerRef}
            draft={draft} presets={presets} uiStyle={uiStyle} resolvedLocale={resolvedLocale}
            avatarGroup={avatarGroup} setAvatarGroup={setAvatarGroup}
            onSelectAvatar={(nextAvatar) => { updateMemberDraft({ ...draft, avatar: nextAvatar }, aliasesText, true); setOpenPop("none"); }}
            onClose={() => setOpenPop("none")}
            onRequestUpload={() => avatarFileInputRef.current?.click()}
          />
        )}
      </div>

      <div className="member-hero-b-txt">
        <input
          className="member-name-seamless"
          value={draft.displayName}
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={(e) => { isComposingRef.current = false; handleDisplayNameChange(e.currentTarget.value); }}
          onChange={(e) => handleDisplayNameChange(e.target.value)}
          onBlur={() => flushPendingMemberSave()}
          onKeyDown={(e) => { if (e.key === "Enter" && !isComposingRef.current) e.currentTarget.blur(); }}
          placeholder={L("未命名成员", "Unnamed member")}
          aria-label={L("成员名称", "Member name")}
        />
        <div className="member-hero-b-handle-row">
          <div className="member-hero-b-handle">@{draft.name || "member"}</div>
          {draft.customName && findCatCafePreset(presets, draft.adapter) && (
            <button
              type="button" className="member-reset-name-btn"
              title={L("恢复跟随当前风格默认名称（猫咖/简约自动切换）", "Restore default style name (switches automatically with style)")}
              onClick={onResetDefaultName}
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
