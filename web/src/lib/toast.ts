/**
 * Global transient toast store — pure imperative event bus with deduplication,
 * quiet top-pill stacking discipline, and zero React dependency.
 */

export type ToastTone = "success" | "info" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastInput {
  /** Stable deduplication key; defaults to `title`. */
  id?: string;
  tone?: ToastTone;
  title: string;
  detail?: string;
  action?: ToastAction;
  placement?: "top" | "below-topbar";
  /** Auto-dismiss delay in ms. Pass 0 to keep open until explicitly dismissed. */
  durationMs?: number;
}

export interface ToastItem {
  id: string;
  key: string;
  tone: ToastTone;
  title: string;
  detail?: string;
  action?: ToastAction;
  placement?: "top" | "below-topbar";
  durationMs: number;
  count: number;
  seq: number;
}

const MAX_VISIBLE_TOASTS = 2;
const DEFAULT_SUCCESS_MS = 2800;
const DEFAULT_ERROR_MS = 5500;
const DEFAULT_RICH_MS = 6000;

type Listener = (items: ToastItem[]) => void;

let items: ToastItem[] = [];
let nextId = 1;
let nextSeq = 1;
const listeners = new Set<Listener>();

function emit(): void {
  const snapshot = items;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function defaultDurationMs(input: ToastInput, tone: ToastTone): number {
  if (typeof input.durationMs === "number") return Math.max(0, input.durationMs);
  if (tone === "error") return DEFAULT_ERROR_MS;
  if (input.action || input.detail) return DEFAULT_RICH_MS;
  return DEFAULT_SUCCESS_MS;
}

function isSimpleEphemeral(item: { tone: ToastTone; detail?: string; action?: ToastAction }): boolean {
  return item.tone !== "error" && !item.detail && !item.action;
}

function show(input: ToastInput): string {
  const title = input.title.trim();
  if (!title) return "";
  const tone: ToastTone = input.tone ?? "info";
  const key = input.id ?? title;
  const durationMs = defaultDurationMs(input, tone);
  const seq = nextSeq++;

  const existingIdx = items.findIndex((t) => t.key === key);
  if (existingIdx !== -1) {
    const prev = items[existingIdx];
    const updated: ToastItem = {
      ...prev,
      tone,
      title,
      detail: input.detail,
      action: input.action,
      placement: input.placement,
      durationMs,
      count: prev.count + 1,
      seq,
    };
    const next = items.slice();
    next[existingIdx] = updated;
    items = next;
    emit();
    return updated.id;
  }

  const id = `toast-${nextId++}`;
  const created: ToastItem = {
    id,
    key,
    tone,
    title,
    detail: input.detail,
    action: input.action,
    placement: input.placement,
    durationMs,
    count: 1,
    seq,
  };

  // Top quiet-pill stacking rule: a plain ephemeral confirmation replaces any previous
  // plain ephemeral confirmation instead of stacking vertically over the page header.
  let next = isSimpleEphemeral(created)
    ? items.filter((t) => !isSimpleEphemeral(t))
    : items.slice();
  next.push(created);
  if (next.length > MAX_VISIBLE_TOASTS) {
    next = next.slice(next.length - MAX_VISIBLE_TOASTS);
  }
  items = next;
  emit();
  return id;
}

function dismiss(idOrKey?: string): void {
  if (!idOrKey) {
    if (items.length === 0) return;
    items = [];
    emit();
    return;
  }
  const next = items.filter((t) => t.id !== idOrKey && t.key !== idOrKey);
  if (next.length === items.length) return;
  items = next;
  emit();
}

export function getToasts(): ToastItem[] {
  return items;
}

export function subscribeToasts(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetToastsForTest(): void {
  items = [];
  nextId = 1;
  nextSeq = 1;
  emit();
}

type ShortToastOpts = Omit<ToastInput, "tone" | "title">;

export const toast = {
  show,
  dismiss,
  success(title: string, opts?: ShortToastOpts): string {
    return show({ ...opts, tone: "success", title });
  },
  info(title: string, opts?: ShortToastOpts): string {
    return show({ ...opts, tone: "info", title });
  },
  warning(title: string, opts?: ShortToastOpts): string {
    return show({ ...opts, tone: "warning", title });
  },
  error(title: string, opts?: ShortToastOpts): string {
    return show({ ...opts, tone: "error", title });
  },
};
