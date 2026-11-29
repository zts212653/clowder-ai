---
cell_id: memory
mcp_admission_status: accepted
mcp_admission_ref: "architecture-cell:memory"
mcp_admission_claims:
  - ref: "architecture-cell:memory"
    toolName: cat_cafe_propose_event_memory_correction
    resourceFamily: identity-proposal
    boundaryKind: resource-entry
    decision: accepted
title: Memory / Evidence
summary: Evidence indexing、retrieval、scanner selection、bootstrap、library memory，以及带 append-only content-free owner outcome refs 的 execution-time cue orchestration。
canonical_features: [F102, F152, F209, F221, F227, F231, F255, F260, F263, F271, F276, F282, F287, F321, F332]
code_anchors:
  - packages/api/src/utils/memory-paths.ts
  - packages/api/src/domains/memory/read-usage/MemoryDirectReadEvidence.ts
  - packages/api/src/domains/memory/read-usage/MemoryReadUsageReader.ts
  - packages/api/src/routes/event-memory-read-usage.ts
  - packages/api/src/routes/memory-direct-read-response.ts
  - packages/api/src/domains/memory/matters/MatterMemoryService.ts
  - packages/api/src/domains/memory/matters/MatterMemoryStore.ts
  - packages/api/src/routes/memory-matter-routes.ts
  - packages/mcp-server/src/tools/matter-memory-tools.ts
  - packages/api/src/domains/memory/MessageSearchAnswerPublicationService.ts
  - packages/api/src/domains/memory/MessageSearchAnswerPublicationStore.ts
  - packages/api/src/routes/callback-message-search-answer-routes.ts
  - packages/api/src/routes/message-search-answer-route.ts
  - packages/mcp-server/src/tools/message-search-answer-tool.ts
  - packages/api/src/domains/memory/MessageSearchService.ts
  - packages/api/src/domains/memory/LunaCurationClient.ts
  - packages/api/src/domains/memory/curation/ThreadOverviewRepository.ts
  - packages/api/src/domains/memory/curation/ThreadOverviewBackfill.ts
  - packages/api/src/domains/memory/summary-pending-input.ts
  - packages/api/src/domains/memory/cue/sources/ThreadOverviewMemoryCueSource.ts
  - packages/api/src/domains/memory/owner/OwnerMemoryActionCoordinator.ts
  - packages/api/src/domains/memory/owner/OwnerMemoryActionReceiptStore.ts
  - packages/api/src/domains/memory/EventMemoryStore.ts
  - packages/api/src/domains/memory/event/EventMemoryLifecycleService.ts
  - packages/api/src/domains/memory/event/EventMemoryCorrectionProposalStore.ts
  - packages/api/src/domains/memory/entity/EntityMemoryLifecycleStore.ts
  - packages/api/src/domains/memory/entity/EntityMemoryLifecycleService.ts
  - packages/api/src/domains/memory/profile/ProfileMemoryLifecycleStore.ts
  - packages/api/src/domains/memory/profile/ProfileMemoryLifecycleService.ts
  - packages/api/src/domains/memory/taste/TasteMemoryLifecycleService.ts
  - packages/api/src/domains/memory/taste/TasteMemoryLifecycleStore.ts
  - packages/api/src/domains/memory/taste/TasteMemoryProjectionWriter.ts
  - packages/api/src/domains/memory/taste/taste-source-paths.ts
  - packages/api/src/domains/taste/services/GitTastePublisher.ts
  - packages/api/src/domains/taste/services/writeVignette.ts
  - packages/api/src/routes/taste-browse-reader.ts
  - packages/api/src/domains/memory/taste/TasteTakeawayCandidateImporter.ts
  - packages/api/src/domains/cats/services/profile/ProfileRepository.ts
  - packages/api/src/domains/cats/services/profile/writeProfileUpdate.ts
  - packages/api/src/routes/owner-memory-browser-auth.ts
  - packages/api/src/routes/entity-memory-owner.ts
  - packages/api/src/routes/profile-memory-owner.ts
  - packages/api/src/routes/event-memory-correction-decision-routes.ts
  - packages/shared/src/types/memory-owner-lifecycle.ts
  - packages/api/src/domains/memory/interfaces.ts
  - packages/api/src/domains/memory/IndexBuilder.ts
  - packages/api/src/domains/memory/SqliteEvidenceStore.ts
  - packages/api/src/domains/memory/EntityRegistry.ts
  - packages/api/src/domains/memory/MemoryProcess.ts
  - packages/api/src/domains/memory/open-evidence-database.ts
  - packages/api/src/domains/memory/checkpoint-memory-database.ts
  - packages/api/src/domains/memory/projection-checkpoints.ts
  - packages/api/src/domains/memory/publish-entity-mentions.ts
  - packages/api/src/domains/memory/entity-mention-generation-fence.ts
  - packages/api/src/domains/memory/entity-mention-projection-schema.ts
  - packages/api/src/domains/memory/entity-registry-mutation.ts
  - packages/api/src/domains/memory/entity-conflict-resolution.ts
  - packages/api/src/domains/memory/entity-conflict-mutation.ts
  - packages/api/src/domains/memory/CatCafeScanner.ts
  - packages/shared/src/scanner-discovery-pure.ts
  - packages/api/src/domains/memory/GenericRepoScanner.ts
  - packages/api/src/domains/memory/ExpeditionBootstrapService.ts
  - packages/api/src/domains/memory/KnowledgeResolver.ts
  - packages/api/src/domains/memory/PerspectivePlanLoader.ts
  - packages/api/src/domains/memory/PerspectiveRunner.ts
  - packages/api/src/domains/memory/reflection-extractor.ts
  - packages/api/src/domains/memory/pull-only-ranking.ts
  - packages/api/src/domains/memory/MemoryReflectionStore.ts
  - packages/api/src/domains/memory/SessionReflectionProducer.ts
  - packages/api/src/domains/memory/DailyContextReflectionProducer.ts
  - packages/api/src/domains/memory/DailyContextReflectionTaskSpec.ts
  - packages/api/src/routes/perspectives.ts
  - packages/mcp-server/src/tools/perspective-tools.ts
  - packages/api/src/domains/auto-dream/AutoDreamStore.ts
  - packages/api/src/domains/auto-dream/DiaryEvidenceProjector.ts
  - packages/api/src/domains/auto-dream/AutoDreamServices.ts
  - packages/api/src/domains/auto-dream/private-seed-contract.ts
  - packages/api/src/domains/auto-dream/private-seed-operations.ts
  - packages/api/src/routes/auto-dream.ts
  - packages/api/src/routes/callback-auto-dream-routes.ts
  - packages/mcp-server/src/tools/auto-dream-tools.ts
  - packages/api/src/domains/memory/f263-lifecycle-types.ts
  - packages/api/src/domains/memory/LifecycleTraceStore.ts
  - packages/api/src/domains/memory/f263-lifecycle-collector.ts
  - packages/api/src/domains/memory/ProactiveMemoryCandidateDetector.ts
  - packages/api/src/domains/memory/ProactiveMemoryNudgeService.ts
  - packages/api/src/domains/memory/ProactiveMemoryOpportunityEvaluator.ts
  - packages/api/src/domains/memory/proactive-memory-cold-start-contract.ts
  - packages/api/src/domains/memory/proactive-memory-opportunity-ref.ts
  - packages/api/src/domains/memory/people/PersonMemorySourceBundleResolver.ts
  - packages/api/src/domains/memory/people/PersonMemoryInformedEvidence.ts
  - packages/api/src/domains/memory/people/person-memory-provenance.ts
  - packages/api/src/domains/memory/people/person-memory-proposal-forget.ts
  - packages/api/src/domains/memory/people/AsrPersonMemoryContractTrial.ts
  - packages/api/src/domains/memory/people/AsrPersonMemoryOpportunityPromptService.ts
  - packages/shared/src/types/memory-write-opportunity.ts
  - packages/mcp-server/src/tools/person-memory-lifecycle-tools.ts
  - packages/api/src/routes/person-memory-proposal-preflight.ts
  - packages/api/src/scripts/f282-proactive-memory-phase-d-replay.ts
  - packages/mcp-server/src/tools/proactive-memory-opportunity-tool.ts
  - cat-cafe-skills/proactive-memory-judgment/SKILL.md
  - packages/shared/src/types/memory-cue.ts
  - packages/api/src/domains/memory/cue/RecallOpportunityCatalog.ts
  - packages/api/src/domains/memory/cue/ExplicitApprovedTasteTriggerCatalog.ts
  - packages/api/src/domains/memory/cue/MemoryCuePlaneService.ts
  - packages/api/src/domains/memory/cue/MemoryCueResolverRegistry.ts
  - packages/api/src/domains/memory/cue/MemoryCueInvocationPromptService.ts
  - packages/api/src/domains/memory/cue/MemoryCueEpisodeStore.ts
  - packages/api/src/domains/memory/cue/project-invocation-cues.ts
  - packages/api/src/domains/memory/cue/MemoryCueSourceSummaryReader.ts
  - packages/api/src/domains/memory/taste/TasteObservatoryReader.ts
  - packages/api/src/domains/memory/cue/MemoryCueDrillHandleService.ts
  - packages/api/src/domains/memory/cue/MemoryCueSourceReader.ts
  - packages/api/src/domains/memory/cue/MemoryCueTrustedConnector.ts
  - packages/api/src/domains/memory/cue/createMemoryCueRuntime.ts
  - packages/api/src/routes/callback-memory-cue-routes.ts
  - packages/api/src/routes/memory-cue-invocation-read.ts
  - packages/api/src/routes/memory-cue-source-summary.ts
  - packages/api/src/routes/taste-observatory.ts
  - packages/mcp-server/src/tools/memory-cue-tools.ts
doc_anchors:
  - docs/architecture/f332-matter-memory-contract.md
  - docs/architecture/f322-message-search-answer-contract.md
  - feature-specs/2026-10-08-f321-luna-thread-recall.md
  - docs/decisions/020-f102-memory-system-architecture.md
  - docs/features/F102-memory-adapter-refactor.md
  - docs/features/F152-expedition-memory.md
  - docs/features/F209-evidence-recall-optimization.md
  - docs/features/F211-cross-runtime-session-transparency.md
  - docs/features/F255-auto-dream.md
  - docs/features/F260-write-side-autopsy-entity-deref.md
  - docs/features/F271-pragmatic-memory-reflection.md
  - docs/features/F276-people-relationship-memory.md
  - docs/features/F282-proactive-memory-pipeline.md
  - docs/eval/f282-phase-d-cold-start-opportunity.md
  - project-evidence/F282/phase-d/README.md
  - feature-specs/2026-07-18-f260-entity-conflict-resolution.md
  - project-evidence/2026-10-03-memory-liveness/README.md
  - docs/features/F263-memory-lifecycle-repair-and-metrics.md
  - docs/features/F287-memory-cue-plane.md
  - docs/features/F321-memory-sky-experience-loop.md
  - docs/architecture/memory-cue-source-map.md
  - docs/features/evidence/F287/README.md
  - docs/eval/memory-cue-person-v1.md
  - docs/eval/memory-cue-operational-precedent-v1.md
  - docs/eval/memory-cue-taste-v1.md
  - feature-discussions/2026-08-02-f287-close-gate/close-gate-report.md
static_scan_hints: [IEvidenceStore, IIndexBuilder, RepoScanner, EvidenceStore, IndexBuilder, Scanner, Memory, passage_vectors, entity_id, entity conflict, EntityRegistry, EntityConflictContext, Perspective, searchEvidence, search_evidence, AutoDreamStore, DreamDiaryEntry, SleepPosture, PrivateCue, OwnedSeed, F255PendingCueSink, DiaryEvidenceProjector, world:diary, LifecycleTraceStore, lifecycle_traces, VerificationEvent, ThreeAxisSnapshot, MemoryReflectionStore, SessionReflectionProducer, DailyContextReflectionProducer, DailyContextReflectionTaskSpec, reflection_outputs, pull_only, applyPullOnlyDownrank, ProactiveMemoryOpportunityEvaluator, ProactiveMemoryColdStartConfig, proactive-memory-judgment, opportunityRef, RecallOpportunityCatalog, MemoryCuePlaneService, MemoryCueResolverRegistry, MemoryCueInvocationPromptService, MemoryCueEpisodeStore, MemoryCueDrillHandleService, MemoryCueSourceReader, memory_cue_events]
cited_by:
  - {feature: F332, date: 2026-11-02, delta: "2c adds canonical matter/source/retry/forget tables inside the existing memory database; one current-permission projection serves callbacks, owner pages, opening directories and F287 explicit-read receipts"}
  - {feature: F322, date: 2026-10-26, delta: "memory owns one TTL=0 bounded answer publication; original completed R or explicit message owns its Host-only binding, with no parallel search/index/queue"}
  - {feature: F322, date: 2026-10-22, delta: "query eligibility is a bounded native read-only consumer of canonical readable message bodies; publication rechecks authority and revision, while recall, source stores, sorting and memory curation ownership stay in existing lanes"}
  - {feature: F321, date: 2026-10-08, delta: "F102 source-thread overviews and durable native session/cursor metadata; catalog v6 first-owner-message resolver and F296 bounded T2 historical clue; message/source/Task authority remains in existing lanes"}
  - {feature: F321, date: 2026-10-07, delta: "Phase A adds browser-owner adapters to original lane services, durable request receipts and Event correction approval; memory source owners remain separate and F287 cue episodes stay content-free"}
  - {feature: F322, date: 2026-10-02, delta: "message-unit query consumes existing passage indexing and canonical message/thread visibility; HTTP, MCP and concierge share one stateless projection without a new index or source store"}
  - {feature: F191, date: 2026-05-07, delta: new cell}
  - {feature: F209, date: 2026-05-22, delta: "passage-level semantic recall, entity registry as retrieval anchors, typed evidence drill-down readers, and Perspective query-plan surface"}
  - {feature: F211, date: 2026-05-24, delta: "boundary note — F211 produces runtime session transcript/digest evidence; memory consumes and retrieves that evidence without owning runtime binding"}
  - {feature: F211, date: 2026-05-25, delta: "Phase B keeps external runtime registration/list/read in identity-session; memory remains a consumer after transcript/digest materialization"}
  - {feature: F193, date: 2026-06-03, delta: "Phase E adds read-side cross-post affordance hints to search_evidence and list_recent result envelopes"}
  - {feature: F243, date: 2026-06-30, delta: "Phase B-0 extracts CatCafeScanner docs discovery into a shared pure function for profile scope resolution"}
  - {feature: F255, date: 2026-07-17, delta: "Phase A adds an owner-scoped diary and sleep-posture product store plus a rebuildable private world:diary evidence projection"}
  - {feature: F260, date: 2026-07-19, delta: "entity proposal conflicts become fingerprinted, atomic registry decisions with append-only revisions instead of a terminal 409"}
  - {feature: F263, date: 2026-07-20, delta: "Phase C adds append-only lifecycle trace substrate (storable:false/indexable:false shadow table), verification events schema, unmet demand three-state bucketing, and three-axis dashboard in RecallLedger"}
  - {feature: F272, date: 2026-07-22, delta: "Phase A adds F255-owned private cue and owned-seed tables plus a receipt-only F255PendingCueSink; F272 consumes them without creating a second private-memory truth"}
  - {feature: F271, date: 2026-07-20, delta: "session-close and F139 daily typed-delta producers, owner-day supply ledger, exact source anchors, and pull-only public candidates; downstream lane truth remains with each lane owner"}
  - {feature: F276, date: 2026-07-25, delta: "new private-person-relationship subcell proposal — per-user third-party person claims, first-class You↔person relationships, append-only interaction truth, and bounded authorized relationship cards; physical substrate remains open until Design Gate census"}
  - {feature: F276, date: 2026-07-27, delta: "identity-root amendment — F260 workspace person Entity remains the single shared identity root; F276 materializes only an owner-private extension with server-derived one-way linkage, owner/entity reverse uniqueness, convergent recall, and private-only forget"}
  - {feature: F276, date: 2026-08-15, delta: "ASR contract trial consumes signal-intake mechanical observations through a shared WriteOpportunity contract; memory owns disposition, deferred lineage, destination outcome, and fail-closed invalidation"}
  - {feature: F281, date: 2026-07-30, delta: "F276 exact-proposal lifecycle closes the pure-unbound terminal deletion gap without inventing a hidden person identity; person-bound proposals continue to require whole-person forget"}
  - {feature: F282, date: 2026-07-30, delta: "lane-neutral cross-thread detection, typed server-resolved F276 source bundles, same-request preflight, informed source-to-field cards, and immutable complete-snapshot pending replacement"}
  - {feature: F282, date: 2026-07-30, delta: "versioned cold-start constraint vector, opaque invocation-derived opportunity refs, ToolEventLog proposal/abstention projection, proactive-memory judgment skill, and compact L0 wakeup"}
  - {feature: F287, date: 2026-08-01, delta: "execution-time memory cue ownership: closed typed opportunities, lane-specific resolvers, bounded cue projection, content-free consumption episodes, and canonical-source invalidation without a second MemoryStore"}
  - {feature: F287, date: 2026-08-02, delta: "Phase E closes the v1 catalog with owner-authenticated Person, operational-precedent, and Taste journeys; exact source coordinates, drill revalidation, content-free lifecycle evidence, per-family keep decisions, and explicit main/Alpha/production truth remain separated"}
  - {feature: F287, date: 2026-08-27, delta: "catalog v2 adds one closed direct-owner ELI5 opportunity bound to the exact approved F221 vignette; applied truth requires current-source drill plus same-invocation html_widget evidence, without adding a search lane or content store"}
  - {feature: F313, date: 2026-09-09, delta: "D7 makes a successful F287 applied/dismissed callback return a content-free OwnerTruthRefV1 to its existing append-only event; F278 may verify that ref but cannot copy cue payload or own memory lifecycle truth"}
  - {feature: F321, date: 2026-09-26, delta: "Phase A adds an owner-and-thread-checked read projection of existing content-free cue events by canonical parent or child invocation; cue writers and source-lane authority stay unchanged"}
  - {feature: F231, date: 2026-09-07, delta: "Phase E corpus anchor — ProfileMemoryCueSource adds profile:cat-cafe-profile://corpus/current opportunity with readCorpusSnapshot; memory-cue profileUri union widened to include corpus URI; corpus file falls inside existing domain:user-profile collection root (INV-9, owner-auth search_evidence reachable)"}
---

# Memory / Evidence

File-backed `SqliteEvidenceStore.initialize()` delegates schema preparation to the
existing `MemoryProcess` native writer queue before opening its parent connection.
`openEvidenceDatabase` shares the original migration and connection policy;
`:memory:` stays local, read children stay read-only, and entity projection
recovery/publication remains on the Store's original path. Cancellation waits for
the owned schema child to close, preventing a late parent open after Store close.
This moves blocking preparation, not memory authority, schema ownership or the
entity writer. Task229's private lock/state/retry checks cover this boundary.

## Named Alpha input and output admission

Architecture cell: memory; runtime-deployment retains the mandatory bootstrap and frozen instance tuple.
Map delta: source anchors for shared path checks and their existing Taste, collection and index consumers; no owner moves.
Why: startup and later operations must use the same source class and final paths before persisting an operation's status.

Canonical source: `packages/api/src/utils/named-alpha-path-policy.ts` derives knowledge-read and private-only roots from
the validated tuple. `taste-source-paths.ts` applies those classes before optional Taste enumeration/read, without
redirecting the canonical repository. Collection internal-archive/restore share their computed path plan. Library/MarkerQueue
remain lifecycle owners and preflight actual scanner/output paths before changing status.
Shared Taste Git publication belongs to the ordinary owner runtime. Named instances consume shared Taste read-only and
refuse at the publisher entry before checkout allocation, hooks, tools or object-store work; instance-private database and file persistence
remain admitted. The production repository is fixed by API assembly, with no private Git destination parameter.
Consumer evidence: `rg -n 'assertNamedAlpha|resolveCollectionArchivePaths|validateSources|admittedTasteSourcePath|Named Alpha shared Taste' packages/api/src`.
Claim guard: `named-alpha-{library-runtime,scan-refresh,materialization,taste-runtime,taste-owner}.test.ts` refuses
unadmitted paths before side effects while retaining ordinary/public and admitted private controls.
`taste-publication-boundary.test.ts` protects owner-only scratch permissions, ordinary runtime-only publication and
named shared-publication refusal with real hooks/tools/shared-object counterexamples and producer rollback.

## F321 owner lifecycle consumers

Architecture cell: memory, with the original Profile repository and proposal writer retained.
Map delta: new browser owner read/action adapters and lane lifecycle services. `OwnerMemoryActionCoordinator`
coordinates exact owner/lane/target/request receipts; it is not a replacement memory authority or a universal M3 writer.
Why: the owner page must inspect, correct, retire or forget the same memory used by existing readers.

Canonical source: Event uses `EventMemoryStore`; Entity uses the original registry/evidence database;
Profile uses the original `ProfileRepository` targets and shares `profileUpdateLock` with proposal approvals.
Taste retains the original repository/F221 proposal store and disposable Git publisher; integrated V62 stores lifecycle,
candidate and exact request evidence. Confirming an older takeaway requires both source and candidate revisions.
Person continues `people/OwnerMemoryActionService`. Browser writes require session, allowed Origin/Referer and CSRF;
callback, agent-key and self-reported owner credentials do not substitute for that adapter.
Event cat corrections publish through the existing Approval Hub with server-bound original source coordinates.
The MCP admission records the existing F321 Phase A Event correction entry landed in #5227:
`cat_cafe_propose_event_memory_correction` binds the exact Event ID, revision and original source to a pending
owner decision in `identity-proposal`; `EventMemoryLifecycleService` remains the canonical writer.

Consumer evidence: `rg -n 'new (ProfileMemory|EntityMemory|EventMemory|OwnerMemory)|profileMemoryOwnerRoutes|entityMemoryOwnerRoutes|eventsRoutes' packages/api/src/index.ts`.
Claim guards: `event-correction-owner-auth.test.ts`, original owner-lifecycle route tests, exact recovery-boundary tests,
`owner-lifecycle-durable-redis.test.ts` and `MemoryEventCorrections.test.tsx` reject forged authority, stale revision,
unconfirmed results and a second mutation on retry. Frozen historical writes and reopen reconciliation are guarded by
`event-legacy-forget-replay.test.ts`; `event-forget-fence-concurrency.test.ts` uses two actual SQLite connections
to keep reconciliation and trigger replacement atomic. These executed boundaries do not establish arbitrary
old-binary rollback compatibility. Public publication retains a confirmed Git tree at `refs/cat-cafe/taste/published` in the shared object database,
without changing the main worktree or index. Readers and browse/observatory projections pin that approved tree;
private content retains the original safe file reader. Every database open atomically reconciles/reinstalls the
Taste lifecycle fence for evidence documents and passages, including old writers and stale scanner bytes.
`taste-published-canonical-and-reindex.test.js` exercises actual separated Git publication/read roots and reindexing.
Detailed outcomes live in
*(internal reference removed)*.

The dynamic `defineCanonicalTool` extractor yielded no target for the new correction declaration in the producer's
Convention Graph scan. Use an explicit census of `cat_cafe_propose_taste`,
`cat_cafe_propose_event_memory_correction`, their callback routes, original stores and Approval Hub adapters;
the empty extraction is not absence proof or automatic contract coverage. Browser correction cards share presentation
and uncertain-result recovery only; Event and Taste still use separate original endpoints and receipt validators.

## Canonical Owner

F321 AC-A2 direct Person/Event read observations remain in the existing Evidence SQLite owner.
The original authenticated read entry records content-free caller/source/version identities with a stable
request ID; an owner browser GET is not a cat read. The original Person/Event store still owns lifecycle
and current-version eligibility. Usage is a read-only, revision-checked projection over direct observations
and existing successful cue drills. Historical unrecorded reads stay unknown; these rows do not establish
adoption or grant mutation authority. The schema and behavioral boundaries are covered by
`f321-person-event-read-usage.test.js` and `f321-read-usage-evidence.test.js`.

F102 owns the memory system contract: `IIndexBuilder`, `IEvidenceStore`, indexing, retrieval modes, local SQLite evidence, and resolver boundaries.

F287 owns the execution-time cue projection boundary: a closed catalog admits server-bound typed
opportunities, lane-specific resolvers produce bounded cues or zero, and consumption/invalidation
episodes remain content-free. Person, Entity, Taste, Profile, operational evidence and project
knowledge keep their existing canonical owners; F287 may revalidate and project them but cannot
copy, correct, forget or restore their truth. The full source/consumer/lifecycle census is
`docs/architecture/memory-cue-source-map.md`.

F313 D7 adds no memory state. `MemoryCueEpisodeStore` remains the only append-only outcome truth and now supports an
exact primary-key read. A successful authenticated applied/dismissed callback returns only
`F287/memory-cue-consumption:<eventId>@<createdAt>`; the F287 Paw Feel owner adapter may reread and verify that event,
owner and time, but F278 stores only the ref and never receives the cue body or rationale.

F321 Luna keeps source-thread current overviews in F102, with commit-bound native session and resumable historical cursor metadata. The first-owner-message typed opportunity admits only the thread_overview resolver, whose clean librarian reads the whole readable directory and then complete chosen overviews. It remains historical T2 evidence; only the exact F296 clue policy may carry its bounded body. MemoryCueEpisodeStore records actual presentation/drill/application; current work truth must be reread from Task/PR.

F321 input accounting consumes MessageStore's canonical visibilitySeq order. Append/publication/terminal notifications only invalidate derived pending hints; bounded reconciliation uses watermark and input-revision CAS on the existing writer queue. Frozen backfill frontiers and live watermarks use canonical v2 coordinates, while fact provenance retains raw source IDs. MessageStore remains the publication authority; no parallel timeline or accounting source is created.

F321 A1b reads that same ledger by authenticated owner, resolver family and source anchor. The
source summary counts consumption events and projects the latest presentation's thread and outcome;
it does not create a second memory authority or expose source text.

F321 A1c projects approved Taste source paths into three separate owner-scoped observation channels:
exact-vignette cue episodes, dimension-level cue episodes, and F200 pull hits/opens whose invocation
ownership is still verifiable. It never attributes a dimension cue to an individual vignette.
Unverifiable F200 rows in owner-created threads contribute a separate unverified count; an unowned
row in the shared default thread is excluded because it may belong to another owner.

F152 extends that architecture by adding scanner strategies and bootstrap orchestration for non-Cat-Cafe repositories. New sources should extend the scanner/indexing contract instead of creating parallel stores.

F209 extends the evidence retrieval surface: passage-level semantic recall, entity registry / aliases as retrievable anchors, typed evidence drill-down readers, and Perspective live query plans. F209 `entity_id` is a memory/evidence doorway with provenance; it does not replace roster truth owned by `identity-agent` / F032.

F260 extends the entity registry write side. Conflict inspection is a viewer-scoped pure projection of a pending proposal plus current registry truth; private candidates are visible only to their owner and hidden collisions fail closed without returning candidate snapshots. Approved merge/replace/correction/transfer/polysemy decisions revalidate a fingerprint and atomically update `entity_registry` / `entity_aliases`, append `entity_revision_events`, and refresh `entity_mentions` in one outer transaction. `entity_aliases` already permits the same normalized surface on multiple entities, so explicit polysemy does not require a second relationship store.

F263 extends the observation substrate: `lifecycle_traces` is an append-only, shadow table (`storable:false / indexable:false`) that records harmful consumption events (stale-pointer, identity-misbinding), unmet demand traces (true-zero vs noise bucketing), verification events (target/claim/check/verdict), and attention cost signals. These traces feed the three-axis dashboard in `RecallLedger` but MUST NOT enter evidence search, ranking, or indexing — the table enforces this structurally via separate storage and append-only triggers. The collector hooks into `RecallEventCorrelator` output to classify zero-hit queries into four buckets and produce first verification events.

F211 is an upstream evidence source for Antigravity/runtime sessions. The runtime session binding, IDE-direct registration, hidden anchor threads, and runtime-session list/read APIs belong to `identity-session`; once F211 materializes transcript/digest files, Memory / Evidence can index and retrieve them through the normal evidence path.

F255 owns a private product source inside this cell: `AutoDreamStore` is canonical for immutable diary pages, Present Loop runs, and cat-authored sleep postures. `world:diary` is only an owner-private, rebuildable evidence projection; deleting or rebuilding that index must never delete or rewrite the product page. F139 continues to own schedule lifecycle—F255 merely consumes its template contract.

F272 Phase A extends that same F255 private product store with pending cues and cat-owned seeds. Producers may append a typed cue and receive only `{cueId}`; only the matching live Present Loop cat may adopt, rewrite, reject, or originate a seed. Cue claims, reasons, and seed claims are private product state, not searchable evidence or F263 trace bodies.

F271 extends the write side with session-close and F139-triggered daily reflection producers. The daily producer batches owner/cat sessions from the previous household day and reuses the same `reflection_outputs` ledger and adapters; F139 retains schedule lifecycle ownership. `reflection_outputs` is canonical only for F271 supply-budget claims, replay dedupe, source lineage, and adapter delivery state. Public outputs project into evidence as explicit `candidate` / `pull_only` rows; private desire cues remain an idempotent outbox item until the F255-owned typed cue port acknowledges them. F271 never owns downstream approved truth and cannot create an F255 `owned seed`.

F276 owns the `private-person-relationship` subcell. It owns owner-private third-party
person claim versions, You↔person relationship identity, append-only interaction truth, and
the bounded authorized relationship-card projection. F209/F260 workspace `person` entities are
the single shared identity root: when one unique active workspace Entity exists, F276 may only
materialize an owner-private extension with a server-derived one-way link. No Entity match permits
a private-only identity; ambiguity, resolver failure, or identity-path disagreement fails closed.
The private link and owner-scoped reverse index must not expose dossier existence to a workspace
reader. In v1, F276 identifiers, aliases, source refs, and payload MUST NOT project
into F227/F263/F200: F227 is only an explicit single-source teleport reader, while F263/F200
may receive non-linkable aggregate counters. Reopening cross-cell projection requires a new
privacy design and the target owner sign-off.
F276's logical owner boundary does not authorize a parallel database: its Phase 0 Design Gate
must first prove why existing user-data and memory contracts cannot carry the required
invariants.
Pure-unbound terminal proposal lineages remain F276-owned even though they have no person identity:
their proposal-scoped binding is created only with terminal disposition, and owner-authenticated
exact-`proposalId` forget purges candidate, suppression, producer disposition, and attached F281
receipt/index truth in one fenced lifecycle. Person-bound or mixed lineages fail closed on that
surface and continue to require whole-person forget.

F282 extends F276's producer boundary without creating a second memory truth. Cross-thread
candidate detection is a per-invocation, lane-neutral projection of the canonical owner message
timeline; only a hash-only delivery receipt is operationally durable. Person-memory proposal
evidence is resolved server-side into typed message, attachment, confirmed-transcript, or
allowlisted private-artifact sources. A proposal card remains in the authenticated invocation
thread while each source keeps its true owner-visible thread/message ref for drill; card origin and
evidence origin are distinct coordinates. Assertion bindings preserve epistemic role per selected
draft/field; `agent_inference`, source drift, cross-owner coordinates, connector laundering, and
relayed-quote event laundering fail before card publication. Pending and canonical typed provenance remain
owner-private and are purged with terminal candidates, redaction, or hard forget.
For an owner-authored outer message, ordinary body text and a quote attachment's `comment` are owner text;
the quote attachment's `text` remains attributed to its original source and cannot satisfy an owner-direct
assertion. Immediate proposal, deferred coordinate, confirmation, and revalidation paths share this split.
Once comment evidence is present, its source digest binds the complete quote attachment coordinate and the
outer body; any comment, quoted-text, source, selection, id, or block-position drift fails closed. Body-only
legacy messages retain their historical digest, while excerpts matching more than one owner segment are
rejected rather than assigned by precedence.
Before the first durable stage, the exact eventual card is checked for source/materializability,
informed-approval, and token-budget constraints; actionable failures preserve legacy top-level
errors while adding bounded machine-readable repair guidance. A pending correction is a complete
new snapshot: the corrected card must be anchored before the superseded candidate is atomically
withdrawn, and omitted items never carry over. Approval Hub projects per-source bounded excerpts,
target fields, epistemic roles, confirmation scope, and owner-safe drill refs without artifact
locators.
Phase D adds no opportunity store. Its versioned cold-start config and pure evaluator consume an
externally frozen, human-adjudicated exposure cohort plus bounded `ToolEventLog` events. Only
recognized result-merged F276 proposal or enum-only calibrated-abstention results become episodes;
unmatched, provisional, failed, contradictory, or older-than-seven-day traces cannot improve the
vector. Opaque opportunity refs are derived from invocation identity and contain no owner,
person, message, thread, source, or reasoning payload. The cat-side judgment funnel lives in
`proactive-memory-judgment`; compiled L0 carries only its compact wakeup. The evaluator exposes
separate coverage, false-positive/pollution, and Approval Hub burden constraints, never a total
score, acceptance KPI, cat ranking, automatic tuning, or prompt feedback loop.

## Use This When

- Adding a new evidence source, scanner, retrieval mode, index state, bootstrap path, or memory UI/API backed by evidence search.
- Changing `IEvidenceStore.search()`, index rebuild behavior, collection/library search, semantic rerank, or provenance handling.
- Adding external-project memory support, repository scanners, or cold-start memory bootstrap behavior.
- Adding or changing passage-level vectors, entity aliases / mentions used for retrieval, typed drill-down hints, or Perspective query-plan execution.
- Changing entity proposal conflict detection, surface ownership decisions, or registry revision semantics.
- Indexing or retrieving materialized session transcripts/digests emitted by external runtime session registration.
- Adding or changing F255 diary pages, sleep-posture continuity, Present Loop observability, private diary projection, or diary drill-down reads.
- Changing F271 session-close/daily typed-delta extraction, reflection supply budgets, source anchors, pull-only visibility, or adapter delivery semantics.
- Adding or changing owner-private third-party person claims, You↔person relationship
  lifecycle, interaction truth, authorized relationship cards, or private/workspace entity
  linkage.
- Changing lane-neutral proactive candidate detection, typed person-memory source resolution,
  assertion-role ceilings, or canonical private provenance.
- Changing proactive-memory opportunity refs, calibrated abstention, cold-start constraints,
  ToolEventLog episode projection, or the judgment-skill/L0 wakeup boundary.
- Adding or changing a typed execution-time recall opportunity, cue family, resolver admission,
  prompt projection, opaque drill handle, consumption outcome, or source invalidation path.

## Extend By

- F322 message queries use `MessageSearchService` over existing `IEvidenceStore` message passages. `IndexBuilder` remains the writer; canonical message/thread owners and recall suppression decide current readability before indexed text becomes a result. The shared DTO carries source coordinates and honest bounded/unknown coverage, not navigation or rich-card authority.
- Implement or extend a scanner strategy such as `RepoScanner`, `CatCafeScanner`, or `GenericRepoScanner`.
- Keep storage changes behind `IEvidenceStore` and indexing changes behind `IIndexBuilder` / `IndexBuilder`.
- Add provenance and resolver behavior as structured fields rather than splitting evidence into a new store family.
- Use `KnowledgeResolver` / collection abstractions for cross-project or library search instead of bypassing evidence search.
- Treat entity registry records as evidence anchors with provenance and scope controls, not as an authority for who a cat is.
- Route every approved entity conflict mutation, revision write, and mention refresh through one registry transaction; treat a stale fingerprint, invalid canonical replacement, revision failure, or refresh failure as a zero-side-effect rejection.
- Keep corpus-sized SQLite reads and scanner computation in bounded child processes; propagate HTTP deadlines and disconnects through every lexical, semantic, coverage and expansion subquery. Native SQLite cancellation requires terminating the process, without a synchronous fallback on the API loop. Child failure diagnostics retain at most 8 KiB of request-framed stderr; late bytes from an earlier request cannot appear in a later failure.
- Compile entity mentions from a revision-fenced WAL snapshot into private staging. The evidence writer queue copies bounded batches, then atomically publishes registry truth, its revision event and generation heads. The current mention view exposes only published generations; per-document and per-entity heads share one monotonic sequence. Publication reserves the SQLite writer before reading fences, rejects any newer overlapping document/entity head, and advances heads monotonically; garbage collection excludes all in-flight staging generations. A rejected publisher rolls back its source mutation and returns a retryable conflict. Preserve older `INSERT OR IGNORE` / `DELETE` consumers through compatibility triggers, and recover interrupted projection cleanup and pending document publications on startup.
- Keep long projection computation outside the live SQLite writer lock: scheduler ledgers and recall telemetry share that database and still perform synchronous writes. Corpus rebuilds yield between document / message units instead of making one corpus-sized native transaction.
- Projection batches also own their WAL checkpoint cost: a connection-scoped lease temporarily disables automatic checkpoints and awaits PASSIVE maintenance in the existing projection process. The maintenance job opens only an existing main database, without migrations or a writer transaction. Observe actual frame progress at batch boundaries, apply finite backpressure when readers prevent reclamation, and restore the exact prior connection setting. Maintenance failure cannot revoke published registry/head truth; retain the generation recovery receipt for deferred cleanup. Concurrent checkpoints require a SQLite build containing the WAL-reset fix. This removes bulk checkpoint work from incidental ledger commits, not the physical I/O latency of every individual write.
- Document, message and transcript indexing batches use `SqliteEvidenceStore.runCheckpointedBatch` under the same writer queue and checkpoint lease. Each file-backed batch awaits PASSIVE maintenance before restoring the connection policy and releasing its queue slot; the next indexing batch yields through that queue. A pinned reader can stop indexing with retryable backpressure after a committed batch, so callers retain that progress and may retry after the reader releases. Markdown source hashes become complete in the passage replacement transaction; message retries consume the existing durable pending-mention marker; failed dirty flushes restore unfinished thread IDs without clearing concurrent marks. The in-memory path stays local. This preserves passage transactions and sync settings while keeping bulk checkpoint I/O off the API thread; it does not bound every WAL write, header sync or OS scheduling delay.
- Treat F211 runtime session output as evidence after transcript/digest materialization; do not reach back into live runtime binding state, external runtime registration, or agent-key auth from memory indexing code.
- Keep F255 diary product writes invocation-authenticated and owner-scoped; project them into `world:diary` after product commit, with startup reconciliation for repair.
- Keep F255 cue ingestion receipt-only and cat seed decisions invocation-authenticated; expose bounded private context only to the matching Present Loop wake.
- Keep F271 writes source-anchored and idempotent. Treat `reflection_outputs` as a producer ledger/outbox, project public candidates with `pull_only`, and hand private cue ownership to F255 only through its canonical typed port.
- Keep F276 canonical truth owner-scoped and outside workspace/global evidence. Treat a uniquely
  resolved active workspace person Entity as the shared identity root and F276 as an owner-private
  extension; allow private-only identity only when no Entity matches. Project only authorized
  bounded cards, forbid person-addressable
  cross-cell telemetry, and make hard forget purge canonical payload plus every derived private
  surface. Keep in-turn detection ephemeral; only a successfully presented owner-private proposal
  may persist as pending approval state, and only deterministically authorized claims may enter
  canonical truth or recall. Pending/rejected proposals must never hydrate context. Keep
  detect/proposal telemetry aggregate-only even inside the owning cell: no person-linkable
  identifiers, source refs, raw values, or hashes. Enforce owner/entity reverse uniqueness and
  require private-alias / Entity-alias recall paths to converge; never silently link a legacy
  private row by display name.
- Keep F282 source inputs as untrusted locators. Re-resolve owner/authorship, the actual source
  thread, visibility, connector absence, lifecycle state, and digest before stage and before
  publication; project only selected draft provenance into
  canonical truth, and keep `sourceRefs` as a compatibility coordinate rather than authority.
  Preflight the exact card before durable stage; treat pending correction as immutable
  complete-snapshot replacement, never as in-place mutation or a synthetic correction event.
- Keep F282 opportunity evaluation exposure-first and content-free. Freeze the external
  adjudicated cohort before reading tool traces; derive the same opaque ref from invocation
  identity on both sides; treat no recognized result as `uninformed_silence`; preserve raw vector
  dimensions and explicit sample floors. Config, rubric, selector, tool, skill, or F276 contract
  changes require a new cohort revision.
- Extend F287 only through a versioned `(producer, kind)` catalog pair and an existing canonical
  source reader. Keep server-owned scope binding, strict payload admission, zero-cue as a normal
  result, per-family budgets, invocation dedupe, source revision revalidation, and append-only
  content-free episodes. New source truth or write-side correction belongs to the source lane.

## Shared Touchpoints

- `signal-intake` owns admitted meeting truth, mechanical ASR scene construction, and binding to an
  exact live owner message. `memory` consumes only the shared typed WriteOpportunity, owns its
  disposition/defer/destination lifecycle, and never lets the producer decide intent, importance,
  transcript truth, or canonical person-memory truth.

## Do NOT Unify With

- Do not turn session transcript storage, invocation logs, or chat history into evidence store APIs just because they are searchable.
- Do not create a second `EvidenceStore`, `MemoryStore`, or bootstrap database for a new feature without explaining why F102/F152 contracts cannot express it.
- Do not mix private project data into global/library memory. Global methods can receive distilled methodology, not raw project content.
- Do not treat callback auth/session credentials as memory; those belong to `callback-auth` and `identity-session`.
- Do not let F209 `entity_id` / aliases override `cat-config.json`, roster, model, role, or reviewer eligibility truth.
- Do not resolve an entity surface collision by route-level SQL, silently stealing aliases, or turning the fail-closed 409 into a permanent product dead end.
- Do not let evidence indexing decide which Antigravity cascade/conversation is active. Active runtime binding and identity history belong to `identity-session`.
- Do not materialize F255 diary products into Git-backed docs, make evidence rows canonical, or let an agent-key/system summary author a diary or sleep posture.
- Do not index private cue reasons or seed claims, and do not let a cue producer return or imply an owned seed.
- Do not turn F271 into a daily-summary store, expose private desire cues through project search, inject candidates into bootstrap/nudge/proactive push, or let a reflection adapter mint an `owned seed`.
- Do not turn F231 primers into a third-party contact database, treat F260 alias registration as
  dossier authorization, push whole person dossiers into context, or let agent inference occupy
  a reported-fact slot.
- Do not create an unlinked F276 person when one unique active workspace person Entity already
  resolves, leak the private reverse index into F260, or let hard forget delete the shared Entity.
- Do not let caller-supplied owner IDs, digests, arbitrary paths, transcript-accuracy
  confirmations, third-party quotes, or agent inference become event truth.
- Do not use free-text intent, connector prose, caller-supplied scope, a process-global envelope
  cache, or whole-library search as an F287 opportunity. Do not persist cue prose, ranking scores,
  or canonical source payloads in `memory_cue_events`, and do not let cue tools mutate source
  lanes.

## Static Scan Hints

Watch for new or renamed `Store`, `EvidenceStore`, `MemoryStore`, `IndexBuilder`, `Scanner`, `RepoScanner`, `BootstrapService`, `Resolver`, `searchEvidence`, `search_evidence`, `passage_vectors`, `entity_id`, `entity registry`, `message window`, `Perspective`, `AutoDreamStore`, `DreamDiaryEntry`, `SleepPosture`, `DiaryEvidenceProjector`, `world:diary`, `MemoryReflectionStore`, `SessionReflectionProducer`, `reflection_outputs`, `pull_only`, `applyPullOnlyDownrank`, `PersonMemorySourceBundleResolver`, `PersonMemoryInformedEvidence`, `PersonMemoryProposalPreflight`, `ProactiveMemoryOpportunityEvaluator`, `ProactiveMemoryColdStartConfig`, `proactive-memory-judgment`, `opportunityRef`, `typedProvenance`, `assertionBindings`, `RecallOpportunityCatalog`, `MemoryCuePlaneService`, `MemoryCueEpisodeStore`, `MemoryCueDrillHandleService`, and `memory_cue_events` code.
