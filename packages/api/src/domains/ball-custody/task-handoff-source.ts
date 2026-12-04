/** A Task request must enter through Task admission, including malformed persisted requests. */
export function isTaskHandoffSource(
  source:
    | { extra?: { taskHandoff?: unknown; taskHandoffInvalid?: unknown; taskManualRecovery?: unknown } }
    | null
    | undefined,
): boolean {
  return Boolean(source?.extra?.taskHandoff || source?.extra?.taskHandoffInvalid || source?.extra?.taskManualRecovery);
}

/** Same-source callback replay after a confirmed withdrawal returns the original disposition. */
export function isTaskHandoffWithdrawn(
  source: { extra?: { taskHandoffWithdrawn?: unknown } } | null | undefined,
): boolean {
  return Boolean(source?.extra?.taskHandoffWithdrawn);
}
