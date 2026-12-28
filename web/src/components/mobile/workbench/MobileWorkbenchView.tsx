import {
  BarChart3,
  Brain,
  ChevronLeft,
  ChevronRight,
  Clock,
  Heart,
  Layers,
  Laptop,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { hasAndroidUpdateReady } from "../../../lib/androidBridge";
import type { Agent } from "../../../lib/api";
import type { RelayHostState } from "../../../lib/relayClient";
import type { MobileWorkbenchSection } from "../mobileTypes";
import { MobileHostPill, useAndroidUpdateState } from "../MobileTabChrome";
import { MobileCompanionMemoryPage } from "./MobileCompanionMemoryPage";
import { MobileLongTermMemoryPage } from "./MobileLongTermMemoryPage";
import { MobileProfilesPage } from "./MobileProfilesPage";
import { MobileSchedulesPage } from "./MobileSchedulesPage";
import { MobileUsageCommonsPage } from "./MobileUsageCommonsPage";
import { MobileWorksPage } from "./MobileWorksPage";
import "./MobileWorkbenchView.css";

export interface MobileWorkbenchViewProps {
  section: MobileWorkbenchSection;
  activeHost: RelayHostState | undefined;
  agents: Agent[];
  L: (zh: string, en: string) => string;
  onChangeSection: (next: MobileWorkbenchSection) => void;
  onOpenDevices: () => void;
  onSelectTopic: (topicId: string) => void;
  onAgentUpdated: (agent: Agent) => void;
  showToast: (msg: string) => void;
}

function MobileWorkbenchHome({
  activeHost,
  agentsCount,
  L,
  onChangeSection,
  onOpenDevices,
}: {
  activeHost: RelayHostState | undefined;
  agentsCount: number;
  L: (zh: string, en: string) => string;
  onChangeSection: (next: MobileWorkbenchSection) => void;
  onOpenDevices: () => void;
}) {
  const updateState = useAndroidUpdateState();
  const hasUpdate = hasAndroidUpdateReady(updateState);
  return (
    <div className="m-tab-page">
      <header className="m-page-header">
        <h1 className="m-page-title">{L("工作台", "Workbench")}</h1>
        <MobileHostPill
          activeHost={activeHost}
          hostConnecting={false}
          L={L}
          onOpenDevices={onOpenDevices}
        />
      </header>

      <div className="m-page-scroll">
        <div className="m-bs-sec">
          <span>{L("核心资产与自主进化", "Core workspace")}</span>
        </div>
        <div className="m-wb-grid">
          <button
            type="button"
            className="m-wb-tile"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("works")}
          >
            <div className="m-wb-tile-top">
              <Layers size={18} />
            </div>
            <div className="m-wb-tile-name">{L("全局作品库", "Works")}</div>
            <div className="m-wb-tile-sub">{L("原型 · 报告 · 叠版", "Previews & versions")}</div>
          </button>

          <button
            type="button"
            className="m-wb-tile"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("memory")}
          >
            <div className="m-wb-tile-top">
              <Heart size={18} />
              <span className="m-wb-badge is-green">{L("可改", "Edit")}</span>
            </div>
            <div className="m-wb-tile-name">{L("主猫活记忆", "Living Memory")}</div>
            <div className="m-wb-tile-sub">{L("编辑 · 锁定 · 10 版恢复", "Edit, lock & restore")}</div>
          </button>

          <button
            type="button"
            className="m-wb-tile"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("schedules")}
          >
            <div className="m-wb-tile-top">
              <Clock size={18} />
              <span className="m-wb-badge is-green">{L("可改", "Edit")}</span>
            </div>
            <div className="m-wb-tile-name">{L("定时任务", "Schedules")}</div>
            <div className="m-wb-tile-sub">{L("开关 · 编辑 · 立即跑", "Toggle, edit & run")}</div>
          </button>

          <button
            type="button"
            className="m-wb-tile"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("profiles")}
          >
            <div className="m-wb-tile-top">
              <Sparkles size={18} />
              <span className="m-wb-badge is-green">{L("可改", "Edit")}</span>
            </div>
            <div className="m-wb-tile-name">{L("成员画像", "Profiles")}</div>
            <div className="m-wb-tile-sub">{L(`${agentsCount} 位成员 · 历史恢复`, `${agentsCount} members`)}</div>
          </button>
        </div>

        <div className="m-bs-sec">
          <span>{L("数据、记忆与设备", "Data, memory & devices")}</span>
        </div>
        <div className="m-bs-group">
          <button
            type="button"
            className="m-bs-row"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("longterm")}
          >
            <Brain size={17} className="m-wb-row-ico" />
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("长期记忆", "Long-term Memory")}</span>
              <span className="m-bs-row-sub">{L("检索、新增与开关", "Search, add & toggle")}</span>
            </span>
            <ChevronRight size={15} className="m-wb-chev" />
          </button>
          <div className="m-bs-div" />
          <button
            type="button"
            className="m-bs-row"
            disabled={!activeHost?.online}
            onClick={() => onChangeSection("usage")}
          >
            <BarChart3 size={17} className="m-wb-row-ico" />
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("用量、额度与共享表", "Usage, Quotas & DB")}</span>
              <span className="m-bs-row-sub">{L("近 7 天花费、本机额度与只读数据表", "7d summary, quotas & tables")}</span>
            </span>
            <ChevronRight size={15} className="m-wb-chev" />
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" onClick={onOpenDevices}>
            <Laptop size={17} className="m-wb-row-ico" />
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("设备配对与外观", "Devices & Appearance")}</span>
              <span className="m-bs-row-sub">
                {hasUpdate && updateState?.latestVersion
                  ? L(`发现客户端新版 v${updateState.latestVersion}`, `App update v${updateState.latestVersion} available`)
                  : activeHost
                    ? L(`当前连接：${activeHost.deviceName}`, `Connected: ${activeHost.deviceName}`)
                    : L("扫码连接你的电脑", "Pair your computer")}
              </span>
            </span>
            {hasUpdate && <span className="m-dev-update-pill">{L("有更新", "Update")}</span>}
            <ChevronRight size={15} className="m-wb-chev" />
          </button>
          <div className="m-bs-div" />
          <div className="m-bs-row m-wb-locked-info">
            <ShieldCheck size={17} className="m-wb-row-ico" />
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("仅本机安全项", "Local-only safety boundary")}</span>
              <span className="m-bs-row-sub">
                {L(
                  "多账号密钥、远程终端、全仓代码树与永久删记忆保持本机限定",
                  "Accounts/keys, terminal, repo tree & permanent memory delete stay local",
                )}
              </span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function MobileWorkbenchView({
  section,
  activeHost,
  agents,
  L,
  onChangeSection,
  onOpenDevices,
  onSelectTopic,
  onAgentUpdated,
  showToast,
}: MobileWorkbenchViewProps) {
  if (section === "home") {
    return (
      <MobileWorkbenchHome
        activeHost={activeHost}
        agentsCount={agents.length}
        L={L}
        onChangeSection={onChangeSection}
        onOpenDevices={onOpenDevices}
      />
    );
  }
  const titles: Record<Exclude<MobileWorkbenchSection, "home">, string> = {
    works: L("全局作品库", "Works"),
    memory: L("主猫活记忆", "Living Memory"),
    schedules: L("定时任务", "Schedules"),
    profiles: L("成员协作画像", "Member Profiles"),
    longterm: L("长期记忆", "Long-term Memory"),
    usage: L("用量与共享数据", "Usage & Data"),
  };
  return (
    <div className="m-tab-page">
      <header className="m-sub-header">
        <button
          type="button"
          className="m-head-back"
          onClick={() => onChangeSection("home")}
          aria-label={L("返回工作台", "Back to workbench")}
        >
          <ChevronLeft size={19} />
          <span>{L("工作台", "Workbench")}</span>
        </button>
        <h1 className="m-sub-title">{titles[section]}</h1>
        <span className="m-sub-spacer" />
      </header>
      <div className="m-page-scroll">
        {section === "works" && (
          <MobileWorksPage
            agents={agents}
            hostId={activeHost?.deviceId}
            L={L}
            showToast={showToast}
            onSelectTopic={onSelectTopic}
          />
        )}
        {section === "memory" && <MobileCompanionMemoryPage L={L} showToast={showToast} />}
        {section === "schedules" && (
          <MobileSchedulesPage agents={agents} L={L} showToast={showToast} />
        )}
        {section === "profiles" && (
          <MobileProfilesPage
            agents={agents}
            L={L}
            showToast={showToast}
            onAgentUpdated={onAgentUpdated}
          />
        )}
        {section === "longterm" && <MobileLongTermMemoryPage L={L} showToast={showToast} />}
        {section === "usage" && <MobileUsageCommonsPage L={L} showToast={showToast} />}
      </div>
    </div>
  );
}
