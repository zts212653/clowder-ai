import type React from "react";
import { Suspense, lazy } from "react";
import type { OpenWork } from "../../ui/MessageWorkCard";
import type { WorkShareContextProps } from "../../lib/workShare";
import type { Agent, Approval, ProjectWorktrees, Topic, Work } from "../../lib/api";

const HtmlVisualFrame = lazy(() =>
  import("../markdown/HtmlVisualFrame").then((m) => ({ default: m.HtmlVisualFrame })),
);

const BrowserTabView = lazy(() =>
  import("../BrowserTabView").then((m) => ({ default: m.BrowserTabView })),
);
const CenterTabViewer = lazy(() =>
  import("../CenterTabViewer").then((m) => ({ default: m.CenterTabViewer })),
);
const WorkPreviewSurface = lazy(() =>
  import("../WorkPreviewSurface").then((m) => ({ default: m.WorkPreviewSurface })),
);
const TerminalTabView = lazy(() => import("../terminal/TerminalTabView"));
import { formatQuickBrowserQuote } from "../../lib/externalLink";
import {
  closeTab,
  makeFileCenterTab,
  makeWorkCenterTab,
  toggleTabPinned,
  upsertTab,
  type TopicWorkbench,
  type WorkbenchTab,
} from "../../lib/workbenchTabs";
import { workQuote } from "../../lib/works";

export type WorkApprovalPin = Extract<WorkbenchTab, { kind: "work" }>["approvalPin"];

export interface WorkbenchTabContentProps {
  activeTopic: Topic;
  activeWorkbenchTab: WorkbenchTab | null;
  agents: Agent[];
  works: Work[];
  worktreeRepos?: ProjectWorktrees[];
  approvalPin: WorkApprovalPin;
  sourceApproval: Approval | undefined;
  workbenchByTopicRef: React.RefObject<Record<string, TopicWorkbench>>;
  applyTopicWorkbench: (
    topicId: string,
    updater: (curr: TopicWorkbench) => TopicWorkbench,
    persist?: boolean,
  ) => void;
  openWorkbenchTab: (topicId: string, tab: WorkbenchTab) => void;
  openWorkView: OpenWork;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  openPreviewPlugins: (fileName: string) => void;
  focusApproval: (withNote: boolean) => void;
  quoteInlineInChat: (token: string) => void;
  quoteInlineInChatRef: React.RefObject<(token: string) => void>;
  quoteInChat: (text: string) => void;
  quoteBlockInChat: (quoteBlock: string) => void;
  shareContext?: WorkShareContextProps;
}

type WorkTab = Extract<WorkbenchTab, { kind: "work" }>;
type BrowserTab = Extract<WorkbenchTab, { kind: "browser" }>;
type TerminalTab = Extract<WorkbenchTab, { kind: "terminal" }>;

function TerminalTabContent({
  activeTopic,
  tab,
  worktreeRepos,
  applyTopicWorkbench,
  quoteInChat,
}: {
  activeTopic: Topic;
  tab: TerminalTab;
  worktreeRepos: ProjectWorktrees[];
  applyTopicWorkbench: WorkbenchTabContentProps["applyTopicWorkbench"];
  quoteInChat: WorkbenchTabContentProps["quoteInChat"];
}) {
  return (
    <Suspense fallback={null}>
      <TerminalTabView
        key={tab.id}
        tab={tab}
        topic={activeTopic}
        worktreeRepos={worktreeRepos}
        onUpdateTab={(patch) =>
          applyTopicWorkbench(activeTopic.id, (curr) => {
            const target = curr.tabs.find((t) => t.id === tab.id && t.kind === "terminal");
            if (!target || target.kind !== "terminal") return curr;
            const changed = (Object.keys(patch) as Array<keyof typeof patch>).some(
              (k) => target[k] !== patch[k],
            );
            if (!changed) return curr;
            return {
              ...curr,
              tabs: curr.tabs.map((t) => (t.id === target.id ? { ...target, ...patch } : t)),
            };
          })
        }
        onQuoteToChat={quoteInChat}
      />
    </Suspense>
  );
}

function BrowserTabContent({
  tab,
  topicId,
  agents,
  workbenchByTopicRef,
  applyTopicWorkbench,
  quoteInlineInChatRef,
}: {
  tab: BrowserTab;
  topicId: string;
  agents: Agent[];
  workbenchByTopicRef: WorkbenchTabContentProps["workbenchByTopicRef"];
  applyTopicWorkbench: WorkbenchTabContentProps["applyTopicWorkbench"];
  quoteInlineInChatRef: WorkbenchTabContentProps["quoteInlineInChatRef"];
}) {
  return (
    <Suspense fallback={null}>
      <BrowserTabView
        key={tab.id}
        tab={tab}
        topicId={topicId}
        agents={agents}
        onPendingUrl={(url) =>
          applyTopicWorkbench(
            topicId,
            (curr) => ({ ...curr, tabs: curr.tabs.map((t) => (t.id === tab.id ? { ...t, url, title: url } : t)) }),
            false,
          )
        }
        onReleased={(id) => {
          for (const [topic, state] of Object.entries(workbenchByTopicRef.current)) {
            const matched = state.tabs.find((t) => t.id === id);
            if (matched?.kind === "browser") {
              applyTopicWorkbench(topic, (curr) =>
                closeTab(matched.pinned ? toggleTabPinned(curr, id) : curr, id),
              );
              break;
            }
          }
        }}
        onQuote={(url, title) =>
          quoteInlineInChatRef.current(formatQuickBrowserQuote(url, title))
        }
      />
    </Suspense>
  );
}

function WorkTabContent({
  activeTopic,
  tab,
  agents,
  works,
  approvalPin,
  sourceApproval,
  applyTopicWorkbench,
  openWorkView,
  openWorkLibrary,
  openPreviewPlugins,
  focusApproval,
  quoteInlineInChat,
  quoteBlockInChat,
  shareContext,
}: {
  activeTopic: Topic;
  tab: WorkTab;
  agents: Agent[];
  works: Work[];
  approvalPin: WorkApprovalPin;
  sourceApproval: Approval | undefined;
  applyTopicWorkbench: WorkbenchTabContentProps["applyTopicWorkbench"];
  openWorkView: OpenWork;
  openWorkLibrary: WorkbenchTabContentProps["openWorkLibrary"];
  openPreviewPlugins: WorkbenchTabContentProps["openPreviewPlugins"];
  focusApproval: WorkbenchTabContentProps["focusApproval"];
  quoteInlineInChat: WorkbenchTabContentProps["quoteInlineInChat"];
  quoteBlockInChat: WorkbenchTabContentProps["quoteBlockInChat"];
  shareContext?: WorkShareContextProps;
}) {
  return (
    <Suspense fallback={null}>
      <WorkPreviewSurface
        embedded
        key={tab.id}
        workId={tab.workId}
        initialVersion={tab.version}
        initialWork={approvalPin ? undefined : works.find((w) => w.id === tab.workId)}
        fallbackRef={approvalPin?.ref}
        onReturn={sourceApproval ? () => focusApproval(false) : undefined}
        onFeedback={
          sourceApproval?.status === "pending" && sourceApproval.allowNote
            ? () => focusApproval(true)
            : undefined
        }
        agents={agents}
        onVersionChange={(version) =>
          applyTopicWorkbench(activeTopic.id, (curr) => upsertTab(curr, { ...tab, version }))
        }
        onOpenPreviewPlugins={openPreviewPlugins}
        onWorkResolved={
          tab.slug !== undefined
            ? undefined
            : (work, version) =>
                applyTopicWorkbench(activeTopic.id, (curr) =>
                  curr.activeTabId === tab.id
                    ? upsertTab(curr, makeWorkCenterTab(work, version, tab.approvalPin))
                    : curr,
                )
        }
        onOpenLibrary={openWorkLibrary}
        onOpenWork={openWorkView}
        onQuoteWork={(work, ver) => quoteInlineInChat(workQuote(work, ver.version))}
        onQuoteSelection={quoteBlockInChat}
        shareContext={shareContext}
      />
    </Suspense>
  );
}

export function WorkbenchTabContent(props: WorkbenchTabContentProps) {
  const {
    activeTopic, activeWorkbenchTab, agents, works, worktreeRepos = [], approvalPin, sourceApproval,
    workbenchByTopicRef, applyTopicWorkbench, openWorkbenchTab, openWorkView, openWorkLibrary,
    openPreviewPlugins, focusApproval, quoteInlineInChat, quoteInlineInChatRef, quoteInChat, quoteBlockInChat, shareContext,
  } = props;
  if (!activeWorkbenchTab) return null;

  if (activeWorkbenchTab.kind === "terminal") {
    return (
      <TerminalTabContent
        activeTopic={activeTopic}
        tab={activeWorkbenchTab}
        worktreeRepos={worktreeRepos}
        applyTopicWorkbench={applyTopicWorkbench}
        quoteInChat={quoteInChat}
      />
    );
  }

  if (activeWorkbenchTab.kind === "browser") {
    return (
      <BrowserTabContent
        tab={activeWorkbenchTab}
        topicId={activeTopic.id}
        agents={agents}
        workbenchByTopicRef={workbenchByTopicRef}
        applyTopicWorkbench={applyTopicWorkbench}
        quoteInlineInChatRef={quoteInlineInChatRef}
      />
    );
  }

  if (activeWorkbenchTab.kind === "work") {
    return (
      <WorkTabContent
        activeTopic={activeTopic}
        tab={activeWorkbenchTab}
        agents={agents}
        works={works}
        approvalPin={approvalPin}
        sourceApproval={sourceApproval}
        applyTopicWorkbench={applyTopicWorkbench}
        openWorkView={openWorkView}
        openWorkLibrary={openWorkLibrary}
        openPreviewPlugins={openPreviewPlugins}
        focusApproval={focusApproval}
        quoteInlineInChat={quoteInlineInChat}
        quoteBlockInChat={quoteBlockInChat}
        shareContext={shareContext}
      />
    );
  }

  if (activeWorkbenchTab.kind === "visual") {
    return (
      <Suspense fallback={null}>
        <HtmlVisualFrame
          embedded
          key={activeWorkbenchTab.id}
          topicId={activeTopic.id}
          title={activeWorkbenchTab.title}
          html={activeWorkbenchTab.html}
          file={activeWorkbenchTab.file}
          onFillComposer={quoteInChat}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={null}>
      <CenterTabViewer
        key={activeWorkbenchTab.id}
        topicId={activeTopic.id}
        tab={activeWorkbenchTab}
        agents={agents}
        onOpenFile={(fileRef) =>
          openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
        }
        onQuoteFile={quoteInlineInChat}
        onQuoteSelection={quoteBlockInChat}
        onOpenWork={openWorkView}
      />
    </Suspense>
  );
}
