import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { resetPlaces, stepPlace, visitPlace, type NavPlace } from "../lib/navHistory";
import { installNavInput } from "../lib/navInput";
import type { SocialHubTab } from "../lib/socialPlaza";
import type { useAppNavigationState } from "./useAppNavigation";

interface NavigationHistoryOptions {
  nav: ReturnType<typeof useAppNavigationState>;
  /** The topic on screen or behind the current page; null while it is still loading. */
  activeTopicId: string | null;
  isActiveSocialChat: boolean;
  openTopicById: (id: string) => void;
  openFriendsView: () => void;
  openSchedulesView: () => void;
  openUsageView: () => void;
}

function useCurrentPlace({ nav, activeTopicId, isActiveSocialChat }: NavigationHistoryOptions): NavPlace | null {
  const { secondaryView, creatingNewTopic, activeWorkId, activeWorkVersion, friendsSubTab, loopDraftKey } = nav;
  const presetProjectId = nav.newTopicPresetProject?.projectId;
  return useMemo(() => {
    if (secondaryView === "friends") {
      return { view: "friends", id: isActiveSocialChat ? activeTopicId : null, tab: friendsSubTab };
    }
    if (secondaryView === "works") return { view: "works", id: activeWorkId, version: activeWorkVersion };
    if (secondaryView) return { view: secondaryView, id: null };
    if (creatingNewTopic) return { view: "new", id: loopDraftKey ?? null, projectId: presetProjectId };
    // A friend's chat moves to the friends page right after it opens.
    return activeTopicId && !isActiveSocialChat ? { view: "topic", id: activeTopicId } : null;
  }, [
    secondaryView, creatingNewTopic, activeWorkId, activeWorkVersion, friendsSubTab, loopDraftKey,
    presetProjectId, activeTopicId, isActiveSocialChat,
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

  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(
    () =>
      installNavInput((step) => {
        const target = stepPlace(step);
        if (target) openPlace(target, optionsRef.current);
      }),
    [],
  );
}
