import { GripVertical, Plus } from "lucide-react";
import type React from "react";
import { isAgentReady, type Agent, type DetectedHarness } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { reorderAgentIds } from "../../lib/memberDraft";
import { resolveAgentRuntimeDisplay } from "../../lib/topicEffort";
import {
  AVATAR_SIZE,
  AgentAvatar,
  HarnessGlyph,
  resolveFormattedAgentRuntime,
} from "../../ui/AgentAvatar";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import "./MemberRoutes.css";
import type { MemberPopover } from "./useMembersDraft";

export interface MemberListSidebarProps {
  agents: Agent[];
  displayedAgents: Agent[];
  harnesses: DetectedHarness[];
  readyInstalledHarnesses: DetectedHarness[];
  unauthInstalledHarnesses: DetectedHarness[];
  missingHarnesses: DetectedHarness[];
  unaddedInstalledHarnesses: DetectedHarness[];
  selectedId: string;
  initialMemberId?: string;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  scanning: boolean;
  syncingDetected: boolean;
  dragState: {
    id: string;
    fromIndex: number;
    toIndex: number;
    deltaY: number;
    stepHeight: number;
  } | null;
  memberScrollRef: React.RefObject<HTMLDivElement | null>;
  memberAddRef: React.RefObject<HTMLButtonElement | null>;
  suppressClickRef: React.RefObject<boolean>;
  emptyMembersLabel: string;
  addMemberLabel: string;
  onPointerDownMember: (e: React.PointerEvent<HTMLButtonElement>, id: string, idx: number) => void;
  onSelectMember: (id: string) => void;
  onCommitOrder: (ids: string[]) => void;
  onSyncDetected: (adapters?: string[]) => void;
  onAddFromHarness: (h: DetectedHarness) => void;
  onRescanHarnesses: () => void;
}

function computeRowTranslateY(
  dragState: MemberListSidebarProps["dragState"],
  isDragging: boolean,
  idx: number,
): number {
  if (!dragState) return 0;
  if (isDragging) return dragState.deltaY;
  if (dragState.fromIndex < dragState.toIndex && idx > dragState.fromIndex && idx <= dragState.toIndex) {
    return -dragState.stepHeight;
  }
  if (dragState.fromIndex > dragState.toIndex && idx >= dragState.toIndex && idx < dragState.fromIndex) {
    return dragState.stepHeight;
  }
  return 0;
}

function MemberListRow({
  agent, idx, displayedAgents, harnesses, selectedId, initialMemberId,
  dragState, suppressClickRef, onPointerDownMember, onSelectMember, onCommitOrder,
}: {
  agent: Agent;
  idx: number;
  displayedAgents: Agent[];
  harnesses: DetectedHarness[];
  selectedId: string;
  initialMemberId?: string;
  dragState: MemberListSidebarProps["dragState"];
  suppressClickRef: React.RefObject<boolean>;
  onPointerDownMember: MemberListSidebarProps["onPointerDownMember"];
  onSelectMember: (id: string) => void;
  onCommitOrder: (ids: string[]) => void;
}) {
  const { L } = useI18n();
  const display = resolveAgentRuntimeDisplay(agent, harnesses);
  const spec = resolveFormattedAgentRuntime(agent, harnesses);
  const modelText = display.modelShortLabel || L("默认模型", "Default model");
  const effortText = display.effortLabel;
  const routeCount = agent.routes?.length ?? 1;
  const quotaHint = !agent.runtimeUnavailable && agent.quotaExhausted
    ? agent.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
    : "";
  const tooltipParts = [
    agent.displayName,
    agent.runtimeUnavailable
      ? L(`未就绪：${agent.runtimeUnavailableReason || "未登录或缺少凭证"}`, `Not ready: ${agent.runtimeUnavailableReason || "Not signed in or missing credentials"}`)
      : spec.fullText,
    quotaHint,
    displayedAgents.length > 1 ? L("按住上下拖动调序", "Drag up/down to reorder") : "",
  ].filter(Boolean);
  const isDragging = dragState?.id === agent.id;
  const translateY = computeRowTranslateY(dragState, isDragging, idx);

  return (
    <button
      type="button"
      data-member-row-id={agent.id}
      autoFocus={initialMemberId === agent.id}
      className={`member-list-item${selectedId === agent.id ? " is-active" : ""}${!isAgentReady(agent) ? " is-dim" : ""}${isDragging ? " is-dragging" : ""}${dragState && !isDragging ? " is-reordering" : ""}${displayedAgents.length > 1 ? " is-draggable" : ""}`}
      style={translateY !== 0 ? { transform: `translateY(${translateY}px)` } : undefined}
      title={tooltipParts.join(" · ")}
      onPointerDown={(e) => onPointerDownMember(e, agent.id, idx)}
      onClick={(e) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          e.preventDefault();
          return;
        }
        onSelectMember(agent.id);
      }}
      onKeyDown={(e) => {
        if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
          e.preventDefault();
          const nextIdx = idx + (e.key === "ArrowUp" ? -1 : 1);
          if (nextIdx >= 0 && nextIdx < displayedAgents.length) {
            onCommitOrder(reorderAgentIds(displayedAgents.map((item) => item.id), idx, nextIdx));
          }
        }
      }}
    >
      {displayedAgents.length > 1 && (
        <span className="member-drag-grip" aria-hidden="true">
          <GripVertical size={11} />
        </span>
      )}
      <AgentAvatar agent={agent} size={AVATAR_SIZE.list} showHarnessCorner />
      <div className="member-list-txt">
        <div className="member-list-top">
          <span className="member-list-name">{agent.displayName}</span>
          {routeCount > 1 && (
            <span className="member-route-count">
              {L(`${routeCount} 路由`, `${routeCount} routes`)}
            </span>
          )}
          {!agent.runtimeUnavailable && effortText && (
            <span className="member-row-effort" data-effort-tier={display.effortTier ?? undefined}>
              {effortText}
            </span>
          )}
        </div>
        {agent.runtimeUnavailable ? (
          <span className="member-row-unready">{L("未就绪", "Not ready")}</span>
        ) : quotaHint ? (
          <span className="member-row-unready is-quota-out" title={quotaHint}>{quotaHint}</span>
        ) : modelText ? (
          <span className="member-row-model">{modelText}</span>
        ) : null}
      </div>
    </button>
  );
}

function MemberAddPopover({
  readyInstalledHarnesses, unauthInstalledHarnesses, missingHarnesses,
  scanning, onAddFromHarness, onRescanHarnesses,
}: {
  readyInstalledHarnesses: DetectedHarness[];
  unauthInstalledHarnesses: DetectedHarness[];
  missingHarnesses: DetectedHarness[];
  scanning: boolean;
  onAddFromHarness: (h: DetectedHarness) => void;
  onRescanHarnesses: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="custom-pop member-add-pop">
      <div className="custom-pop-sec">{L("已就绪的本机 CLI", "Ready local CLIs")}</div>
      {readyInstalledHarnesses.length > 0 ? (
        readyInstalledHarnesses.map((h) => (
          <button key={h.id} type="button" className="custom-pop-item" title={h.path || h.binary} onClick={() => onAddFromHarness(h)}>
            <HarnessGlyph adapter={h.id} size={15} />
            <span className="custom-pop-label">{h.label}</span>
            {h.version && <span className="custom-pop-meta">{h.version}</span>}
          </button>
        ))
      ) : (
        <div className="custom-pop-empty">
          {scanning
            ? L("正在扫描本机 CLI...", "Scanning local CLIs...")
            : unauthInstalledHarnesses.length > 0
              ? L("已装 CLI 均未完成登录或 API 配置", "Installed CLIs are not signed in or configured")
              : L("未检测到已装 CLI", "No installed CLIs detected")}
        </div>
      )}

      {unauthInstalledHarnesses.length > 0 && (
        <>
          <div className="custom-pop-div" />
          <div className="custom-pop-sec">{L("已安装 · 需配置凭证", "Installed · Needs credentials")}</div>
          {unauthInstalledHarnesses.map((h) => (
            <button
              key={h.id} type="button" className="custom-pop-item"
              title={L(`${h.label}（${h.authDetail || "未登录"}）· 点击添加后可前往账号页配置`, `${h.label} (${h.authDetail || "Not signed in"}) · Add then configure in Accounts`)}
              onClick={() => onAddFromHarness(h)}
            >
              <HarnessGlyph adapter={h.id} size={15} />
              <span className="custom-pop-label" style={{ opacity: 0.72 }}>{h.label}</span>
              <span className="custom-pop-meta">{h.authDetail || L("未登录", "Not signed in")}</span>
            </button>
          ))}
        </>
      )}

      {missingHarnesses.length > 0 && (
        <>
          <div className="custom-pop-div" />
          <div className="custom-pop-sec">{L("未检测到", "Not detected")}</div>
          {missingHarnesses.map((h) => (
            <div key={h.id} className="custom-pop-item is-disabled">
              <HarnessGlyph adapter={h.id} size={15} />
              <span className="custom-pop-label">{h.label}</span>
              <span className="custom-pop-meta">{L("未安装", "Not installed")}</span>
            </div>
          ))}
        </>
      )}

      <div className="custom-pop-div" />
      <button type="button" className="custom-pop-item" onClick={onRescanHarnesses}>
        <RefreshSpinner active={scanning} size={13} />
        <span className="custom-pop-label">{L("重新扫描本机 CLI", "Rescan local CLIs")}</span>
      </button>
    </div>
  );
}

export function MemberListSidebar({
  agents, displayedAgents, harnesses, readyInstalledHarnesses, unauthInstalledHarnesses,
  missingHarnesses, unaddedInstalledHarnesses, selectedId, initialMemberId,
  openPop, setOpenPop, scanning, syncingDetected, dragState, memberScrollRef,
  memberAddRef, suppressClickRef, emptyMembersLabel, addMemberLabel,
  onPointerDownMember, onSelectMember, onCommitOrder, onSyncDetected,
  onAddFromHarness, onRescanHarnesses,
}: MemberListSidebarProps) {
  const { L } = useI18n();

  return (
    <div className="member-split-list">
      <div className="member-split-scroll" ref={memberScrollRef}>
        {displayedAgents.length === 0 ? (
          <div className="member-split-empty">{emptyMembersLabel}</div>
        ) : (
          displayedAgents.map((a, idx) => (
            <MemberListRow
              key={a.id} agent={a} idx={idx} displayedAgents={displayedAgents} harnesses={harnesses}
              selectedId={selectedId} initialMemberId={initialMemberId} dragState={dragState}
              suppressClickRef={suppressClickRef} onPointerDownMember={onPointerDownMember}
              onSelectMember={onSelectMember} onCommitOrder={onCommitOrder}
            />
          ))
        )}
      </div>

      {agents.length > 0 && unaddedInstalledHarnesses.length > 0 && (
        <div className="member-discovered-box">
          <div className="member-discovered-head">
            <span>{L("发现本机新 CLI", "New local CLIs found")}</span>
            <button
              type="button" className="member-discovered-all" disabled={syncingDetected}
              onClick={() => onSyncDetected(unaddedInstalledHarnesses.map((h) => h.id))}
            >
              {syncingDetected ? L("加入中…", "Adding…") : L("全部加入", "Add all")}
            </button>
          </div>
          <div className="member-discovered-list">
            {unaddedInstalledHarnesses.map((h) => (
              <button
                key={h.id} type="button" className="member-discovered-item"
                title={L(`一键预置 ${h.label}`, `Add ${h.label}`)} disabled={syncingDetected}
                onClick={() => onSyncDetected([h.id])}
              >
                <HarnessGlyph adapter={h.id} size={18} />
                <span className="member-discovered-name">{h.label}</span>
                <Plus size={13} className="member-discovered-plus" />
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="settings-rail-foot" onClick={(e) => e.stopPropagation()}>
        <button
          ref={memberAddRef} type="button"
          className={`settings-rail-add-btn${openPop === "add" ? " is-open" : ""}`}
          aria-expanded={openPop === "add"}
          onClick={() => setOpenPop(openPop === "add" ? "none" : "add")}
        >
          <Plus size={13} />
          <span>{addMemberLabel}</span>
        </button>

        {openPop === "add" && (
          <MemberAddPopover
            readyInstalledHarnesses={readyInstalledHarnesses}
            unauthInstalledHarnesses={unauthInstalledHarnesses}
            missingHarnesses={missingHarnesses}
            scanning={scanning}
            onAddFromHarness={onAddFromHarness}
            onRescanHarnesses={onRescanHarnesses}
          />
        )}
      </div>
    </div>
  );
}
