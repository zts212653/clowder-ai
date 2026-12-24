export interface NumberFieldPreset {
  value: number;
  label: string;
  sub?: string;
}

export interface NumberFieldSentinel {
  value: number;
  label: string;
}

export interface NumberFieldSlider {
  min: number;
  max: number;
  step?: number;
}

export function clampNumber(value: number, min?: number, max?: number): number {
  let out = value;
  if (typeof min === "number" && out < min) out = min;
  if (typeof max === "number" && out > max) out = max;
  return out;
}

export function formatNumberTrigger(
  value: number,
  opts: {
    sentinel?: NumberFieldSentinel;
    unit?: string;
  },
): { text: string; showUnit: boolean } {
  if (opts.sentinel && value === opts.sentinel.value) {
    return { text: opts.sentinel.label, showUnit: false };
  }
  return {
    text: String(value),
    showUnit: Boolean(opts.unit),
  };
}

export function parseIntegerDraft(
  raw: string,
  opts: {
    min?: number;
    max?: number;
    sentinel?: NumberFieldSentinel;
  },
): { ok: true; value: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false };
  }
  if (
    opts.sentinel &&
    (trimmed === opts.sentinel.label || trimmed === String(opts.sentinel.value))
  ) {
    return { ok: true, value: opts.sentinel.value };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n)) {
    return { ok: false };
  }
  return { ok: true, value: clampNumber(n, opts.min, opts.max) };
}

export function stepIntegerValue(
  current: number,
  delta: number,
  opts: {
    min?: number;
    max?: number;
    sentinel?: NumberFieldSentinel;
  },
): number {
  if (opts.sentinel && current === opts.sentinel.value) {
    if (delta > 0) {
      const start = Math.max(opts.sentinel.value + 1, delta);
      return clampNumber(start, opts.min, opts.max);
    }
    return opts.sentinel.value;
  }
  return clampNumber(current + delta, opts.min, opts.max);
}

export function sanitizeDecimalInput(raw: string): string {
  // Allow digits and at most one decimal point (non-negative pricing/quantities).
  let seenDot = false;
  let out = "";
  for (const ch of raw) {
    if (ch >= "0" && ch <= "9") {
      out += ch;
    } else if (ch === "." && !seenDot) {
      seenDot = true;
      out += ch;
    }
  }
  return out;
}

export function stepDecimalDraft(
  raw: string,
  delta: number,
  opts: { min?: number; max?: number; decimals?: number },
): string {
  const parsed = Number.parseFloat(raw.trim());
  const base = Number.isFinite(parsed) ? parsed : 0;
  const decimals = opts.decimals ?? 2;
  const next = clampNumber(
    Number((base + delta).toFixed(decimals)),
    opts.min ?? 0,
    opts.max,
  );
  return next.toFixed(decimals);
}

export interface PopoverRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export function computePopoverPosition(
  anchor: PopoverRectLike,
  popWidth: number,
  popHeight: number,
  viewport: { width: number; height: number },
  gap = 6,
  margin = 8,
): { top: number; left: number; placement: "bottom" | "top" } {
  const spaceBelow = viewport.height - anchor.bottom - margin;
  const spaceAbove = anchor.top - margin;
  const placement: "bottom" | "top" =
    spaceBelow >= popHeight + gap || spaceBelow >= spaceAbove ? "bottom" : "top";

  const rawTop =
    placement === "bottom" ? anchor.bottom + gap : anchor.top - popHeight - gap;
  const top = Math.max(margin, Math.min(rawTop, viewport.height - popHeight - margin));

  // Prefer right-aligned to anchor right edge (matches narrow right-side panels & inset rows).
  const rawLeft = anchor.right - popWidth;
  const left = Math.max(margin, Math.min(rawLeft, viewport.width - popWidth - margin));

  return { top, left, placement };
}
