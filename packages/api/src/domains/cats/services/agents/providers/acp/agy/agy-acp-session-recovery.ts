import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgyProfileConfig, NativeSessionBinding } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { createModuleLogger } from '../../../../../../../infrastructure/logger.js';
import type { ISessionChainStore } from '../../../../stores/ports/SessionChainStore.js';
import { canResumeAgyWorkspaceScope } from '../../agy-native/launch/agy-session-compatibility.js';
import { acquireAgyNativeProfileTurnAsync } from '../../agy-native/profile-turn/async.js';
import { AcpSessionBindingError } from '../active-session-cache.js';
import { validateAgyAcpRecoveryBinding, validateAgyAcpRecoverySnapshot } from './agy-acp-recovery-validation.js';
import { assertAgyAcpWorkspaceAdmission } from './agy-acp-session.js';

const log = createModuleLogger('agy-acp-session-recovery');
const nativeUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface AgyAcpRecoveryContext {
  legacyDataRoot: string;
  store: Pick<ISessionChainStore, 'get'>;
}

interface RecoveryRequest {
  userId: string;
  threadId: string;
  hostSessionId: string;
  memberId: string;
  sessionId: string;
  workspaceRoot: string;
  profileHome: string;
  expectedBinding?: NativeSessionBinding;
}

/** Installed Windows Desktop sets both homes and CAT_CAFE_DATA_DIR from its selected user-state root. */
export function resolveAgyAcpLegacyDataRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { HOME: home, USERPROFILE: profile, CAT_CAFE_DATA_DIR: data } = env;
  if (!home || !profile || !data || ![home, profile, data].every(isAbsolute)) return;
  if (relative(home, profile) !== '' || relative(join(home, '.cat-cafe'), data) !== '') return;
  return join(home, '.gemini', 'antigravity-cli');
}

async function readSavedSession(store: AgyAcpRecoveryContext['store'], input: RecoveryRequest) {
  const session = await store.get(input.hostSessionId);
  if (
    !session ||
    session.status !== 'active' ||
    session.userId !== input.userId ||
    session.threadId !== input.threadId ||
    session.catId !== input.memberId ||
    (input.expectedBinding && !isDeepStrictEqual(session.nativeSessionBinding, input.expectedBinding))
  ) {
    throw new Error('AGY ACP recovery does not match the saved Host session');
  }
  return session;
}

function assertLegacyWorkspaceApprovals(profile: AgyProfileConfig, current: string, prior: string): void {
  if (profile.autoApprove) return;
  const approved = new Set(
    (profile.trustedWorkspaces ?? []).flatMap((path) => {
      if (!isAbsolute(path)) return [];
      try {
        return [realpathSync(path)];
      } catch {
        return [];
      }
    }),
  );
  if (!approved.has(current) || !approved.has(realpathSync(prior)))
    throw new Error('AGY ACP workspace requires operator admission');
}

/** The existing profile takes priority once its bound contents are verified. */
export async function prepareAgyAcpResume(
  { legacyDataRoot, store }: AgyAcpRecoveryContext,
  input: RecoveryRequest & { expectedBinding: NativeSessionBinding },
  profile: AgyProfileConfig,
  signal?: AbortSignal,
): Promise<void> {
  if (!nativeUuid.test(input.sessionId)) return;
  const fileName = `${input.sessionId}.db`;
  const target = join(input.profileHome, '.gemini', 'antigravity-cli', 'conversations', fileName);
  if (!lstatSync(join(legacyDataRoot, 'conversations', fileName), { throwIfNoEntry: false })) return;
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (!existing) {
    const workspaceRoot = realpathSync(input.workspaceRoot);
    const profileHome = realpathSync(input.profileHome);
    const priorWorkspaceRoot = input.expectedBinding.workspaceRoot;
    assertAgyAcpWorkspaceAdmission({ profile, workspaceRoot, profileHome, agentName: `cat-cafe-${input.memberId}` });
    if (!canResumeAgyWorkspaceScope({ priorWorkspaceRoot, nextWorkspaceRoot: workspaceRoot, profileHome })) {
      throw new AcpSessionBindingError('AGY ACP session crosses an unrelated workspace boundary');
    }
    // Importing a legacy database still requires its original workspace approvals.
    assertLegacyWorkspaceApprovals(profile, workspaceRoot, priorWorkspaceRoot);
    // The snapshot proves its original workspace even when the invocation is scoped to a trusted child.
    await restoreAgyAcpSessionSnapshot(store, { ...input, workspaceRoot: priorWorkspaceRoot, legacyDataRoot }, signal);
    return;
  }

  const session = await readSavedSession(store, input);
  signal?.throwIfAborted();
  let database: Database.Database | undefined;
  try {
    if (!existing.isFile() || relative(target, realpathSync(target)) !== '') {
      throw new Error('AGY ACP recovery paths leave the expected data roots');
    }
    database = new Database(target, { readonly: true, fileMustExist: true });
    // The target belongs to the saved workspace; ordinary resume still applies the current workspace policy.
    const workspaceRoot = session.nativeSessionBinding?.workspaceRoot ?? input.workspaceRoot;
    validateAgyAcpRecoverySnapshot({ ...input, workspaceRoot, session, database });
  } catch (error) {
    throw new Error('AGY ACP existing profile database could not be validated against the saved session', {
      cause: error,
    });
  } finally {
    database?.close();
  }
}

function ensureConversationsDirectory(profileHome: string): string {
  let directory = profileHome;
  for (const segment of ['.gemini', 'antigravity-cli', 'conversations']) {
    directory = join(directory, segment);
    const existing = lstatSync(directory, { throwIfNoEntry: false });
    if (!existing) mkdirSync(directory);
    else if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error('AGY ACP recovery paths leave the expected data roots');
    }
  }
  return directory;
}

function cleanStage(stage: string): void {
  try {
    rmSync(stage, { recursive: true, force: true });
  } catch (error) {
    log.warn({ stage, err: error }, 'Could not remove AGY ACP recovery staging directory');
  }
}

/**
 * Restore one AGY 1.5.19 text conversation with explicit roots and a saved Host binding.
 * The profile lease excludes other recovery operations and Host-managed ACP carriers.
 */
export async function restoreAgyAcpSessionSnapshot(
  store: Pick<ISessionChainStore, 'get'>,
  input: RecoveryRequest & { legacyDataRoot: string },
  signal?: AbortSignal,
): Promise<string> {
  if (!nativeUuid.test(input.sessionId) || !isAbsolute(input.legacyDataRoot)) {
    throw new Error('AGY ACP recovery requires a native UUID and an explicit legacy data root');
  }
  validateAgyAcpRecoveryBinding({ ...input, session: await readSavedSession(store, input) });

  const fileName = `${input.sessionId}.db`;
  const source = join(input.legacyDataRoot, 'conversations', fileName);
  if (relative(source, realpathSync(source)) !== '') {
    throw new Error('AGY ACP recovery paths leave the expected data roots');
  }
  const profileHome = realpathSync(input.profileHome);
  const release = await acquireAgyNativeProfileTurnAsync(profileHome, undefined, { preparation: true }, signal);
  let stage: string | undefined;
  try {
    const conversations = ensureConversationsDirectory(profileHome);
    const target = join(conversations, fileName);
    stage = mkdtempSync(join(conversations, '.agy-recovery-'));
    const snapshot = join(stage, fileName);
    const legacy = new Database(source, { readonly: true, fileMustExist: true });
    try {
      await legacy.backup(snapshot);
    } finally {
      legacy.close();
    }
    // A backup can inherit WAL mode. Canonicalize the staged database before validating its bytes.
    const standalone = new Database(snapshot, { fileMustExist: true });
    try {
      if (standalone.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('AGY ACP recovery could not stage a standalone SQLite database');
      }
    } finally {
      standalone.close();
    }
    const session = await readSavedSession(store, input);
    const staged = new Database(snapshot, { readonly: true, fileMustExist: true });
    try {
      validateAgyAcpRecoverySnapshot({ ...input, session, database: staged });
    } finally {
      staged.close();
    }
    // The hard link publishes the checked file itself and fails if the target already exists.
    signal?.throwIfAborted();
    linkSync(snapshot, target);
    return target;
  } finally {
    if (stage) cleanStage(stage);
    await release();
  }
}
