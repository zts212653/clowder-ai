/**
 * Types Index
 * 导出所有类型定义
 */

// F093 World Engine types (re-exported from schemas for convenience)
export type {
  CanonPromotionRecord,
  CanonStatus,
  CanonSummaryEntry,
  CareLoopHint,
  CharacterCoreIdentity,
  CharacterGrowthState,
  CharacterInnerDrive,
  CharacterMaskOverlay,
  CharacterRecord,
  CharacterRelationshipTension,
  CharacterVoiceAndImage,
  JsonPatchOperation,
  RelationshipBond,
  SceneRecord,
  SceneStatus,
  WorldAction,
  WorldActionEnvelope,
  WorldActorKind,
  WorldActorRef,
  WorldContextEnvelope,
  WorldEventEntry,
  WorldEventType,
  WorldMode,
  WorldRecallResult,
  WorldRecord,
  WorldStatus,
} from '../schemas/world.js';
// A2A Protocol types (F050 Phase 3)
export type {
  A2AAgentCard,
  A2AAgentConfig,
  A2AArtifact,
  A2AJsonRpcResponse,
  A2AMessage,
  A2APart,
  A2ATask,
  A2ATaskStatus,
} from './a2a.js';
export {
  A2A_INLINE_MENTION_MODE,
  type A2ARoutingMode,
  type A2ARoutingProjection,
  isRoutingProjectionStartingNow,
} from './a2a-routing-mode.js';
// F167 Phase S: action-scoped A2A successor single-flight contract
export {
  ACTION_SUBJECT_REF_DESCRIPTION,
  ACTION_SUBJECT_REF_MAX_LENGTH,
  ACTION_SUBJECT_REF_PATTERN,
  actionSubjectRefSchema,
  TASK_ACTION_SUBJECT_REF_DESCRIPTION,
} from './action-subject-ref.js';
export {
  ACTION_SUCCESSOR_ACTION_FAMILIES,
  ACTION_SUCCESSOR_SLOTS,
  ACTION_TERMINAL_PREDICATE_KINDS,
  type ActionSuccessorActionFamily,
  type ActionSuccessorClaimOrigin,
  type ActionSuccessorMode,
  type ActionSuccessorRequestMetadata,
  type ActionSuccessorSlot,
  type ActionTerminalPredicateInput,
  type ActionTerminalPredicateKind,
  actionSuccessorMetadataSchema,
  actionTerminalPredicateInputSchema,
  DISPATCH_PROPOSED_ACTION_CAPABILITIES,
  type DispatchProposedActionInput,
  dispatchProposedActionInputSchema,
  isAllowedActionSuccessorSlot,
} from './action-successor.js';
// F295 execution-scoped liveness and cancellation projection.
export type {
  ActiveExecutionCancelability,
  ActiveExecutionCancelTarget,
  ActiveExecutionKind,
  ActiveExecutionListResponse,
  ActiveExecutionNonCancelableReason,
  ActiveExecutionProjection,
  ActiveHoldWaitProjection,
  LiveInvocationCancelTarget,
  ManagedCommandActivity,
  ManagedCommandCancelTarget,
  NativeExecutionSilence,
  NativeExecutionStepObservation,
} from './active-execution.js';
// F178 Phase B: agent-key record + verify result
export type { AgentKeyRecord, AgentKeyScope, AgentKeyVerifyResult } from './agent-key.js';
// F178 Phase B: agent-key reason taxonomy
export {
  AGENT_KEY_FAILURE_REASONS,
  type AgentKeyFailureReason,
  isAgentKeyFailureReason,
} from './agent-key-reasons.js';
export type { ApprovalHistoryPage, ApprovalHistoryPageRequest } from './approval-history-page.js';
export { compareApprovalHistoryId, compareApprovalHistoryItems } from './approval-history-page.js';
export {
  type ApprovalCardRef,
  type ApprovalDecisionMode,
  type ApprovalEnvelope,
  type ApprovalEnvelopeIdentity,
  ApprovalFeatureId,
  ApprovalHubItem,
  ApprovalItem,
  ApprovalItemStatus,
  type ApprovalNavigation,
  type ApprovalOriginRef,
  type ApprovalProducerId,
  type ApprovalPublication,
  assertApprovalEnvelopeIdentity,
  commitApprovalEnvelope,
  isWatcherMemoryApproval,
  SettledApprovalHubItem,
  SettledApprovalItem,
  SettledStatus,
  validateApprovalCardRef,
  validateApprovalEnvelope,
  validateApprovalNavigation,
  validateApprovalOriginRef,
  validateApprovalPublication,
} from './approval-hub.js';
// Approval Hub types and provenance validators (F246 Phase I)
export * from './approval-lifecycle.js';
// Backlog types (F049 Mission Control)
export type {
  AcquireBacklogLeaseInput,
  AtomicDispatchInput,
  BacklogAuditAction,
  BacklogAuditActor,
  BacklogAuditEntry,
  BacklogClaimSuggestion,
  BacklogDependencies,
  BacklogItem,
  BacklogLease,
  BacklogLeaseState,
  BacklogPriority,
  BacklogStatus,
  BacklogSuggestionStatus,
  CreateBacklogItemInput,
  DecideBacklogClaimInput,
  DispatchBacklogItemInput,
  FeatureDocAC,
  FeatureDocDetail,
  FeatureDocPhase,
  FeatureDocRisk,
  HeartbeatBacklogLeaseInput,
  MarkDoneInput,
  ReclaimBacklogLeaseInput,
  RefreshBacklogItemInput,
  ReleaseBacklogLeaseInput,
  SuggestBacklogClaimInput,
  ThreadPhase,
  UpdateBacklogDispatchProgressInput,
} from './backlog.js';
// F233 Phase B + Phase C: Ball Custody event-stream types (event-sourcing; impl stays in api)
export type {
  BallCustodyEvent,
  BallCustodyProjection,
  BallEuthanasiaKind, // Phase C C1a (KD-C1/C2): cloud R1 P2 修正 — C1b/C1c consumers 经 @cat-cafe/shared barrel 拿 type
  BallEventClassification,
  BallEventKind,
  BallIntent,
  BallResolveMode,
  BallState,
} from './ball-custody.js';
// Brake types (F085 Phase 4+6 — 平台级健康守护 + 社区 opt-in + 双档)
export type {
  BrakeCheckinRequest,
  BrakeCheckinResponse,
  BrakeEvent,
  BrakeMode,
  BrakeSettings,
  BrakeState,
} from './brake.js';
// F183 Phase B0: Bubble pipeline identity contract + invariant diagnostics
export {
  BUBBLE_EVENT_TYPES,
  BUBBLE_KINDS,
  type BubbleEventType,
  type BubbleInvariantViolation,
  type BubbleKind,
  type BubbleOriginPhase,
  type BubbleRecoveryAction,
  type BubbleSourcePath,
  type BubbleStableIdentity,
  type BubbleViolationKind,
  isBubbleEventType,
  isBubbleKind,
} from './bubble-pipeline.js';
export {
  BUILTIN_CLOUD_IDENTITY_LOCKED_FIELDS,
  BUILTIN_GPT_PRO_CANONICAL_MENTION,
  BUILTIN_GPT_PRO_CAT_ID,
  BUILTIN_GPT_PRO_IDENTITY,
  type BuiltinCloudIdentityCandidate,
  type BuiltinCloudIdentityLockedField,
  type BuiltinCloudIdentityProtectedField,
  type BuiltinCloudIdentityProtection,
  hasBuiltinGptProCanonicalMention,
  isBuiltinGptProIdentity,
  projectBuiltinCloudIdentityProtection,
} from './builtin-cloud-identity.js';
// F174 Phase A: shared reason taxonomy for callback auth failures
export {
  CALLBACK_AUTH_FAILURE_REASONS,
  type CallbackAuthFailureReason,
  isCallbackAuthFailureReason,
} from './callback-auth-reasons.js';
// F178 Phase B: unified callback principal (KD-3)
export type { CallbackPrincipal } from './callback-principal.js';
// Capability types (F041 统一能力模型)
export type {
  BootstrapAction,
  BootstrapReport,
  CapabilitiesConfig,
  CapabilityAuditEntry,
  CapabilityBoardItem,
  CapabilityBoardResponse,
  CapabilityConfigUnreadableCause,
  CapabilityEntry,
  CapabilityPatchRequest,
  CapabilityReadEnvelope,
  CapabilityReadScope,
  CapabilitySnapshotResponse,
  CatCapabilityOverride,
  CatFamily,
  DispatchExecutionDigest,
  DispatchMissionPack,
  DoneWhenResult,
  GovernanceCategory,
  GovernanceFinding,
  GovernanceHealthSummary,
  GovernancePackMeta,
  GovernanceProvider,
  GovernanceRule,
  GovernanceSelection,
  LockVersion,
  McpDeleteParams,
  McpEnvEntry,
  McpInstallPreview,
  McpInstallRequest,
  McpServerDescriptor,
  McpSyncState,
  McpToolInfo,
  McpTransport,
  PluginMcpToolIssue,
  ProbeState,
  SkillHealthSummary,
} from './capability.js';
// Capability evolution control-plane contracts (F311 Phase 1)
export * from './capability-evolution.js';
export * from './capability-evolution-asset-review.js';
export * from './capability-evolution-exploration.js';
export * from './capability-evolution-exploration-record.js';
export * from './capability-evolution-message-source.js';
export * from './capability-evolution-name.js';
export * from './capability-evolution-observation.js';
export * from './capability-evolution-preparation.js';
export * from './capability-evolution-preparation-review.js';
export * from './capability-evolution-refs.js';
// Cat types
export type {
  AgyProfileConfig,
  CatColor,
  CatConfig,
  /** @deprecated clowder-ai#340: Use ClientId instead. */
  CatProvider,
  CatState,
  CatStatus,
  ClientId,
} from './cat.js';
// Cat breed/variant types (Breed+Variant two-layer schema)
export type {
  // F136 Phase 4: Account config types
  AccountConfig,
  AccountProtocol,
  CatBreed,
  CatCafeConfig,
  CatCafeConfigV1,
  CatCafeConfigV2,
  CatFeatures,
  CatVariant,
  CliConfig,
  // F067: Co-Creator config for @ mention routing
  CoCreatorConfig,
  CredentialEntry,
  MissionHubSelfClaimScope,
  // F032: Roster types for collaboration rules
  ReviewPolicy,
  Roster,
  RosterEntry,
} from './cat-breed.js';
export {
  CAT_CARRIERS,
  type CatCarrier,
  catClientSupportsCarrier,
  catClientSupportsNativeTool,
  getCatCarrierOptions,
  NATIVE_TOOL_CLIENTS,
} from './cat-carrier.js';
// F182: Cat routing error types
export type { CatAlternative, CatRoutingError } from './cat-routing.js';
export { CatAlternativeSchema, CatRoutingErrorSchema } from './cat-routing.js';
// F212: CLI error diagnostics (cross-package data contract; classifier/sanitizer impl stays in api)
export type { CliDiagnostics, CliErrorReasonCode, CodexStartupRecovery } from './cli-diagnostics.js';
export type { BuiltinAccountClient } from './client-routing.js';
export {
  BUILTIN_ACCOUNT_CLIENT_FOR_ID,
  builtinAccountFamilyForClient,
  builtinAccountFamilyForRef,
  builtinAccountIdForClient,
  legacyAccountFamilyForRef,
  protocolForClient,
} from './client-routing.js';
// F202 h3c-1: refusals of a thread cloud-binding write that prove nothing was written
export {
  CLOUD_BINDING_REFUSALS,
  type CloudBindingRefusal,
  isCloudBindingRefusal,
} from './cloud-binding-refusals.js';
export type {
  CloudBridgeDomFingerprintV1,
  CloudBridgeFailureDiagnosticV1,
  CloudBridgeIdempotencyDisposition,
  CloudBridgeOutboundReceiptV1,
  CloudBridgeOutboundStatus,
  CloudBridgeOutboundTransport,
  CloudBridgeRecoveryV1,
  CloudBridgeRetryV1,
} from './cloud-bridge-outbound-receipt.js';
export {
  cloudBridgePreSubmitReason,
  isCloudBridgeFailureBeforeSubmit,
  isCloudBridgeFailureDiagnosticV1,
  isCloudBridgeOutboundReceiptV1,
  isCloudBridgeRecoveryV1,
  isCloudBridgeRetryV1,
} from './cloud-bridge-outbound-receipt.js';
export { type CloudBridgeReturnV1, isCloudBridgeReturnV1 } from './cloud-bridge-return.js';
export * from './collective.js';
export * from './collective-channel.js';
export * from './collective-collaboration.js';
export * from './collective-decision-vote.js';
export * from './collective-reaction.js';
export * from './collective-vote.js';
// Command types (F142 Phase B — slash command framework)
export type {
  CommandSource,
  CommandSurface,
  ParsedCommand,
  SlashCommandDefinition,
} from './command.js';
// Community Ops Event types (F168 Phase A/B — event-sourcing engine)
export type {
  CloudReviewPolicy,
  CommunityClosureWaiver,
  CommunityEvent,
  CommunityEventClassification,
  CommunityEventKind,
  CommunityNextOwner,
  CommunityObjectProjection,
  CommunityObjectState,
  ExternalCiStatus,
  ExternalCloudReviewStatus,
  ExternalReviewAggregate,
  ExternalReviewLifecycle,
  ExternalReviewMode,
  GitHubAuthorAssociation,
  IssueCommentSuppressionReason,
  IssueFixEvidence,
  PendingExternalReviewVerdict,
  ReviewDeliveryOutcome,
} from './community-event.js';
export type {
  CommunityIssueItem,
  CommunityRepoConfig,
  ConsensusResult,
  ConsensusState,
  CreateCommunityIssueInput,
  DirectionCardPayload,
  GuardianAssignment,
  IntakeChecklistItem,
  IssueState,
  IssueType,
  ParseRouteRecommendationResult,
  PrBoardGroup,
  QuestionGrade,
  QuestionId,
  QuestionResult,
  ReplyState,
  RouteAcceptance,
  RouteRecommendation,
  RouteSource,
  TriageConfidence,
  TriageEntry,
  UpdateCommunityIssueInput,
  Verdict,
} from './community-issue.js';
// Community Issue types (F168 社区事务编排引擎)
export {
  DEFAULT_INTAKE_CHECKLIST,
  deriveTriageConfidence,
  parseRouteRecommendation,
  validateIntakeChecklist,
} from './community-issue.js';
// Community Issue Draft types (F235)
export type {
  CommunityIssueDraft,
  CommunityIssueDraftId,
  CommunityIssueDraftSourceType,
  CommunityIssueDraftStatus,
  CreateCommunityIssueDraftInput,
} from './community-issue-draft.js';
export { createCommunityIssueDraft, generateCommunityIssueDraftId } from './community-issue-draft.js';
// F168 Phase C: Community Role Registry (engine routes by role, never cat name)
export {
  COMMUNITY_ROLES,
  type CommunityRole,
  isCommunityRole,
  isRoleCapability,
  ROLE_CAPABILITIES,
  type RoleCapability,
  type RoleExecutor,
  type RoleResolver,
} from './community-role.js';
// F229: 猫猫球前台猫 shared types
export type {
  ConciergeBallState,
  ConciergeCardAction,
  ConciergeConfig,
  ConciergeThreadKind,
  ConfirmationStatus,
  GateKeepingThreadKind,
  InvestigationAnchor,
  InvestigationJob,
  InvestigationJobStatus,
  InvestigationReport,
  PendingConfirmation,
  RelayReceipt,
  RelayReceiptStatus,
  ThreadKind,
  TriagePlan,
  TriagePlanIntent,
  TriagePlanResult,
  TriagePlanStatus,
  TriagePlanTarget,
} from './concierge.js';
export {
  BALL_SIZE_DEFAULT,
  BALL_SIZE_MAX,
  BALL_SIZE_MIN,
  CONCIERGE_CONFIG_DEFAULTS,
  clampBallSize,
} from './concierge.js';
// Unified Config Field types (F240 KD-15 — shared by Plugin + IM Connector)
export type {
  ActionDef,
  ConfigField,
  ConfigFieldType,
  InputConfigField,
  ListConfigField,
  OperationConfigField,
  OperationState,
  RequiredWhen,
  SelectConfigField,
  ToggleConfigField,
  ValueConfigField,
} from './config-field.js';
export { isOperationField, isValueField, matchesRequiredWhen } from './config-field.js';
export { decodeFieldValue, encodeFieldValue } from './config-field-codec.js';
// Connector types (F97 外部信息源抽象)
export type {
  ConnectorDefinition,
  ConnectorIconSpec,
  ConnectorSource,
  ConnectorThreadBinding,
  OutboundDeliveryTarget,
  ReplyPreview,
  ReplyPreviewKind,
  SchedulerLifecycleEvent,
  SchedulerMessageExtra,
  SchedulerToastPayload,
} from './connector.js';
export {
  getAllConnectorDefinitions,
  getConnectorDefinition,
  isManagedHoldConnectorSource,
  isSelectableManagedHoldConnectorSource,
  isStaticConnectorId,
  registerConnectorDefinition,
  SCHEDULER_TRIGGER_PREFIX,
  unregisterConnectorDefinition,
} from './connector.js';
export {
  type AssetContextAttachment,
  type CliOutputQuoteSource,
  CONTEXT_ATTACHMENT_COMMENT_MAX_LENGTH,
  CONTEXT_ATTACHMENT_PROMPT_MAX_CHARS,
  CONTEXT_ATTACHMENT_QUOTE_MAX_LENGTH,
  CONTEXT_ATTACHMENT_VERSION,
  type ContextAttachment,
  type ContextAttachmentContent,
  type MediaContextAttachment,
  type MessageQuoteSource,
  type QuoteContextAttachment,
  type QuoteContextSource,
  serializeContextAttachmentsPrompt,
  type ThreadContextAttachment,
  type WorkContextAttachment,
  type WorkspaceFileContextAttachment,
  type WorkspaceFileQuotePage,
  type WorkspaceFileQuoteReference,
  type WorkspaceFileQuoteSource,
} from './context-attachment.js';
export type {
  CrossThreadCoordination,
  CrossThreadCoordinationInput,
  CrossThreadCoordinationInputPhase,
} from './cross-thread-coordination.js';
export { isCrossThreadProvenance } from './cross-thread-coordination.js';
// Deliberate types (4-E 两轮制 - 类型预埋)
export type {
  DeliberateEvent,
  DeliberatePhase,
  DeliberateSession,
  DeliberateTransition,
} from './deliberate.js';
export * from './development-return.js';
export * from './development-work-actions.js';
// Dispatch proposal types (F246 Phase B: F193 E3 cross-thread dispatch)
export {
  type DispatchProposal,
  type DispatchProposalStatus,
  deriveDispatchProposalSourceInvocationId,
  type EffectClass,
} from './dispatch-proposal.js';
// Dossier distillation proposal types (F208 Phase E 画像蒸馏)
export type {
  DistillationEvidenceRef,
  DistillationProposalStatus,
  DistillationSourceEvent,
  DossierDistillationProposal,
} from './dossier-distillation.js';
export {
  DISTILLATION_SOURCE_EVENTS,
  isDistillationSourceEvent,
} from './dossier-distillation.js';
export type {
  EntityConflictContext,
  EntityConflictReason,
  EntityConflictRecord,
  EntityConflictResolutionAction,
  EntityConflictResolutionRequest,
  EntityProposal,
  EntityProposalApprovalDetail,
  EntityProposalProvenance,
  EntityProposalStatus,
  EntityStance,
  EntityType as SharedEntityType,
  EntityVisibilityScope,
} from './entity-proposal.js';
export {
  ENTITY_CONFLICT_RESOLUTION_ACTIONS,
  ENTITY_STANCES,
  ENTITY_VISIBILITY_SCOPES,
} from './entity-proposal.js';
// Entity proposal types (F260 Phase A 实体治理)
export { type EntityProvenance, entityProvenanceSchema } from './entity-provenance.js';
// F310 Phase B: source-owned custody, Task-owned entrusted work, and shared owner-read contracts.
export {
  type CustodyAdmissionRequestV1,
  type CustodyAuthorityProvenanceV1,
  custodyAdmissionRequestV1Schema,
  custodyAuthorityProvenanceV1Schema,
  type EntrustedWorkClosureSpecV1,
  type EntrustedWorkTerminalActionV1,
  type EntrustedWorkTerminalClosureV1,
  type EntrustedWorkUpdateActionV1,
  entrustedWorkClosureSpecV1Schema,
  entrustedWorkTerminalActionV1Schema,
  entrustedWorkTerminalClosureV1Schema,
  entrustedWorkUpdateActionV1Schema,
  type F310CustodyGrantRegistryV1,
  PHASE_B_INITIAL_CUSTODY_GRANT_REGISTRY,
  type RegisteredCustodyGrantV1,
  registeredCustodyGrantV1Schema,
} from './entrusted-work-actions.js';
export {
  type EntrustedWorkHumanDecisionV1,
  type EntrustedWorkHumanTerminalReceiptV1,
  type EntrustedWorkTaskExecutionStopV1,
  type EntrustedWorkTaskExecutionV1,
  type EntrustedWorkTerminalV1,
  entrustedWorkHumanDecisionV1Schema,
  entrustedWorkHumanTerminalReceiptV1Schema,
  entrustedWorkTaskExecutionStopV1Schema,
  entrustedWorkTaskExecutionV1Schema,
  entrustedWorkTerminalV1Schema,
} from './entrusted-work-human-terminal.js';
export {
  type EntrustedWorkBriefV1,
  type EntrustedWorkOwnerReadV1,
  entrustedWorkBriefV1Schema,
  entrustedWorkOwnerReadV1Schema,
} from './entrusted-work-owner-read.js';
export * from './eval-repair-decision-explanation.js';
// F227: Event Memory types (cognitive-transition event index)
export {
  COGNITIVE_TRANSITIONS,
  type CognitiveTransition,
  EVENT_CONFIDENCES,
  EVENT_TRIGGERS,
  type EventConfidence,
  type EventMemoryId,
  type EventMemoryRecord,
  type EventTrigger,
  generateEventId,
  isEventMemoryRecord,
  isValidOwnerUserId,
  type StoredEventMemory,
} from './event-memory.js';
// External project types (F076 跨项目作战面板)
export type {
  CreateExternalProjectInput,
  ExternalProject,
} from './external-project.js';
// F233 Phase C C2a: Feat Trajectory types (OQ-8 三源 source-contract: event-stream / historical-stitched / git-ref-snapshot)
export type {
  BallShapedTrajectoryKind,
  FeatThreadJoinMethod,
  FeatThreadJoinProvenance,
  FeatTrajectoryEntry,
  FeatTrajectoryKind,
  FeatTrajectoryProjection,
  FeatTrajectorySource,
  GitRefEntryIdParts,
  GitRefSnapshot,
  GitShapedTrajectoryKind,
  HistoricalTrajectoryKind,
  StaleBucket,
  TrajectoryProvenance,
} from './feat-trajectory.js';
export { makeGitRefEntryId } from './feat-trajectory.js';
// Output-commit truth for an answer turn
export type { OutputCommitDecision, PublishedFreshnessAnnotation } from './freshness-closure.js';
// F245: Friction Signal Eval types
export type {
  ActionableFrictionCandidate,
  ClassifiedFrictionCluster,
  FrictionChannel,
  FrictionCluster,
  FrictionClusterActionability,
  FrictionClusterMember,
  FrictionFollowupDraft,
  FrictionRollupInput,
  FrictionRollupReport,
  FrictionRollupSourceSelector,
  FrictionRootCause,
  FrictionSensorForm,
  FrictionSeverity,
  FrictionSignal,
  FrictionTailSummary,
  ReferenceOnlyFrictionCluster,
} from './friction-signal.js';
// F222: Frustration Auto-Issue types
export type {
  CreateFrustrationIssueInput,
  FrustrationContextMessage,
  FrustrationContextToolCall,
  FrustrationIssue,
  FrustrationIssueContext,
  FrustrationIssueId,
  FrustrationIssueStatus,
  FrustrationSignalType,
} from './frustration-issue.js';
export { createFrustrationIssue, generateFrustrationIssueId } from './frustration-issue.js';
export {
  type AwaitStateV1,
  commentAudienceForPerspective,
  createWaitContinuationCarrier,
  DEFAULT_GITHUB_TRACKING_NEXT_STEP,
  describeGitHubNotificationCoverage,
  expandGitHubIssueTracking,
  expandGitHubPrTrackingGoal,
  GITHUB_ISSUE_WAIT_PREDICATE_KINDS,
  GITHUB_ISSUE_WAIT_PREDICATE_LIMIT,
  GITHUB_PR_WAIT_PREDICATE_KINDS,
  GITHUB_PR_WAIT_PREDICATE_LIMIT,
  GITHUB_WAIT_PREDICATE_KINDS,
  type GitHubCiBaselineBucket,
  type GitHubCommentAudienceV1,
  type GitHubIssueAwaitStateV1,
  type GitHubIssueWaitBaseline,
  type GitHubIssueWaitPredicate,
  type GitHubNotificationCoverageV1,
  type GitHubNotificationPerspective,
  type GitHubPrAwaitStateV1,
  type GitHubPrTrackingGoal,
  type GitHubPrTrackingGoalExpansion,
  type GitHubPrWaitBaseline,
  type GitHubPrWaitPredicate,
  type GitHubReviewerGround,
  type GitHubReviewThreadBaseline,
  type GitHubReviewVerdictState,
  type GitHubReviewVerdicts,
  type GitHubTrackingIdentityGap,
  type GitHubTrackingIdentityV1,
  type GitHubWaitBaseline,
  type GitHubWaitMatchedDelta,
  type GitHubWaitOutcomeV1,
  type GitHubWaitPredicate,
  type GitHubWaitPredicateKind,
  type GitHubWaitSubjectRef,
  issueCommentAudience,
  parseWaitContinuationCarrier,
  parseWaitOwnerFence,
  resolveGitHubIssueNotificationPerspective,
  resolveGitHubNotificationPerspective,
  sameGitHubLogin,
  type UnifiedAwaitStateV1,
  type WaitContinuationCarrierV1,
  type WaitOutcomeBaseV1,
  type WaitOutcomeDelivery,
  type WaitOutcomeV1,
  type WaitOwnerFence,
} from './github-wait.js';
export {
  type CustodyAdmissionResultV1,
  type CustodyAdmissionStateV1,
  type CustodyOfferV1,
  custodyAdmissionResultV1Schema,
  custodyAdmissionStateV1Schema,
  custodyOfferV1Schema,
  type EntrustedWorkTaskRefV1,
  type EntrustedWorkV1,
  entrustedWorkTaskRefV1Schema,
  entrustedWorkV1Schema,
  growingSourceMessageRevisionV1Schema,
  NEEDS_ME_PRODUCER_IDS,
  type NeedsMeProducerId,
  PHASE_B_NEEDS_ME_PRODUCER_IDS,
  type PhaseBNeedsMeProducerId,
  type ProducerAttentionCoverageV1,
  type ProducerAttentionReceiptV1,
  type ProducerAttentionReevaluationLinkV1,
  producerAttentionCoverageV1Schema,
  producerAttentionReceiptV1Schema,
  producerAttentionReevaluationLinkV1Schema,
} from './growing.js';
// F086/F216: structured A2A scheduling mode (serial vs parallel) — never inferred from ordering
export * from './growing-development.js';
export {
  CUSTODY_OPPORTUNITY_CONTRACT_VIOLATION_CODES,
  type CustodyOpportunityCohortSnapshotV1,
  type CustodyOpportunityContractViolationV1,
  type CustodyOpportunityEpisodeInputV1,
  type CustodyOpportunityEpisodeV1,
  type CustodyOpportunityVectorV1,
  custodyOpportunityContractViolationV1Schema,
  custodyOpportunityEpisodeInputV1Schema,
  custodyOpportunityEpisodeV1Schema,
} from './growing-opportunity.js';
export * from './harness-history-publication.js';
export type { HoldCancelEntry, HoldCardCancelability, HoldCardRef } from './hold-card-cancelability.js';
export { decideHoldCancelEntry, readHoldCardCancelability } from './hold-card-cancelability.js';
// F281 Phase A: server-bound human disposition feedback and exact-subject eligibility contract
export {
  buildHumanDispositionEnvelope,
  buildHumanDispositionLedgerEntry,
  buildHumanDispositionLedgerReceipt,
  classifyHumanDispositionFeedbackReplay,
  classifyHumanDispositionSourceReplay,
  HUMAN_DISPOSITION_REASON_CODES,
  HUMAN_DISPOSITION_REASON_CORRECTIONS,
  type HumanDispositionDecision,
  type HumanDispositionDecisionEpisode,
  type HumanDispositionEligibilityContext,
  type HumanDispositionEnvelope,
  type HumanDispositionExpiry,
  type HumanDispositionFeedbackInput,
  type HumanDispositionFeedbackReplay,
  type HumanDispositionInteractionKind,
  type HumanDispositionInvalidator,
  type HumanDispositionInvalidatorTruth,
  type HumanDispositionLedgerEntry,
  type HumanDispositionLedgerReceipt,
  type HumanDispositionLineageTruth,
  type HumanDispositionReasonCode,
  type HumanDispositionScope,
  type HumanDispositionServerBinding,
  type HumanDispositionSourceRef,
  type HumanDispositionSourceReplay,
  humanDispositionDecisionEpisodeSchema,
  humanDispositionDecisionSchema,
  humanDispositionEligibilityContextSchema,
  humanDispositionEnvelopeSchema,
  humanDispositionExpirySchema,
  humanDispositionFeedbackInputSchema,
  humanDispositionInteractionKindSchema,
  humanDispositionInvalidatorSchema,
  humanDispositionInvalidatorTruthSchema,
  humanDispositionLedgerEntrySchema,
  humanDispositionLedgerReceiptSchema,
  humanDispositionLineageTruthSchema,
  humanDispositionScopeSchema,
  humanDispositionServerBindingSchema,
  isHumanDispositionEnvelopeEligible,
} from './human-disposition-feedback.js';
// ID types
export type {
  CatId,
  MessageId,
  ProposalId,
  SessionId,
  ThreadId,
  UserId,
} from './ids.js';
export {
  createCatId,
  createMessageId,
  createProposalId,
  createSessionId,
  createThreadId,
  createUserId,
  generateId,
  generateMessageId,
  generateProposalId,
  generateSessionId,
  generateThreadId,
} from './ids.js';
// F237: Injection Trace types (v0 — observability layer)
export type {
  DeliveryChannel,
  InjectionStage,
  InjectionTraceDetail,
  InjectionTraceSummary,
  ObservedSegment,
  StageDeliveryDecision,
} from './injection-trace.js';
// Intent Card + Need Audit types (F076 需求翻译官)
export type {
  CreateIntentCardInput,
  CreateNeedAuditFrameInput,
  IntentCard,
  NeedAuditFrame,
  ResolutionPath,
  RiskDetectionResult,
  RiskSignal,
  SizeBand,
  SourceTag,
  TriageBucket,
  TriageIntentCardInput,
  TriageResult,
} from './intent-card.js';
// F325: host-observed network bytes of one cat turn (usage line + thread notice)
export type {
  InvocationEgress,
  InvocationEgressAlert,
  MeasuredInvocationEgress,
  UnmeasuredInvocationEgress,
} from './invocation-egress.js';
export {
  EGRESS_BURST_TX_BYTES,
  EGRESS_BURST_WINDOW_MS,
  EGRESS_TOTAL_TX_BYTES,
  formatEgressBytes,
} from './invocation-egress.js';
// F299: invocation-first trajectory projection and typed source navigation.
export type {
  InvocationPromptInputProjection,
  InvocationPromptMessageProjection,
  InvocationTrajectoryListResponse,
  InvocationTrajectoryStatus,
  InvocationTrajectorySummary,
  InvocationTrajectoryTokens,
  TrajectoryOriginRef,
} from './invocation-trajectory.js';
// Leaderboard types (F075 排行榜)
export type {
  Achievement,
  CvoLevel,
  GameRecord,
  GameRecordInput,
  GameStats,
  LeaderboardEvent,
  LeaderboardRange,
  LeaderboardStatsResponse,
  MentionStats,
  RankedCat,
  SillyCatEntry,
  SillyStats,
  StreakCat,
  WorkStats,
} from './leaderboard.js';
export {
  type LessonConsumptionReplayV1,
  type LessonPromotionContractV1,
  lessonConsumptionReplayV1Schema,
  lessonPromotionContractV1Schema,
} from './lesson-learning-closure.js';
// Limb types (F126 四肢控制面)
export type {
  ILimbNode,
  LimbAccessEntry,
  LimbActionLogEntry,
  LimbAuthLevel,
  LimbCapability,
  LimbCommandParamSchema,
  LimbCommandSchema,
  LimbInvocationContext,
  LimbInvokeResult,
  LimbLease,
  LimbNodeRecord,
  LimbNodeStatus,
} from './limb.js';
// F279: Workspace Listen Mode durable document/cache state.
export type {
  ListenDocumentIdentity,
  ListenDocumentState,
  ListenPlaybackRate,
  ListenRetention,
  ListenSentenceState,
} from './listen-mode.js';
// F275 Phase B: internal managed-work identity kernel
export type {
  ManagedWorkBinding,
  WorkAdmission,
  WorkAdmissionProducerKind,
  WorkAttempt,
  WorkflowSopAdmissionBundle,
} from './managed-work.js';
// Marketplace types (F146 MCP Marketplace Control Plane)
export type {
  InstallMode,
  InstallPlan,
  MarketplaceAdapter,
  MarketplaceArtifactKind,
  MarketplaceEcosystem,
  MarketplaceSearchPage,
  MarketplaceSearchQuery,
  MarketplaceSearchResult,
  MarketplaceSourceStatus,
  TrustLevel,
} from './marketplace.js';
export {
  INSTALL_MODES,
  MARKETPLACE_ARTIFACT_KINDS,
  MARKETPLACE_ECOSYSTEMS,
  TRUST_LEVELS,
} from './marketplace.js';
export { type MediaGalleryOrigin, mediaGalleryOriginSchema } from './media-context-attachment.js';
// Meeting types (F195 Phase C — Meeting Copilot)
export type {
  MeetingParticipant,
  MeetingSession,
  MeetingStatus,
  ParticipantRole,
} from './meeting.js';
export {
  createMeetingSession,
  transitionMeetingStatus,
  validateParticipant,
} from './meeting.js';
// Meeting context block (F195 Phase C — untrusted transcript isolation)
export type {
  MeetingContextBlock,
  MeetingContextProvenance,
} from './meeting-context-block.js';
export { createMeetingContextBlock } from './meeting-context-block.js';
export {
  type MeetingArtifactDescriptor,
  type MeetingIntake,
  type MeetingIntakeChoices,
  type MeetingIntakeExecutionState,
  type MeetingIntakeHealthState,
  type MeetingIntakeIngress,
  type MeetingIntakeJudgmentState,
  type MeetingIntakeOutput,
  type MeetingIntakeRepair,
  type MeetingIntakeRepairAction,
  type MeetingIntakeSignalOrigin,
  type MeetingIntakeSourceState,
  meetingIntakeNeedsAttention,
} from './meeting-intake.js';
// Memory types (F3-lite 显式记忆)
export type {
  MemoryEntry,
  MemoryInput,
} from './memory.js';
// Memory Architecture Closure Gate: lane-owned surface declarations + RecallFrame v0.
export {
  MEMORY_EVIDENCE_LEVELS,
  MEMORY_SURFACE_ANSWER_STATES,
  MEMORY_SURFACE_DISPOSITIONS,
  type MemoryRecallFrameV0,
  type MemorySurfaceClosureV1,
  type MemorySurfaceOwnerV1,
  memoryRecallFrameV0Schema,
  memorySurfaceClosureV1Schema,
  memorySurfaceOwnerV1Schema,
} from './memory-architecture-closure.js';
// F287 Phase C: bounded Memory Cue Plane shared contract.
export {
  type AuthorizedTaskSourcesOpportunityV1,
  authorizedTaskSourcesOpportunityV1Schema,
  type CatOwnedSeedCueCarrierV1,
  type CueEnvelopeV1,
  catOwnedSeedCueCarrierV1Schema,
  cueEnvelopeV1Schema,
  type DeliveryDecisionCueCarrierV1,
  type DeliveryDecisionOpportunityV1,
  deliveryDecisionCueCarrierV1Schema,
  deliveryDecisionOpportunityV1Schema,
  type FreshContextSourcesOpportunityV1,
  freshContextSourcesOpportunityV1Schema,
  isCueEnvelopeV1,
  isRecallOpportunityV1,
  type JudgmentSurfaceEnteredOpportunityV1,
  judgmentSurfaceEnteredOpportunityV1Schema,
  MEMORY_CUE_INVALIDATORS,
  type MemoryCueInvalidator,
  memoryCueDrillFamilyForResolver,
  type OwnedSeedAvailableOpportunityV1,
  ownedSeedAvailableOpportunityV1Schema,
  type ProfileRevisionAvailableOpportunityV1,
  profileRevisionAvailableOpportunityV1Schema,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
  RECALL_OPPORTUNITY_V1_PAIRS,
  RECALL_RESOLVER_FAMILIES,
  type RecallOpportunityV1,
  type RecallResolverFamily,
  type RecallScopeV1,
  type RecentEventAvailableOpportunityV1,
  recallOpportunityV1Schema,
  recallScopeV1Schema,
  recentEventAvailableOpportunityV1Schema,
  type SubjectSeenOpportunityV1,
  subjectSeenOpportunityV1Schema,
  type ThreadOpenedOpportunityV1,
  threadOpenedOpportunityV1Schema,
  workPreparationOpportunityV1Schema,
} from './memory-cue.js';
export { type ContextSourceEvidenceV1, contextSourceEvidenceV1Schema } from './memory-cue-context.js';
export * from './memory-owner-lifecycle.js';
export * from './memory-owner-views.js';
export * from './memory-read.js';
export * from './memory-read-usage.js';
export {
  ASR_PERSON_MEMORY_REFLEX_ENTRY_V1,
  type AsrPersonMemoryDynamicSceneEntryV1,
  type AsrPersonMemoryWriteOpportunityV1,
  type AsrTranscriptSourceCoordinateV1,
  asrPersonMemoryDynamicSceneEntryV1Schema,
  asrPersonMemoryWriteOpportunityV1Schema,
  asrTranscriptSourceCoordinateV1Schema,
  type DeliveredWriteOpportunityRecordV1,
  deliveredWriteOpportunityRecordV1Schema,
  MAX_WRITE_OPPORTUNITY_GENERATION,
  projectDeliveredWriteOpportunityRecord,
  WRITE_OPPORTUNITY_DISPOSITIONS,
  WRITE_OPPORTUNITY_INVALIDATORS,
  type WriteOpportunityDispositionV1,
  type WriteOpportunityPresentationRetryCarrierV1,
  type WriteOpportunityReentryCarrierV1,
  writeOpportunityDispositionV1Schema,
  writeOpportunityGenerationId,
  writeOpportunityPresentationRetryCarrierV1Schema,
  writeOpportunityReentryCarrierV1Schema,
} from './memory-write-opportunity.js';
// Message types
export type {
  AgentStreamMessage,
  CodeContent,
  FileContent,
  ImageContent,
  Message,
  MessageContent,
  MessageSender,
  MessageStatus,
  TextContent,
  ToolCallContent,
  ToolResultContent,
} from './message.js';
export {
  createCatMessage,
  createUserMessage,
} from './message.js';
// #1354 / RFC #1356: canonical Queue → History → Active Run lifecycle contract.
export type {
  LifecycleActiveRun,
  LifecycleAppendAction,
  LifecycleAppendCapability,
  LifecycleAppendExpectedRun,
  LifecycleAppendFailure,
  LifecycleDeliveryFailureReason,
  LifecycleDeliveryFailureResult,
  LifecycleDispatchRef,
  LifecycleInlinePayload,
  LifecycleInputCapabilities,
  LifecycleInputReadReceipt,
  LifecycleMessageFrom,
  LifecycleMessageMetadata,
  LifecycleMessageRefPayload,
  LifecycleQueueEntry,
  LifecycleQueuePriority,
  LifecycleQueueSnapshot,
  LifecycleResponseBubble,
  LifecycleStoredMessageMetadata,
  MessageFrom,
  ReorderVisibleLifecycleEntriesCommand,
  StructuredOwnerAdmissionBinding,
  TimelineMessageKind,
} from './message-lifecycle.js';
export {
  getLifecycleAppendOutcome,
  hasExactLifecycleProcessingDispatch,
  isAppendRepeatSource,
  isLifecycleAppendFailure,
  isLifecycleInputReadReceipt,
  isLifecycleStoredMessageMetadata,
  isMessageFrom,
  timelineMessageKind,
} from './message-lifecycle.js';
// Mount Rules types (F228 Skill 挂载规则解耦)
export type {
  CustomMountPointRule,
  MountRuleEntry,
  MountRules,
  SkillsSyncState,
  StandardMountPointId,
  StandardMountPointRule,
} from './mount-rules.js';
export { DEFAULT_MOUNT_RULES, STANDARD_MOUNT_POINT_IDS } from './mount-rules.js';
// Multi-mention types (F086 Cat Orchestration)
export type {
  MultiMentionRequest,
  MultiMentionResponse,
  MultiMentionResponseStatus,
  MultiMentionResult,
  MultiMentionStatus,
  MultiMentionTriggerType,
} from './multi-mention.js';
export {
  ALL_MULTI_MENTION_STATUSES,
  DEFAULT_TIMEOUT_MINUTES,
  MAX_MULTI_MENTION_TARGETS,
  MAX_TIMEOUT_MINUTES,
  MIN_TIMEOUT_MINUTES,
  MULTI_MENTION_TERMINAL_STATES,
} from './multi-mention.js';
// Pack System types (F129 Multi-Agent Mod)
export type {
  CompiledPackBlocks,
  ConstraintSeverity,
  MaskActivation,
  PackBehavior,
  PackCompatibility,
  PackConstraint,
  PackDefaults,
  PackGuardrails,
  PackManifest,
  PackMask,
  PackOnDisk,
  PackScope,
  PackType,
  PackWorkflow,
  PackWorkflowStep,
  PackWorldDriver,
  ResolverType,
  WorkflowAction,
} from './pack.js';
export {
  PAW_FEEL_CONTINUATION_KINDS,
  PAW_FEEL_ISSUE_RESOLUTIONS,
  type PawFeelApprovalContinuationV1,
  type PawFeelContinuationKind,
  type PawFeelContinuationProjection,
  type PawFeelDirectRepairAuthorityDecisionV1,
  type PawFeelDirectRepairBindingV1,
  type PawFeelDirectRepairOutcomeV1,
  type PawFeelDirectRepairOwnerAuthorityV1,
  type PawFeelDirectRepairOwnerRouteV1,
  type PawFeelIssueCounts,
  type PawFeelIssueProjection,
  type PawFeelIssueResolution,
  type PawFeelResumeConditionV1,
  type PawFeelResumeSelectorV1,
  type SourceToolRouteRefV1,
  type VerifiedPawFeelDirectRepairSourceV1,
} from './paw-feel-continuation.js';
// F278: Paw-Feel Disposition Inbox contracts
export {
  PAW_FEEL_DISPOSITION_STATES,
  PAW_FEEL_INBOX_SORTS,
  PAW_FEEL_NO_ACTION_REASONS,
  PAW_FEEL_RESPONSIBILITY_STATES,
  PAW_FEEL_REVIEW_BUNDLE_BASES,
  type PawFeelCaptureAssessment,
  type PawFeelCaptureMethod,
  type PawFeelDenominator,
  type PawFeelDispositionActor,
  type PawFeelDispositionEvent,
  type PawFeelDispositionProjection,
  type PawFeelDispositionState,
  type PawFeelEventBase,
  type PawFeelInboxCounts,
  type PawFeelInboxItem,
  type PawFeelInboxPage,
  type PawFeelInboxSort,
  type PawFeelNoActionReason,
  type PawFeelResponsibilityBlocker,
  type PawFeelResponsibilityCounts,
  type PawFeelResponsibilityExitKind,
  type PawFeelResponsibilityProjection,
  type PawFeelResponsibilityState,
  type PawFeelReviewBundle,
  type PawFeelReviewBundleBasis,
  type PawFeelReviewBundleCounts,
  type PawFeelSignalId,
  type PawFeelSignatureAction,
  type PawFeelSignatureRequest,
  type PawFeelSourceRef,
  type PawFeelSourceResolution,
} from './paw-feel-disposition.js';
export {
  isCompletePawFeelDutyConfig,
  type PawFeelDutyConfig,
  type PawFeelReconciliationCoverage,
} from './paw-feel-duty.js';
export type { PawFeelRepairBinding, PawFeelRepairRequest } from './paw-feel-repair-binding.js';
export {
  pawFeelRepairBinding,
  pawFeelRepairBindingSchema,
  pawFeelRepairRequest,
  pawFeelRepairRequestSchema,
  repairRequestForBinding,
} from './paw-feel-repair-binding.js';
// F276 owner-private people and relationship memory contracts
export {
  type CandidateClaimDraft,
  type CandidateClaimDraftId,
  type CandidateInteractionDraft,
  type CandidateInteractionProposal,
  type CandidateRelationshipDraft,
  type CaptureCandidate,
  type CaptureCandidateId,
  type CaptureCandidateState,
  candidateClaimDraftIdSchema,
  candidateClaimDraftSchema,
  candidateInteractionDraftSchema,
  candidateInteractionProposalSchema,
  candidateRelationshipDraftSchema,
  captureCandidateIdSchema,
  captureCandidateSchema,
  createTemporalValueSchema,
  type InteractionEvent,
  type InteractionEventId,
  interactionEventIdSchema,
  interactionEventSchema,
  interactionSourceEvidenceSchema,
  type JsonValue,
  jsonValueSchema,
  type MaterializableClaimPayload,
  type MaterializationAuthority,
  materializableClaimPayloadSchema,
  materializationAuthoritySchema,
  type OwnerMemoryActionEvidence,
  ownerMemoryActionEvidenceSchema,
  PERSON_MEMORY_CANDIDATE_STATES,
  PERSON_MEMORY_INTERACTION_EVIDENCE_FIELDS,
  PERSON_MEMORY_LIMITS,
  PERSON_MEMORY_OWNER_ACTION_KINDS,
  type PersonClaimId,
  type PersonClaimVersion,
  type PersonId,
  type PersonIdentity,
  type PersonIdentityDraft,
  type PersonMemoryApprovalProjection,
  type PersonMemoryAssertionBinding,
  type PersonMemoryAssertionMatrixInput,
  type PersonMemoryAssertionRole,
  type PersonMemoryDeletionReceipt,
  type PersonMemoryInteractionApprovalDetail,
  type PersonMemoryOwnerActionKind,
  type PersonMemoryResolvedSourceBundle,
  type PersonMemorySourceBundleInput,
  type PersonMemorySourceInput,
  type PersonMemorySourceRef,
  type PersonMemorySuppressionToken,
  type PersonRelationship,
  type PersonRelationshipId,
  personClaimIdSchema,
  personClaimVersionSchema,
  personForgetRequestIdSchema,
  personIdentityDraftSchema,
  personIdentitySchema,
  personIdSchema,
  personMemoryApprovalProjectionSchema,
  personMemoryAssertionBindingSchema,
  personMemoryAssertionRoleSchema,
  personMemoryDeletionReceiptSchema,
  personMemoryInteractionApprovalDetailSchema,
  personMemoryInteractionEvidenceFieldSchema,
  personMemoryResolvedSourceBundleSchema,
  personMemorySourceBundleInputSchema,
  personMemorySourceInputSchema,
  personMemorySourceRefSchema,
  personMemorySuppressionTokenSchema,
  personRelationshipIdSchema,
  personRelationshipSchema,
  personSuppressionTokenIdSchema,
  type RelationshipCard,
  type ResolvedPersonMemoryAssertionBinding,
  type ResolvedPersonMemorySource,
  relationshipCardSchema,
  resolvedPersonMemoryAssertionBindingSchema,
  resolvedPersonMemorySourceSchema,
  type TemporalValue,
  temporalValueSchema,
  validatePersonMemoryAssertionMatrix,
  type WorkspaceEntityLink,
  workspaceEntityLinkSchema,
} from './person-memory.js';
export {
  PERSON_MEMORY_PREFLIGHT_ISSUE_CODES,
  type PersonMemoryInformedEvidence,
  type PersonMemoryProposalPreflightBlock,
  type PersonMemoryProposalPreflightBudget,
  type PersonMemoryProposalPreflightIssue,
  personMemoryInformedEvidenceSchema,
  personMemoryProposalPreflightBlockSchema,
  personMemoryProposalPreflightBudgetSchema,
  personMemoryProposalPreflightIssueSchema,
} from './person-memory-preflight.js';
export type {
  PluginConfigField,
  PluginDescription,
  PluginHealthCheck,
  PluginIconSpec,
  PluginInfo,
  PluginLocalizedText,
  PluginManagerActions,
  PluginManagerArtifactState,
  PluginManagerAuthState,
  PluginManagerCapability,
  PluginManagerCapabilityKind,
  PluginManagerCatalogProjection,
  PluginManagerConfigField,
  PluginManagerConfigFieldKind,
  PluginManagerConfigOption,
  PluginManagerConfigState,
  PluginManagerConfigurationVariants,
  PluginManagerConfigureRequest,
  PluginManagerContribution,
  PluginManagerContributionTool,
  PluginManagerContributionToolsResponse,
  PluginManagerDetail,
  PluginManagerDetailResponse,
  PluginManagerDiagnostic,
  PluginManagerDocumentationResponse,
  PluginManagerInstallRequest,
  PluginManagerIntentState,
  PluginManagerListItem,
  PluginManagerListResponse,
  PluginManagerLiveState,
  PluginManagerOperation,
  PluginManagerPackageSource,
  PluginManagerPublicOperation,
  PluginManagerSetEnabledRequest,
  PluginManagerUninstallRequest,
  PluginManifest,
  PluginMarketplaceSelection,
  PluginMentionTarget,
  PluginOperationRow,
  PluginOperationRowAction,
  PluginOperationRows,
  PluginResourceDef,
  PluginResourceStatus,
  PluginStatus,
} from './plugin.js';
// Plugin Framework + terminal Manager types (F202)
export {
  PLUGIN_MANAGER_PUBLIC_OPERATIONS,
  pluginDescriptionVariants,
  resolvePluginDescription,
} from './plugin.js';
export type { PluginWaitState, PluginWaitUpdate } from './plugin-wait.js';
export {
  DEFERRED_PERSON_MEMORY_CLERK_DISPOSITIONS,
  DEFERRED_PERSON_MEMORY_RECEIPT_STATES,
  type DeferredPersonMemoryClerkDispositionInput,
  type DeferredPersonMemoryInput,
  type DeferredPersonMemoryReceipt,
  type DeferredPersonMemoryResolvedSource,
  type DeferredPersonMemorySourceInput,
  type DeferredWriteOpportunityReceiptV1,
  deferredPersonMemoryClerkDispositionInputSchema,
  deferredPersonMemoryInputSchema,
  deferredPersonMemoryReceiptIdSchema,
  deferredPersonMemoryReceiptSchema,
  deferredPersonMemoryResolvedSourceSchema,
  deferredPersonMemorySourceInputSchema,
  deferredWriteOpportunityReceiptV1Schema,
  deferredWriteOpportunitySourceRefV1Schema,
  type WriteOpportunityLineageV1,
  type WriteOpportunityRefV1,
  writeOpportunityLineageV1Schema,
  writeOpportunityRefV1Schema,
} from './proactive-memory-deferred-receipt.js';
// F282 Phase D: opaque opportunity episode and calibrated-abstention contract
export {
  PROACTIVE_MEMORY_ABSTENTION_REASON_CODES,
  type ProactiveMemoryAbstentionInput,
  type ProactiveMemoryAbstentionReasonCode,
  type ProactiveMemoryOpportunityEpisode,
  type ProactiveMemoryOpportunityRef,
  proactiveMemoryAbstentionInputSchema,
  proactiveMemoryAbstentionReasonCodeSchema,
  proactiveMemoryOpportunityEpisodeSchema,
  proactiveMemoryOpportunityRefSchema,
} from './proactive-memory-opportunity.js';
export type {
  CollectionSignalKind,
  ProfileUpdateApproveOverrides,
  ProfileUpdateDiffSummary,
  ProfileUpdateProposal,
  ProfileUpdateProposalStatus,
  ProfileUpdateSignalProvenance,
  ProfileUpdateTargetLayer,
} from './profile-update.js';
// Profile update proposal types (F231 Phase C 养熟循环 + Phase E corpus)
export {
  COLLECTION_SIGNAL_KINDS,
  isAllowedCollectionSignal,
  PROFILE_UPDATE_TARGET_LAYERS,
} from './profile-update.js';
export * from './profile-usage.js';
export type {
  AssemblerInput,
  BootcampInput,
  CallableMentionsData,
  CatConfigSnapshot,
  CrossThreadHintInput,
  DirectMessageInfo,
  GovernanceTier,
  HookManifest,
  HookResolver,
  HookStage,
  PingPongInput,
  PromptPatch,
  RegisteredHook,
  ResolveResult,
  RoutingMode,
  SafetyTier,
  SopStageInput,
  TeammateSnapshot,
  TraceEvent,
  TraceEventDisabled,
  TraceEventFired,
  TraceEventObserved,
  TraceEventSkipped,
  TraceEventSummary,
  TransparencyTier,
  WorldContextInput,
} from './prompt-hook.js';
// Proposal types (F128 Cat Thread Proposal)
export type {
  DeclaredWorkMode,
  ProposalApproveOverrides,
  ProposalStatus,
  ReportingMode,
  ThreadProposal,
} from './proposal.js';
export { suggestedReportingModeForWorkMode } from './proposal.js';
export type { ApprovedTaskContractV1, TaskContractContinuationV1 } from './proposal-task-contract.js';
export {
  isProviderSemanticEvent,
  normalizeThreadGoalObjective,
  PROVIDER_SEMANTIC_EVENT_KINDS,
  type ProviderCapabilitySemanticEvent,
  type ProviderDiffSemanticEvent,
  type ProviderGoalSemanticEvent,
  type ProviderGuardianSemanticEvent,
  type ProviderPlanSemanticEvent,
  type ProviderReasoningSemanticEvent,
  type ProviderReviewSemanticEvent,
  type ProviderReviewStage,
  type ProviderSemanticEvent,
  type ProviderSemanticEventKind,
  type ProviderSemanticProvenance,
  type ProviderSubexecutionSemanticEvent,
  type ProviderSubexecutionStage,
  type ProviderWarningSemanticEvent,
} from './provider-semantic-event.js';
export type {
  ActiveInvocationGuidanceCapability,
  FreshnessCarrier,
  FreshnessCarrierCapability,
  FreshnessCarrierDeliverySemantics,
  FreshnessCarrierProvider,
  MessageWorkDisposition,
  QueueAuthorIntent,
  QueueAuthorIntentFallbackReason,
  QueueAuthorIntentReceipt,
  QueueCollectivePublicReplyWitness,
  QueueDispatchDispositionEvidenceRef,
  QueueHandledDisposition,
  QueueInvocationSettlement,
  QueueLineageEvidenceRef,
  QueueManagedHoldContinuationWitness,
  QueueRecoveryAction,
  QueueRecoveryRequest,
  QueueSourceResponseConsumptionWitness,
  QueueTargetAttempt,
  QueueTargetAttemptState,
  QueueTargetAttemptTerminalReason,
  QueueTargetOutcome,
  QueueTargetOutcomeEvidenceRef,
  QueueTerminalConsumptionWitness,
  QueueTerminalSilentConsumptionWitness,
  QueueTurnExecutionEvidenceRef,
} from './queue-receipt.js';
// F264: delivery capability and durable per-target receipt projections
export {
  ACTIVE_INVOCATION_GUIDANCE_CAPABILITIES,
  FRESHNESS_CARRIER_DELIVERY_SEMANTICS,
  FRESHNESS_CARRIER_PROVIDERS,
  FRESHNESS_CARRIERS,
  isQueueDispatchDispositionEvidence,
  parseFreshnessCarrierCapability,
  supportsActiveInvocationGuidance,
} from './queue-receipt.js';
// Reflux types (F076 Phase 2 — 回流)
export type {
  CreateRefluxPatternInput,
  RefluxCategory,
  RefluxPattern,
} from './reflux.js';
export type {
  RememberGroup,
  RememberGroupRow,
  RememberInput,
  RememberItem,
  RememberResult,
  RememberRowResult,
} from './remember.js';
export {
  REMEMBER_QUIET_TARGETS,
  REMEMBER_TARGETS,
  REMEMBER_WRITTEN_OUTCOMES,
  rememberInputSchema,
  rememberItemSchema,
} from './remember.js';
// F299 Phase D: transcript-owned provider request generations.
export * from './request-generation-envelope.js';
// Resolution types (F076 Phase 2 — 风险消解)
export type {
  AnswerResolutionInput,
  CreateResolutionInput,
  ResolutionItem,
  ResolutionStatus,
} from './resolution.js';
// Rich block types (F22 Rich Blocks 富消息系统)
export type {
  InteractiveOption,
  RichAudioBlock,
  RichBlock,
  RichBlockBase,
  RichBlockKind,
  RichCardBlock,
  RichChecklistBlock,
  RichDiffBlock,
  RichFileBlock,
  RichHtmlWidgetBlock,
  RichInteractiveBlock,
  RichMediaGalleryBlock,
  RichMessageExtra,
  RichPersonMemoryProposalCardBlock,
} from './rich.js';
export { isPersonMemoryProposalCardBlock, isValidRichBlock, normalizeRichBlock } from './rich.js';
// F293 Phase A: durable routing truth and pure advisory projection contracts.
export * from './routing-context.js';
export * from './runtime-conversation-decision.js';
// F306 Phase B: provider-neutral mid-run request ↔ human response contract.
export * from './runtime-interaction.js';
// F246 Phase I Wave 1: F139 schedule mutation proposal + audit contract
export type {
  ScheduleMutation,
  ScheduleMutationAuditAction,
  ScheduleMutationAuditEntry,
  ScheduleMutationDisplayCategory,
  ScheduleMutationEffectCheckpoint,
  ScheduleMutationProposal,
  ScheduleMutationProposalStatus,
  ScheduleMutationTaskDefinition,
  ScheduleMutationTrigger,
} from './schedule-mutation.js';
export {
  SCHEDULER_WAIT_PREDICATE_KINDS,
  type SchedulerAwaitStateV1,
  type SchedulerWaitBaseline,
  type SchedulerWaitPredicate,
  type SchedulerWaitPredicateKind,
  type SchedulerWaitSubjectRef,
} from './scheduler-wait.js';
// Session chain types (F24 Session Chain + Context Health)
export type {
  ContextHealth,
  ContextHealthConfig,
  ContextManagementHint,
  HybridProgress,
  NativeSessionBinding,
  SealReason,
  SealResult,
  SessionCapacityPin,
  SessionExecutionReason,
  SessionExecutionStatus,
  SessionPolicySnapshot,
  SessionPolicySource,
  SessionRecord,
  SessionStatus,
  SessionStrategy,
  SessionStrategyConfig,
  SessionUsageSnapshot,
  StrategyAction,
} from './session.js';
export type {
  CacheRetentionMemberStatus,
  CacheRetentionSessionStatus,
  SessionCacheObservation,
  SessionCacheWarmth,
} from './session-cache.js';
export { sessionCacheWarmthSchema } from './session-cache.js';
// Session handoff proposal types (F225 Cat-Initiated Session Handoff)
export type {
  CatHandoffNote,
  HandoffProposalStatus,
  SessionHandoffProposal,
} from './session-handoff-proposal.js';
export type {
  MeetingIntakeJudgmentField,
  SignalRouteRecord,
  SignalRouteState,
  SignalRuntimeBinding,
} from './signal-ingress.js';
// Signals types (F21 Signal Hunter)
export type {
  SignalArticle,
  SignalArticleStatus,
  SignalCategory,
  SignalFetchMethod,
  SignalKeywordFilter,
  SignalScheduleFrequency,
  SignalSource,
  SignalSourceConfig,
  SignalSourceFetchConfig,
  SignalSourceSchedule,
  SignalTier,
} from './signals.js';
// Skill security types (F146 Phase C)
export type {
  ContentScanFinding,
  InstallPolicy,
  PolicyEvaluation,
  SkillFingerprint,
  SkillPermissionSet,
  SkillSecurityEntry,
  SkillSecurityStatus,
} from './skill-security.js';
export { DEFAULT_INSTALL_POLICY } from './skill-security.js';
// Slice types (F076 Phase 2 — 切片)
export type {
  CreateSliceInput,
  Slice,
  SliceStatus,
  SliceType,
  UpdateSliceInput,
} from './slice.js';
// Socket.IO room membership convergence contract shared by API and Web.
export type { ResponseStreamReplay, RoomJoinAck } from './socket-room.js';
// SOP definition generated truth source (#748)
export {
  DEVELOPMENT_SOP_DEFINITION,
  DEVELOPMENT_SOP_STAGE_IDS,
  type DevelopmentSopStageId,
  getSopDefinition,
  isSopDefinitionId,
  normalizeSopDefinitionId,
  type ResolvedWorkflowSopSkill,
  type RuntimeSopStageId,
  resolveWorkflowSopSkill,
  SOP_DEFINITION_IDS,
  SOP_DEFINITIONS,
  type SopDefinition,
  type SopDefinitionId,
} from './sop-definition.generated.js';
// Lane-neutral Standing Reflex episode/replay contract and content-free health projection.
export {
  compareStandingReflexReplays,
  projectStandingReflexShadowHealth,
  STANDING_REFLEX_BEATS,
  STANDING_REFLEX_EXPLICIT_ABSENCES,
  STANDING_REFLEX_SHADOW_CATEGORIES,
  type StandingReflexEpisodeV1,
  type StandingReflexReplayComparison,
  type StandingReflexReplayContractV1,
  type StandingReflexShadowCategory,
  type StandingReflexShadowEventV1,
  type StandingReflexShadowHealthProjection,
  standingReflexEpisodeV1Schema,
  standingReflexReplayContractV1Schema,
  standingReflexShadowEventV1Schema,
} from './standing-reflex-episode.js';
// F252: Story Annotation types (Phase D — annotations at arbitrary timeline points)
export type { AnnotationSet, StoryAnnotation } from './story-annotation.js';
// F252: Story Rendering types (Phase C BFF → Frontend)
export type {
  CausalEdgeDTO,
  FeatureStoryRenderingDTO,
  SwimlaneDTO,
  TimelineMilestoneDTO,
  TrajectoryMarkerDTO,
} from './story-rendering.js';
// STT types (F088 Phase 6 — Speech-to-Text)
export type { ISttProvider, SttTranscribeRequest, SttTranscribeResult } from './stt.js';
// Study types (F091 Signal Study Mode)
export type {
  ArtifactJobState,
  ArtifactKind,
  StudyArtifact,
  StudyMeta,
  StudyThreadLink,
} from './study.js';
// F335 交付二：回话下面那一排（一键提议 + 原地回执）
export * from './suggestion.js';
export * from './suggestion-desk.js';
// Summary types (拍立得照片墙)
export type {
  CreateSummaryInput,
  ThreadSummary,
} from './summary.js';
// Task types (毛线球)
export type {
  AutomationState,
  CiAutomationState,
  ConflictAutomationState,
  CreateTaskInput,
  DispatchGateState,
  IssueAutomationState,
  IssuePendingWake,
  IssueWaitAutomationState,
  PrAutomationState,
  ReviewAutomationState,
  SuggestedCrossPostAction,
  SuggestedCrossPostActionSource,
  TaskExecutionRef,
  TaskItem,
  TaskKind,
  TaskProbeSpec,
  TaskRecoveryIncident,
  TaskRecoveryProjection,
  TaskStatus,
  UpdateTaskInput,
} from './task.js';
export { extractFeatureIds, isTrackingKind, TASK_FEATURE_ID_MAX_LENGTH, taskFeatureIdSchema } from './task.js';
export {
  type EntrustedTaskDataControllerCoordinatesV1,
  type EntrustedTaskDataControllerReceiptV1,
  type EntrustedTaskDataControllerV1,
  entrustedTaskDataControllerCoordinatesV1Schema,
  entrustedTaskDataControllerReceiptV1Schema,
  entrustedTaskDataControllerV1Schema,
} from './task-data-controller.js';
// F193 Phase E: SuggestedCrossPostAction + DispatchGateState re-exported via task.ts
// (canonical source: cross-thread-affordance.ts; E2/E4 consumers can also import directly)
// Taste Proposal types (F221 品味信号捕获)
export type {
  TasteDimension,
  TasteProposal,
  TasteProposalStatus,
} from './taste-proposal.js';
// F232: thread artifacts panel DTO
export type {
  GlobalArtifactDTO,
  GlobalArtifactsResponse,
  GlobalArtifactWork,
  GlobalWorksPageResponse,
  ThreadArtifactDTO,
  ThreadArtifactsResponse,
  ThreadArtifactType,
} from './thread-artifact.js';
// F262: thread-scoped cat effort read/write contract
export type {
  SelfEffortMemberStatus,
  ThreadMemberEffortListResponse,
  ThreadMemberEffortPatch,
  ThreadMemberEffortRow,
  ThreadMemberNextEffort,
} from './thread-effort.js';
// F291: thread-scoped Codex requested speed read/write contract
export type {
  ThreadMemberSpeedListResponse,
  ThreadMemberSpeedPatch,
  ThreadMemberSpeedRow,
} from './thread-speed.js';
// TTS types (F34 TTS Provider)
export type {
  CatVoiceOption,
  CatVoiceResolution,
  ITtsProvider,
  TtsStreamEvent,
  TtsStreamRequest,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsSynthesizeStreamEvent,
  TtsSynthesizeStreamOptions,
  TtsVoiceSelection,
  VoiceChunkEvent,
  VoiceConfig,
  VoiceStreamEndEvent,
  VoiceStreamEvent,
  VoiceStreamStartEvent,
} from './tts.js';
// F177/F254/F264: durable child execution lifecycle and message projection.
export type {
  CreateTurnExecutionInput,
  CreateTurnExecutionOutcome,
  CreateTurnExecutionResult,
  InterruptRunningTurnExecutionsInput,
  TransitionTurnExecutionOutcome,
  TransitionTurnExecutionResult,
  TurnExecutionCausalRefs,
  TurnExecutionKind,
  TurnExecutionMessageProjection,
  TurnExecutionRecord,
  TurnExecutionStatus,
  TurnExecutionTerminalInput,
  TurnExecutionTerminalStatus,
  TurnOutputFence,
  TurnOutputFenceVerdict,
  TurnResponseSettlement,
} from './turn-execution.js';
export * from './unified-attention.js';
export * from './unified-attention-decision.js';
// User preferences types (F166 猫猫排序自定义)
export type {
  MessageDispositionPreferenceSnapshot,
  MessageDispositionPreferenceSource,
  MessageDispositionPreferences,
  ThreadAttentionGroup,
  ThreadAttentionMemberSort,
  ThreadAttentionPreferences,
  UserPreferences,
} from './user-preferences.js';
export * from './video-project.js';
// Workflow SOP types (F073 告示牌)
export * from './video-project-command.js';
export * from './video-project-message.js';
export * from './video-project-review.js';
// F280: canonical wait termination event consumed by F281 feedback adapters.
export {
  type UserCancelWaitTerminationEventV1,
  userCancelWaitTerminationEventSchema,
  type WaitTerminationActor,
  type WaitTerminationEventV1,
  type WaitTerminationReason,
  waitTerminationActorSchema,
  waitTerminationEventSchema,
  waitTerminationReasonSchema,
} from './wait-termination.js';
export * from './watcher.js';
export * from './watcher-panel.js';
export * from './watcher-routing.js';
export * from './watcher-sealing.js';
export type {
  CheckStatus,
  ResumeCapsule,
  SopChecks,
  SopStage,
  UpdateWorkflowSopInput,
  WorkflowSop,
} from './workflow-sop.js';
