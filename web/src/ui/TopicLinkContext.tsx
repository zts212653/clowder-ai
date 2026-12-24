import { createContext, useContext, type ReactNode } from "react";

export interface TopicLinkContextValue {
  topicTitles: ReadonlyMap<string, string>;
  onSelectTopic?: (topicId: string, messageId?: string) => void;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  loopTitles?: ReadonlyMap<string, string>;
  onSelectLoop?: (loopId: string) => void;
  onOpenMemberSettings?: (memberId?: string) => void;
  knownMemberIds?: ReadonlySet<string>;
}

const EMPTY_TITLES: ReadonlyMap<string, string> = new Map();

const TopicLinkContext = createContext<TopicLinkContextValue>({
  topicTitles: EMPTY_TITLES,
});

export function TopicLinkProvider({
  value,
  children,
}: {
  value: TopicLinkContextValue;
  children: ReactNode;
}) {
  return <TopicLinkContext.Provider value={value}>{children}</TopicLinkContext.Provider>;
}

export function useTopicLinkContext(): TopicLinkContextValue {
  return useContext(TopicLinkContext);
}
