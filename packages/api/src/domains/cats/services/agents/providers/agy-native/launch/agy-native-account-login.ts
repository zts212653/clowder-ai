import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  agyGooglePrincipalDigest,
  readAgyOAuthPrincipalDigest,
} from '../../../../../../../config/agy-oauth-payload-digest.js';
import { AgyNativeStartupError } from '../agy-native-errors.js';

// The official CLI logs this line once silent OAuth succeeds, before it emits init (1.5.15–1.5.17).
const LOGIN_LINE = /OAuth: authenticated successfully as (\S+)/g;
const POLL_MS = 100;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** One CLI log per run beside the account view's own logs, so its login can be read back exactly. */
export function agyNativeRunLogFile(appDataDir: string, runId: string, now = new Date()): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return join(appDataDir, 'log', `cli-${stamp}-${runId.slice(0, 8)}.log`);
}

function loggedInPrincipals(logFile: string): string[] {
  let text: string;
  try {
    text = readFileSync(logFile, 'utf8');
  } catch {
    return [];
  }
  return [...text.matchAll(LOGIN_LINE)].map((match) => agyGooglePrincipalDigest(match[1]));
}

/**
 * The carrier's own record of which Google account it authenticated, compared with the bound
 * account before the turn continues. Anything other than a confirmed match stops the run:
 * an unverifiable login is not treated as the bound account.
 */
export async function verifyAgyNativeAccountLogin(input: {
  readonly logFile: string;
  readonly credentialHome: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const expected = await readAgyOAuthPrincipalDigest(input.credentialHome);
  if (!expected) {
    throw new AgyNativeStartupError(
      '绑定账号的登录文件里没有账号身份，无法核对 AGY 实际登录的是哪个账号，已停止这次调用；请在账号页重新登录这个账号',
    );
  }
  const deadline = Date.now() + (input.timeoutMs ?? 3_000);
  for (;;) {
    const actual = loggedInPrincipals(input.logFile);
    const wrong = actual.find((principal) => principal !== expected);
    if (wrong) {
      throw new AgyNativeStartupError(
        `AGY 实际登录的账号（${wrong.slice(0, 8)}）和绑定的账号（${expected.slice(0, 8)}）不一致，已停止这次调用，没有用错的账号继续；请检查这只猫的成员档案里是否还留着别的账号的登录凭据`,
      );
    }
    if (actual.length > 0) return;
    if (input.signal?.aborted || Date.now() >= deadline) {
      throw new AgyNativeStartupError('AGY 启动日志里没找到实际登录的账号，无法确认用的是绑定的账号，已停止这次调用');
    }
    await delay(POLL_MS);
  }
}
