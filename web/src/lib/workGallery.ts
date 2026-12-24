export const initialGallery = { index: 0, grid: false, thumbs: {} as Record<number, { failed: boolean; generation: number }>, attempts: {} as Record<number, number> };

type Action = { select: number } | { grid: boolean } | { retry: number } | { thumbFailed: number } | { loaded: number };

export function galleryView(state: typeof initialGallery, action: Action) {
  if ("grid" in action) return { ...state, grid: action.grid };
  if ("select" in action) return { ...state, index: action.select, grid: false };
  if ("thumbFailed" in action || "loaded" in action) {
    const failed = "thumbFailed" in action;
    const i = failed ? action.thumbFailed : action.loaded;
    const thumb = state.thumbs[i] ?? { failed: false, generation: 0 };
    if (failed === thumb.failed) return state;
    const generation = failed ? thumb.generation : thumb.generation + 1;
    return { ...state, thumbs: { ...state.thumbs, [i]: { failed, generation } } };
  }
  const i = action.retry;
  return { ...state, attempts: { ...state.attempts, [i]: (state.attempts[i] ?? 0) + 1 } };
}

export function galleryMove(key: string, index: number, count: number) {
  switch (key.toLowerCase()) {
    case "arrowleft": return Math.max(0, index - 1);
    case "arrowright": return Math.min(count - 1, index + 1);
    case "home": return 0;
    case "end": return count - 1;
    default: return null;
  }
}
