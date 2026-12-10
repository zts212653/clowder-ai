/**
 * Host-only Node permission flags (`--permission` / `--allow-*`) describe the API process's own
 * isolation fence. They must not reach an external agent CLI, a helper/surrogate Node child, or a
 * non-controlled plugin child: Node prints SecurityWarnings on the child's stderr and the fence can
 * deny paths those tools legitimately need. Node inherits them through `NODE_OPTIONS` and, for
 * `child_process.fork()`, through `process.execArgv` unless the caller replaces it.
 */

const HOST_NODE_OPTION = /^--(?:experimental-)?permission(?:=|$)|^--allow-[a-z-]+(?:=|$)/;

export function splitChildNodeOptions(value: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (const char of value) {
    if (quote !== undefined) {
      current += char;
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      current += char;
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function isHostNodePermissionFlag(value: string): boolean {
  return HOST_NODE_OPTION.test(value.replace(/^['"]|['"]$/g, ''));
}

/** Remove Host permission flags from `NODE_OPTIONS` while keeping every other operator option. */
export function sanitizeChildNodeOptions(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const kept = splitChildNodeOptions(value).filter((token) => !isHostNodePermissionFlag(token));
  return kept.length ? kept.join(' ') : undefined;
}

/** Replace `fork()`'s default `process.execArgv` with the operator's flags minus the Host fence. */
export function sanitizeChildExecArgv(execArgv: readonly string[] = process.execArgv): string[] {
  return execArgv.filter((arg) => !isHostNodePermissionFlag(arg));
}

/** Copy an environment without the Host's permission fence, preserving every other variable. */
export function childProcessEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child = { ...env };
  const sanitized = sanitizeChildNodeOptions(child.NODE_OPTIONS);
  if (sanitized === undefined) delete child.NODE_OPTIONS;
  else child.NODE_OPTIONS = sanitized;
  return child;
}
