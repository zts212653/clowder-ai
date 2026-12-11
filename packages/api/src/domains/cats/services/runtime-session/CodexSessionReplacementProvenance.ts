export type CodexWriterClassification =
  | 'local_live_lease'
  | 'native_active_turn_without_local_lease'
  | 'external_or_unknown';

export type CodexWriterClassificationConfidence = 'high' | 'medium' | 'low';

export interface CodexActiveWriterDiagnostics {
  observedAt: number;
  classification: CodexWriterClassification;
  confidence: CodexWriterClassificationConfidence;
  localHostLease: {
    state: 'live' | 'not_observed';
    source: 'carrier_affinity';
  };
  nativeThread: {
    readOutcome: 'succeeded' | 'failed';
    threadId: string;
    status: 'active' | 'idle' | 'not_loaded' | 'system_error' | 'unknown';
    activeTurn?: {
      turnId: string;
      startedAt?: number;
    };
  };
  /** Codex app-server thread/read does not expose the writer's client identity. */
  writerClientIdentity: 'unavailable';
}

export interface CodexActiveWriterReplacementProvenance {
  cause: 'active_writer_reborn';
  previousNativeThreadId: string;
  detectedAt: number;
  attempt: number;
  diagnostics: CodexActiveWriterDiagnostics;
}

export type CodexNativeResumeRejection = 'rollout_not_found' | 'max_payload_size_exceeded';

export interface CodexNativeResumeReplacementProvenance {
  cause: 'native_resume_rejected';
  previousNativeThreadId: string;
  detectedAt: number;
  rejection: CodexNativeResumeRejection;
}

export type CodexSessionReplacementProvenance =
  | CodexActiveWriterReplacementProvenance
  | CodexNativeResumeReplacementProvenance;

export interface CodexActiveWriterDetection {
  previousNativeThreadId: string;
  detectedAt: number;
  diagnostics: CodexActiveWriterDiagnostics;
}

export class CodexActiveWriterRecoveryError extends Error {
  readonly detection: CodexActiveWriterDetection;

  constructor(message: string, detection: CodexActiveWriterDetection) {
    super(message);
    this.name = 'CodexActiveWriterRecoveryError';
    this.detection = detection;
  }
}

export function isCodexSessionReplacementProvenance(value: unknown): value is CodexSessionReplacementProvenance {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.previousNativeThreadId)) return false;
  if (!isFiniteNumber(value.detectedAt)) return false;
  if (value.cause === 'native_resume_rejected') {
    return value.rejection === 'rollout_not_found' || value.rejection === 'max_payload_size_exceeded';
  }
  if (value.cause !== 'active_writer_reborn') return false;
  if (!Number.isInteger(value.attempt) || (value.attempt as number) < 1) return false;
  if (!isRecord(value.diagnostics)) return false;
  const diagnostics = value.diagnostics;
  if (!isFiniteNumber(diagnostics.observedAt)) return false;
  if (!isRecord(diagnostics.localHostLease) || diagnostics.localHostLease.source !== 'carrier_affinity') return false;
  if (!isRecord(diagnostics.nativeThread)) return false;
  if (diagnostics.nativeThread.threadId !== value.previousNativeThreadId) return false;
  if (!['succeeded', 'failed'].includes(String(diagnostics.nativeThread.readOutcome))) return false;
  if (!['active', 'idle', 'not_loaded', 'system_error', 'unknown'].includes(String(diagnostics.nativeThread.status))) {
    return false;
  }
  if (diagnostics.nativeThread.activeTurn !== undefined && !isActiveTurnSnapshot(diagnostics.nativeThread.activeTurn)) {
    return false;
  }
  if (diagnostics.writerClientIdentity !== 'unavailable') return false;

  const classification = diagnostics.classification;
  if (classification === 'local_live_lease') {
    return diagnostics.confidence === 'high' && diagnostics.localHostLease.state === 'live';
  }
  if (classification === 'native_active_turn_without_local_lease') {
    return (
      diagnostics.confidence === 'medium' &&
      diagnostics.localHostLease.state === 'not_observed' &&
      diagnostics.nativeThread.status === 'active' &&
      isActiveTurnSnapshot(diagnostics.nativeThread.activeTurn)
    );
  }
  return (
    classification === 'external_or_unknown' &&
    diagnostics.confidence === 'low' &&
    diagnostics.localHostLease.state === 'not_observed' &&
    diagnostics.nativeThread.activeTurn === undefined
  );
}

function isActiveTurnSnapshot(value: unknown): boolean {
  if (!isRecord(value) || !isNonEmptyString(value.turnId)) return false;
  return value.startedAt === undefined || isFiniteNumber(value.startedAt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
