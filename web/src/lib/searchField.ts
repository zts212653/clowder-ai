export function shouldClearSearchOnEscape(
  key: string,
  value: string,
  composing: boolean,
  clearOnEscape = true,
): boolean {
  return clearOnEscape && !composing && key === "Escape" && value.length > 0;
}
