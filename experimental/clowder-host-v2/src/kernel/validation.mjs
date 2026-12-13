import { createHash } from 'node:crypto';

export function reject(status, message) {
  throw Object.assign(new Error(message), { status, statusCode: status });
}

export function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) reject(400, label + '不能为空');
  return value.trim();
}

export function pathId(value) {
  const id = required(value, '标识');
  if (!/^[a-z0-9_][\w.-]{0,127}$/i.test(id) || id.endsWith('.') ||
      /^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(id)) reject(400, '标识不可用于本机目录');
  return id;
}

export function fingerprint(command) {
  // Transport serializers may reorder keys. Array order (e.g. relay targets) matters.
  const canonical = JSON.stringify(command, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

export function field(value, label, max = 128) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max) reject(400, label + '无效或过长');
  return value.trim();
}

export function labels(items, label) {
  if (!Array.isArray(items) || items.length > 32) reject(400, label + '无效');
  return [...new Set(items.map(item => field(required(item, label), label, 64)))];
}

export function modelSettings(input, defaults = {}) {
  const settings = { ...defaults };
  for (const key of ['model', 'effort']) {
    if (input[key] === undefined) continue;
    if (input[key] == null || input[key] === '') delete settings[key];
    else settings[key] = field(required(input[key], key), key, 256);
  }
  return settings;
}
