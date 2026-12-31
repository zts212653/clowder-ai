import { useEffect, useState } from "react";

/**
 * Where the user has been, for Back and Forward. The app has no routes, so the list lives here.
 * Opening another page, topic or work is a step; switching a tab inside a page is not, but the
 * place remembers it so that coming back lands on the same tab.
 */
export interface NavPlace {
  view: string;
  /** The topic, work or loop draft shown there. */
  id: string | null;
  tab?: string;
  version?: number | null;
  projectId?: string | null;
}

const MAX_PLACES = 50;

let places: NavPlace[] = [];
let cursor = -1;

function isSamePlace(a: NavPlace | undefined, b: NavPlace): boolean {
  return a?.view === b.view && a.id === b.id;
}

export function resetPlaces(): void {
  places = [];
  cursor = -1;
}

/** Notes where the app is now. After a step this is the place stepped to, so nothing is added. */
export function visitPlace(place: NavPlace): void {
  const current = places[cursor];
  // The friends page opens first and picks its chat a moment later.
  const picksChat = current?.view === "friends" && current.id === null && place.view === "friends";
  if (picksChat || isSamePlace(current, place)) {
    places[cursor] = { ...current, ...place };
    return;
  }
  const end = cursor + 1;
  places = [...places.slice(Math.max(0, end + 1 - MAX_PLACES), end), place];
  cursor = places.length - 1;
}

export function stepPlace(step: -1 | 1): NavPlace | null {
  const target = places[cursor + step];
  if (!target) return null;
  cursor += step;
  return target;
}

/** Adds to what the current place remembers, as long as that page is the one asking. */
export function notePlace(view: string, details: Partial<NavPlace>): void {
  const current = places[cursor];
  if (current?.view === view) Object.assign(current, details);
}

/** Drops places that no longer exist, and the repeats that leaves side by side. */
export function forgetPlaces(gone: (place: NavPlace, isCurrent: boolean) => boolean): void {
  const kept: NavPlace[] = [];
  let nextCursor = -1;
  places.forEach((place, index) => {
    if (!gone(place, index === cursor)) {
      if (!isSamePlace(kept.at(-1), place)) kept.push(place);
      // Of two repeats behind the user, the later one has the tab they left it on.
      else if (index <= cursor) kept[kept.length - 1] = place;
    }
    if (index <= cursor) nextCursor = kept.length - 1;
  });
  places = kept;
  cursor = nextCursor;
}

/**
 * A sent draft became a topic, so Back should not reopen it empty. If the user left meanwhile and
 * is on a new draft, that one stays.
 */
export function forgetSentDraft(draftId: string | undefined, stillOpen: boolean): void {
  forgetPlaces((place, isCurrent) =>
    place.view === "new" && place.id === (draftId ?? null) && (stillOpen || !isCurrent));
}

/** Tab state of a page that Back and Forward return to. */
export function usePageTab<T extends string>(view: string, fallback: T) {
  const [tab, setTab] = useState<T>(() => {
    const current = places[cursor];
    return current?.view === view && current.tab ? (current.tab as T) : fallback;
  });
  // Every render: the page can stay mounted while the place changes under it.
  useEffect(() => notePlace(view, { tab }));
  return [tab, setTab] as const;
}
