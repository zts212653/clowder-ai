export interface MessageRecallSuppressionLease {
  threadId: string;
  messageId: string;
  leaseId: string;
}

export interface MessageRecallSuppressionPort {
  /** Hide the source before the canonical message and draft CAS. */
  suppressMessagePassage(threadId: string, messageId: string): Promise<MessageRecallSuppressionLease>;
  /** True only when the last prepared lease restored the source snapshot. */
  releaseMessagePassageSuppression(lease: MessageRecallSuppressionLease): Promise<boolean>;
  /** Commit every concurrent lease for the recalled source after the CAS. */
  finalizeMessagePassageSuppression(lease: MessageRecallSuppressionLease): Promise<void>;
}
