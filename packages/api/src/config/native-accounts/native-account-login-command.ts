import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCliCommand } from '../../utils/cli-resolve.js';
import { findMonorepoRootOrNull } from '../../utils/monorepo-root.js';
import { escapePowerShellSingleQuotedLiteral } from '../win32-fs-security.js';

function quote(value: string): string {
  return process.platform === 'win32'
    ? escapePowerShellSingleQuotedLiteral(value)
    : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Desktop starts the API from writable user data. Locate the launcher in the installed application. */
export function nativeAccountLoginCommand(agent: 'agy' | 'kimi', home: string): string | undefined {
  if (!resolveCliCommand(agent)) return undefined;
  const runtimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  if (runtimeRoot) {
    const script = join(runtimeRoot, 'packages', 'api', 'dist', 'scripts', `${agent}-account-login.js`);
    if (existsSync(script)) {
      const invoke = process.platform === 'win32' ? '& ' : '';
      return `${invoke + quote(process.execPath)} ${quote(script)} --home ${quote(home)}`;
    }
  }
  const checkout = findMonorepoRootOrNull();
  if (checkout && existsSync(join(checkout, 'package.json'))) {
    return `pnpm --dir ${quote(checkout)} ${agent}:account:login --home ${quote(home)}`;
  }
}
