import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { type AccountConfig, builtinAccountIdForClient, type ClientId } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../config/account-resolver.js';
import { readAccountStoreSnapshot } from '../config/account-store-snapshot.js';
import { resolveCatCatalogPath } from '../config/cat-catalog-store.js';
import { loadCatConfig, toAllCatConfigs } from '../config/cat-config-loader.js';
import { inspectCodexLogin } from '../config/codex-account-identity.js';
import { codexCanonicalPath, resolveCodexAccountLaunch } from '../config/codex-account-launch.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';

/** Defaults available to local tools, without registration or login side effects. */
export function listNativeAccountDefaults(
  projectRoot: string,
  includeAgyNativeDefault = false,
): Array<[string, AccountConfig]> {
  const path = resolveCatCatalogPath(resolveActiveProjectRoot());
  const hasCatalog = existsSync(path);
  if (!hasCatalog && !includeAgyNativeDefault) return [];
  const clients = new Set(
    hasCatalog
      ? Object.values(toAllCatConfigs(loadCatConfig(path)))
          .filter((cat) => cat.id !== 'gpt-pro' && cat.cli && cat.agyProfile?.loginMode !== 'local')
          .map((cat) => cat.clientId)
      : [],
  );
  // The first AGY Native member needs the built-in Google binding before there is a Google member.
  if (includeAgyNativeDefault) clients.add('google');
  const store = readAccountStoreSnapshot(projectRoot);
  return [...clients].flatMap((client) => {
    const id = builtinAccountIdForClient(client as ClientId);
    if (!id) return [];
    // A rejected ref is already exposed by the account catalog. Do not synthesize
    // it, or let that one ref hide healthy defaults from other configured tools.
    const verdict = store.inspect(id);
    if (verdict.state === 'rejected') return [];
    if (
      includeAgyNativeDefault &&
      client === 'google' &&
      !verdict.entry.account &&
      resolveByAccountRef(projectRoot, id)?.authType !== 'oauth'
    ) {
      return [];
    }
    return !verdict.entry.account || verdict.entry.account.authType === 'oauth'
      ? [[id, { authType: 'oauth' as const, clientId: client as ClientId }] as [string, AccountConfig]]
      : [];
  });
}

export function inspectNativeAccountDefaults(projectRoot: string, includeAgyNativeDefault = false) {
  try {
    return { defaults: listNativeAccountDefaults(projectRoot, includeAgyNativeDefault) };
  } catch {
    return { defaults: [], error: '运行成员信息读不到，本机默认账号列表未能补全' };
  }
}

export function nativeCodexAccountView(projectRoot: string, id: string) {
  const account = resolveByAccountRef(projectRoot, id);
  if (!account) return { codexLoginStatus: 'unreadable' as const };
  try {
    const home = resolveCodexAccountLaunch(account, { cwd: projectRoot }).credentialHome;
    const observation = inspectCodexLogin(home, projectRoot);
    const officialHome = codexCanonicalPath(resolve(process.env.HOME || homedir(), '.codex'), projectRoot);
    const official = home === officialHome;
    return {
      codexLoginStatus: observation.status,
      nativeLogin: {
        home,
        officialDefault: official,
        ...(observation.identity ? { identity: observation.identity } : {}),
      },
      displayName: official ? 'Codex App 登录（本机默认）' : '本机默认登录',
    };
  } catch {
    return { codexLoginStatus: 'unreadable' as const, displayName: '本机默认登录' };
  }
}
