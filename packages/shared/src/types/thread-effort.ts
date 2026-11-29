import type {
  CliEffortOverrideCompatibility,
  CliEffortOverrideSource,
  CliEffortPreset,
  CliEffortValue,
  SelfEffortChoice,
} from '../cli-effort.js';
import type { CatId } from './ids.js';

/** F262 Phase C: a one-shot effort the cat set for its own next start in this thread. */
export interface ThreadMemberNextEffort {
  effort: SelfEffortChoice;
  /** Epoch ms when the cat set it. */
  setAt: number;
  /** The cat's own short reason, shown only as a tooltip. */
  why?: string;
}

/** F262 Phase C: per-member switch for letting a cat set its own next-turn effort. */
export interface SelfEffortMemberStatus {
  catId: string;
  /** False when the member's effective model is not on the trial list. */
  supported: boolean;
  enabled: boolean;
}

export interface ThreadMemberEffortRow {
  catId: CatId;
  displayName: string;
  options: readonly CliEffortPreset[];
  override: CliEffortPreset | null;
  inherited: CliEffortValue;
  effective: CliEffortValue;
  source: CliEffortOverrideSource;
  compatibility: CliEffortOverrideCompatibility;
  isParticipant: boolean;
  /** Present only while a cat-set one-shot is waiting for this cat's next start. */
  nextEffort?: ThreadMemberNextEffort | null;
}

export interface ThreadMemberEffortListResponse {
  threadId: string;
  members: ThreadMemberEffortRow[];
}

export interface ThreadMemberEffortPatch {
  effort: CliEffortPreset | null;
}
