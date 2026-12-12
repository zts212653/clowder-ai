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
