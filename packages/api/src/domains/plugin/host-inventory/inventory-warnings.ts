export interface InventoryRecordSkippedWarning {
  readonly event: 'plugin_inventory_record_skipped';
  readonly kind: 'package' | 'instance';
  readonly index?: number;
  readonly key?: string;
  readonly reason: string;
}

export interface InventoryRecordSkipInput {
  readonly kind: 'package' | 'instance';
  readonly index?: number;
  readonly key?: string;
  readonly reason: string;
}

export type InventoryWarningReporter = (warning: InventoryRecordSkippedWarning) => void;

const defaultReporter: InventoryWarningReporter = (warning) => {
  try {
    console.warn(JSON.stringify(warning));
  } catch {
    // Warning reporting must never turn a skipped record back into a startup failure.
  }
};

let reporter: InventoryWarningReporter = defaultReporter;

/** The state worker forwards warnings to the Host logger; other callers keep stderr JSON. */
export function setInventoryWarningReporter(next: InventoryWarningReporter | undefined): void {
  reporter = next ?? defaultReporter;
}

function bounded(value: string, max: number): string {
  let sanitized = '';
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    sanitized += point < 0x20 || point === 0x7f ? ' ' : character;
    if (sanitized.length >= max) break;
  }
  return sanitized.slice(0, max);
}

export function reportInventoryRecordSkipped(input: InventoryRecordSkipInput): void {
  const warning: InventoryRecordSkippedWarning = {
    event: 'plugin_inventory_record_skipped',
    kind: input.kind,
    ...(input.index === undefined ? {} : { index: input.index }),
    ...(input.key === undefined ? {} : { key: bounded(input.key, 160) }),
    reason: bounded(input.reason, 240),
  };
  try {
    reporter(warning);
  } catch {
    // Logging is best-effort and must not abort inventory recovery.
  }
}
