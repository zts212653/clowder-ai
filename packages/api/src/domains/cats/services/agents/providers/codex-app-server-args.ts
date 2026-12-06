/**
 * Parse every Codex CLI config spelling accepted by the installed CLI.
 * Split forms consume the following token; equals/attached forms are atomic.
 */
export function parseCodexConfigArg(
  args: readonly string[],
  index: number,
): { expression: string; form: string; tokenCount: 1 | 2 } | null {
  const arg = args[index];
  if ((arg === '--config' || arg === '-c') && index + 1 < args.length) {
    return { expression: args[index + 1], form: arg, tokenCount: 2 };
  }
  if (arg.startsWith('--config=')) {
    return { expression: arg.slice('--config='.length), form: '--config=', tokenCount: 1 };
  }
  if (arg.startsWith('-c=')) {
    return { expression: arg.slice('-c='.length), form: '-c=', tokenCount: 1 };
  }
  if (arg.startsWith('-c') && arg.length > 2) {
    return { expression: arg.slice(2), form: '-c<value>', tokenCount: 1 };
  }
  return null;
}

export function parseCodexFeatureArg(
  args: readonly string[],
  index: number,
): { feature: string; form: string; tokenCount: 1 | 2 } | null {
  const arg = args[index];
  if ((arg === '--enable' || arg === '--disable') && index + 1 < args.length) {
    return { feature: args[index + 1], form: arg, tokenCount: 2 };
  }
  for (const form of ['--enable=', '--disable='] as const) {
    if (arg.startsWith(form)) return { feature: arg.slice(form.length), form, tokenCount: 1 };
  }
  return null;
}

/** Keep only app-server/global config flags; exec-only prompt/image flags use protocol params. */
export function buildCodexAppServerArgs(args: readonly string[]): string[] {
  const out = ['app-server', '--stdio'];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const config = parseCodexConfigArg(args, index);
    if (config) {
      out.push('--config', config.expression);
      index += config.tokenCount - 1;
    } else if (flag === '--config' || flag === '-c') {
      throw new Error('codex_account_config_invalid');
    } else if (flag === '--profile' || flag === '-p' || flag.startsWith('--profile=') || /^-p./.test(flag)) {
      throw new Error('codex_app_server_profile_unsupported');
    } else {
      const feature = parseCodexFeatureArg(args, index);
      if (feature) {
        out.push(feature.form.startsWith('--enable') ? '--enable' : '--disable', feature.feature);
        index += feature.tokenCount - 1;
      }
    }
  }
  return out;
}
