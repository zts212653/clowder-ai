import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * AGY runs command hooks with cwd = the directory containing hooks.json
 * (`<gemini_dir>/config`). The mailbox therefore lives at a fixed relative path.
 */
export const AGY_NATIVE_STEER_DIR = 'cat-cafe-steer';
const OFFER = 'inject.json';

/**
 * PreInvocation fires before every model call of the running turn. Claiming is a
 * single atomic rename, so an offer is injected at most once; the host detects a
 * claim by the offer's absence. Stop keeps the loop alive while an offer is still
 * waiting, so the following PreInvocation injects it as an ordinary user message.
 */
export const AGY_NATIVE_STEER_PRE_INVOCATION = `if mv ${AGY_NATIVE_STEER_DIR}/${OFFER} ${AGY_NATIVE_STEER_DIR}/claimed.json 2>/dev/null; then cat ${AGY_NATIVE_STEER_DIR}/claimed.json; else printf '{}'; fi`;
export const AGY_NATIVE_STEER_STOP = `if [ -e ${AGY_NATIVE_STEER_DIR}/${OFFER} ]; then printf '{"decision":"continue"}'; else printf '{}'; fi`;

export function agyNativeSteerHookSpec(): Record<string, unknown> {
  return {
    PreInvocation: [{ type: 'command', command: AGY_NATIVE_STEER_PRE_INVOCATION, timeout: 5 }],
    Stop: [{ type: 'command', command: AGY_NATIVE_STEER_STOP, timeout: 5 }],
  };
}

export function prepareAgyNativeSteerMailbox(geminiConfigDir: string): string {
  const dir = join(geminiConfigDir, AGY_NATIVE_STEER_DIR);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** Host side of the one-slot mailbox. Every operation is synchronous and atomic on rename. */
export class AgyNativeSteerMailbox {
  constructor(private readonly dir: string) {}

  /** Publish the complete PreInvocation hook output for the current offer. */
  publish(text: string): void {
    const temporary = join(this.dir, `.offer-${randomUUID()}`);
    writeFileSync(temporary, JSON.stringify({ injectSteps: [{ userMessage: text }] }), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, join(this.dir, OFFER));
  }

  offerPending(): boolean {
    return existsSync(join(this.dir, OFFER));
  }

  /** Take an unclaimed offer back. Returns false when the hook already claimed it. */
  reclaim(): boolean {
    const taken = join(this.dir, `.reclaimed-${randomUUID()}`);
    try {
      renameSync(join(this.dir, OFFER), taken);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    unlinkSync(taken);
    return true;
  }
}
