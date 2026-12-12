import { join } from 'node:path';

export function localPath(root, path) {
  if (typeof path !== 'string' || path.split('/').some(p => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) {
    throw new Error('Invalid plugin path');
  }
  return join(root, path);
}
