import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { forgetPlaces, resetPlaces, stepPlace, visitPlace, type NavPlace } from "../lib/navHistory";
import { installNavInput } from "../lib/navInput";
import type { SocialHubTab } from "../lib/socialPlaza";
import { usePluginSlots } from "../ui/PluginViewFrame";
import type { useAppNavigationState } from "./useAppNavigation";

interface NavigationHistoryOptions {
  nav: ReturnType<typeof useAppNavigationState>;
  /** The topic on screen or behind the current page; null while it is still loading. */
  activeTopicId: string | null;
  isActiveSocialChat: boolean;
  /** Also true with no topics at all, when nobody asked for a new one. */
  showDraftCanvas: boolean;
  openTopicById: (id: string) => void;
  openFriendsView: () => void;
  openSchedulesView: () => void;
  openUsageView: () => void;
}

function useCurrentPlace({ nav, activeTopicId, isActiveSocialChat, showDraftCanvas }: NavigationHistoryOptions): NavPlace | null {
  const { secondaryView, activeWorkId, activeWorkVersion, friendsSubTab, loopDraftKey } = nav;
  return useMemo(() => {
    if (secondaryView === "friends") {
      return { view: "friends", id: isActiveSocialChat ? activeTopicId : null, tab: friendsSubTab };
    }
    if (secondaryView === "works") return { view: "works", id: activeWorkId, version: activeWorkVersion };
    if (secondaryView) return { view: secondaryView, id: null };
    if (showDraftCanvas) return { view: "new", id: loopDraftKey ?? null };
    // A friend's chat moves to the friends page right after it opens.
    return activeTopicId && !isActiveSocialChat ? { view: "topic", id: activeTopicId } : null;
  }, [
    secondaryView, showDraftCanvas, activeWorkId, activeWorkVersion, friendsSubTab, loopDraftKey,
    activeTopicId, isActiveSocialChat,
  ]);
}

function openPlace(place: NavPlace, options: NavigationHistoryOptions): void {
  const { nav } = options;
  switch (place.view) {
    case "topic":
      if (place.id) options.openTopicById(place.id);
      return;
    case "friends":
      if (place.id) options.openTopicById(place.id);
      else options.openFriendsView();
      nav.setFriendsSubTab(place.tab as SocialHubTab);
      return;
    case "new":
      nav.startNewTopic(place.projectId, place.id ?? undefined);
      return;
    case "works":
      nav.openWorkLibrary(place.id, place.version);
      return;
    case "library":
      nav.openLibraryView();
      return;
    case "data":
      nav.openDataView();
      return;
    case "usage":
      options.openUsageView();
      return;
    case "schedules":
      options.openSchedulesView();
      return;
    default:
      nav.openPluginSlot(place.view.slice("plugin:".length));
  }
}

export function useNavigationHistory(options: NavigationHistoryOptions): void {
  const place = useCurrentPlace(options);
  // Before the page's own effects, which note their tab on the place added here.
  useLayoutEffect(() => {
    if (place) visitPlace(place);
  }, [place]);
  // Each paired device has its own topics, and the app remounts when switching between them.
  useLayoutEffect(() => resetPlaces, []);

  const pluginViews = usePluginSlots("sidebar_nav").map((slot) => `plugin:${slot.key}`);
  const latestRef = useRef({ options, pluginViews });
  latestRef.current = { options, pluginViews };
  useEffect(
    () =>
      installNavInput((step) => {
        const latest = latestRef.current;
        // A plugin can be turned off after its page was opened.
        forgetPlaces(({ view }) => view.startsWith("plugin:") && !latest.pluginViews.includes(view));
        const target = stepPlace(step);
        if (target) openPlace(target, latest.options);
      }),
    [],
  );
}
