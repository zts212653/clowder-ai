// Test-only copy of the retired Host codex-config argument reader (removed in cf27ee630).
// The signed package now renders the same assignments; tests parse them back for assertions.
import { parse as parseToml } from 'smol-toml';

export function isCodexConfigObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function mergeCodexConfig(base, overlay) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const previous = merged[key];
    Object.defineProperty(merged, key, {
      value: isCodexConfigObject(previous) && isCodexConfigObject(value) ? mergeCodexConfig(previous, value) : value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return merged;
}

export function codexConfigObjectFromArgs(args) {
  let config = {};
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--config' && args[index] !== '-c') continue;
    const assignment = args[index + 1];
    if (assignment !== undefined) {
      config = mergeCodexConfig(config, parseToml(assignment));
      index++;
    }
  }
  return config;
}
