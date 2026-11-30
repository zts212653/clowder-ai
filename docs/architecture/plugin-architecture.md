# Plugin Architecture

Clowder AI's core keeps what makes a cat a cat — identity, memory, session truth, and a sense of discretion. **Plugins give those cats bodies that can leave the web page**: a front-end companion, a desktop probe, a voice pack, an IM connector. The core (the soul) and a plugin (the body) meet through a single, versioned **plugin contract**.

## Two repositories, one contract

Plugin *management* and plugin *implementation* live in separate repositories, connected by the contract:

| Repository | Owns |
|---|---|
| **`clowder-ai`** (core) | Plugin discovery and install, the management UI, authorization, the **Host Broker** that runs plugins, orchestration, audit, and core thread/message/task data. |
| **`clowder-ai-plugins`** | The plugin **contract**, the plugin-side **SDK** and standalone runtime, scaffolding, official plugins, plugin-owned business data and conformance fixtures. |

The plugin repository implements and publishes packages; Host installs and integrates them. Supported sources are the reviewed official repository and repositories managed by a user’s own team. The SDK defines the bidirectional public interface. Host automatically registers an enabled plugin’s declared MCP and routes its calls using the existing plugin token and invocation context. It does not maintain a second per-plugin SDK API permission list. Inventory persists packages and instances only. Historical API grant fields are ignored on snapshot input; only the legacy SDK hello response projects its two required wire fields from the original manifest. Internal sessions, runtime leases and API admission do not carry grant state.

## The contract

`@clowder-ai/plugin-contract` is the machine-readable source of truth both sides consume — JSON Schema, generated types, operation metadata, and conformance fixtures. It defines three things:

- **The input envelope** — every input a plugin receives is described on two axes: its **origin** (where it came from) and its **epistemic status** (how settled or trusted that information is).
- **Ordinary operations and results** — messages, task data, actions, delivery receipts and byte streams.
- **The manifest and capability types** — the resources and operations a plugin integrates.

Host and plugins consume the same versioned contract. Package validation and conformance checks verify package declarations and operation shapes.

## The SDK

`@clowder-ai/plugin-sdk` provides plugin authors with the Host-bound client, module lifecycle hooks, action handlers, delivery and byte streams. The plugin repository’s `docs/plugin-development.md` is the canonical three-part public interface baseline. Signal schemas describe manifest metadata; they do not provide a runtime event bus. The standalone stdio carrier and its handshake/framing are transport implementation details, not additional author interfaces.

## What a plugin owns

A plugin declares its resources in a manifest (`plugins/<plugin-id>/plugin.yaml` for repository-local plugins). Resource types include:

- **Skill** — an on-demand prompt package (a workflow or checklist an agent loads when the task calls for it).
- **MCP** — a tool surface exposed to agents through the Model Context Protocol.
- **Limb** — a control-plane capability for a physical or external body (a device action, observation, or readiness signal).
- **Schedule** — a recurring task bound to a whitelisted factory (never an arbitrary script).

All resource types activate through **one shared activator** and are recorded with explicit plugin-ownership metadata, so enabling or disabling a plugin only ever touches that plugin's own resources.

## Install and authorization lifecycle

1. **Discover** — the host finds a plugin (a validated repository-local folder, or a received external package) and reads its manifest.
2. **Validate** — manifest schema, directory identity, config keys, digest, and ownership boundaries are all checked *before* any activation control appears. Invalid or colliding plugins are rejected without touching anything else.
3. **Authorize** — installing and enabling a plugin is an explicit local-owner action in **Settings**. Write actions require local loopback plus request identity, and every enable/disable/config/test emits an audit event.
4. **Activate** — on enable, only that plugin's resources are activated; their status appears in the plugin and capability surfaces, clearly distinct from built-in capabilities.
5. **Rehydrate** — after a restart, only still-enabled, still-valid plugins come back; disabled or invalid ones stay inactive with a visible error state.

Secrets are stored through the Host credential boundary and read by the authorized plugin through `secrets.get`. Provider connections, refresh logic and any helper processes belong to the plugin; credentials never belong in git-tracked manifests.

## Business ownership

Plugins use ordinary messaging, threads, members, Tasks and private storage. Plugin notifications enter
the ordinary conversation queue and use the same routing and drain as user messages. Unavailable or
unrecognized mentions follow normal conversation fallback; a plugin does not preflight deployment state.

GitHub tracking produces normal messages. Review assignment and completion use ordinary mentions,
Tasks and local review returns; GitHub operations use `gh` and the declared tools. Feedback cards pass
explicit content to the plugin action and display its draft result. GitHub draft associations and
publication state belong to plugin storage, independently of persistent Host feedback records.

Collective owns its local HTTP listener, port configuration, client assets, authentication, origin checks
and OAuth callback. Host obtains its page URL through the declared action. Plugin lifecycle closes the
listener on stop; Host does not allocate a browser-service port or proxy internal plugin calls.

Host retains the local content, review, media and custody owners. Only the verified Collective module
receives a late-bound `collectiveArtifactOwner` proxy: execution, publication/recovery, custody transfer
and media reads keep their existing owner semantics. The package receives neither local stores nor
filesystem paths or session credentials. Each entry and authority callback checks the installation and
activation; an owner not yet composed reports `owner_unavailable` until a normal retry succeeds.

Retained-media listing and share preparation additionally require the exact authenticated declared HTTP
request. Local user identity comes from that Host context; the package revalidates its remote connection
constraint. General webhook forwarding preserves byte-stream backpressure, range headers and request
lifetime through response completion; disconnect or deactivation cancels the stream. The package owns
the connection, registration and remote stream orchestration.

Document publication uses the existing Host message/media read path. The plugin verifies the actual
response, trigger, invocation and bytes against its current Work/Task receipt, then derives the public
Service sidecar name. A sidecar name does not imply a same-named Host upload or grant arbitrary upload
access. Host does not sign plugin Work coordinates or maintain a parallel publication record. New Service file
DTOs and records exclude the original Host upload locator; it is used only inside the Connector for
verification and exact body-link replacement. Legacy accepted-result recovery is a separate protocol branch.

Repository-local resources and installed packages retain their respective loading mechanisms. Official
GitHub provider code lives in the plugin repository and consumes the same authorized public client.

## Official plugins

The plugins repo is home to the first official "bodies," each a real vertical built on the contract:

- **Feishu meeting intake** — publishes bounded meeting metadata plus an opaque source handle, with a durable outbox/cursor for reconnection recovery.
- **GitHub** — the CI, review, conflict, and repo-scan integration, migrated onto plugin-owned schedule resources.
- **Physical limb (StackChan)** — a physical body whose contract schema defines device actions, observations, readiness, and an independent device grant (deliberately excluding raw sensor media).

## What plugins never do

- **No arbitrary same-power scripts** — capabilities come only from declared, contract-defined resource types.
- **No bypassing the Host Broker** — a plugin reaches the core only through the contract's transport and authorization.
- **No taking over the core** — identity, memory, session truth, and core conversation data stay in `clowder-ai`; a plugin is a body, never the soul.

### Task data

The public Task API has four methods: `get(selector)`, `list(filter)`, `create(input, options?)`
and `update(id, patch, conditions?)`. A selector contains either `id` or `subjectKey`; list filters
combine `threadId` and `kind`. Creation rejects subject conflicts by default; explicit
`onConflict: 'update'` requires a subject key and uses the Host's atomic subject update.
For an admitted Work, repeated creation with `update` changes title/reason under the same admission;
its owner, thread, source and contract remain bound, and revisioned contract edits use `update`.
A patch changes ordinary fields or Work data, or contains only `wait`. The Host atomically checks
`expectedThreadId`, wait generation and Work revision where applicable. No read-then-write
sequence replaces these checks. Task data access does not schedule a cat or submit a review.


## Git marketplace sources

Settings → Plugins uses the repository settings control to add a Git URL and optional branch.
`PLUGIN_GIT_MARKETPLACE` can preconfigure a URL or a JSON array of URLs / `{url, branch}` entries.
The official npm catalog remains separate. Source removal stops discovery and removes that source’s reconstructible clone and cached catalog; it does not uninstall packages or remove plugin data.

Host uses the machine's Git credentials, reads tracked package metadata at a resolved commit, and
installs the selected `packages/<plugin>` directory through the existing directory admission path.
Paths must remain inside the clone. Opening Plugin Manager or requesting a refresh synchronizes sources;
ordinary detail polling does not repeatedly pull. A failed source retains its last usable catalog with
an error, without hiding other sources or installed plugins. Changed remote trees, including rewritten history, are cloned into staging and validated before replacing the usable cache. Refresh never replaces an installed copy.

Installed plugins expose an update only when a compatible candidate has a higher semantic version.
The ordinary Update action resolves and validates that candidate inside Host. Equal versions with a
different digest or source do not expose replacement controls. Installed provenance remains read-only;
the interface has no source/version selector. Explicit local-directory installation remains available
for development and can replace an instance while preserving its data and configuration.

## Local directory installation

Settings → 插件集成 → 从本地目录安装 accepts a built package directory on the Host computer.
Changing the path invalidates the prior selection until the directory loads successfully. Installation
creates an immutable copy and does not automatically enable it. The source checkout may change afterward
without changing that installed copy.

Package sources use their pnpm lock and physical runtime dependency closure. Admission verifies version,
importer/snapshot coordinates, supported protocols, peers, cycles and optional dependency visibility;
relocation must not make a source-absent optional dependency visible. Private snapshots use offline,
ignore-scripts packing semantics. Owner-local content is unverified source content: registry-shaped
lock metadata does not establish registry provenance or require a canonical tarball cache.
Catalog packages retain their own registry integrity validation.

One bounded, cancellable operation covers inspection, graph construction, sealing and packing. Source
members, metadata, resolution and lock are rechecked before publication; aggregate graph work and archive
size have explicit limits. Cancellation stops scheduling new work and awaits active filesystem operations
before cleanup. Validation failures precede inventory writes. Standalone directories without
package.json retain the existing bounded copy path. Git installation can prepare a source through its
existing declared build workflow; direct admission does not run source install/build scripts.

## Optional panel close callback

An opaque plugin panel can register `close.guard` with `value: true` through the existing
`clowder-plugin-ui/v1` bridge. Host acknowledges the request. X and Escape then keep the iframe
and its HTTP lifetime alive while sending `{channel, nonce, type: 'before-close'}` to that frame.
The plugin finishes its current work and persists editable data before requesting `close`.
On failure it sends `close.cancel` to enable another close attempt and shows the error inside its
own editor. Source-window and nonce checks also apply to these messages. Unregistered panels
keep their existing immediate close behavior. Plugin deactivation still invalidates the panel
immediately; this callback cannot extend an installation's authority.
Host waits 200ms before showing slow-save controls, while `close.cancel` offers recovery
immediately. Discard confirmation reuses `ConfirmDialog` inside the native panel dialog,
so it remains visible and usable when an embedding frame forbids native browser modals.
The Host toolbar reserves its own themed surface above the plugin instead of covering it.

## Verification boundaries

Exercise package admission and lifecycle against isolated data, including invalid archives, revoked
config refresh, stop/restart, failed replacement and retained data. Verify terminal message
publication for successful and failed member responses; processing placeholders are not deliveries.
For UI identity, exercise persisted message → history and reply projection → the common member avatar.
Only manifest presentation supplies plugin images/colors; old records without presentation use the
ordinary fallback and require no migration.

For package-owned browser pages, test the installed package's authentication, origin policy, assets,
restart and iframe appearance handshake. Host-only rendering checks do not establish those package
journeys. Run `pnpm --filter @cat-cafe/api test:collective-artifact` with the exact
`F202_CANDIDATE_MATRIX` to verify retained owners, real package routing, restart and recovery together.
This paired gate rejects missing archives, digest mismatches and skipped tests; ordinary Host checks
cannot replace it. Real-account acceptance and soak remain distinct from automated checks.

## RFC A draft — Host extension points and operation admission

Status: proposed for review under [#2119](https://github.com/zts212653/clowder-ai/issues/2119#issuecomment-7279545957). This section specifies the wave 1 contract candidate. The public baselines are [Host next@e96e183c](https://github.com/zts212653/clowder-ai/tree/e96e183c26ab2470c26d86cf9c72d9bfc784d7b6) and [Plugin main@7555c075](https://github.com/zts212653/clowder-ai-plugins/tree/7555c075e7c471a69237e9f4de596ed12cc8ac87). The Host document owns semantics. The paired change to [`@clowder-ai/plugin-contract`](https://github.com/zts212653/clowder-ai-plugins/tree/7555c075e7c471a69237e9f4de596ed12cc8ac87/packages/plugin-contract) will own schemas, generated types, operation metadata and conformance fixtures, with one negotiated contract version and package digest.

### Three extension layers

Reuse [F237/#859](https://github.com/zts212653/clowder-ai/pull/859), the existing [hook registry](../../packages/api/src/domains/prompt-hooks/HookRegistry.ts) and the [manifest parser](../../packages/api/src/domains/prompt-hooks/hook-manifest-parser.ts). Existing manifests keep their `session-init` and `per-turn` stage values. RFC A introduces `session.init` and `turn.init` as extension point names and uses the same registration path for typed contributions. The public baseline has 44 tracked `assets/prompt-hooks/**/hook.yaml` files. Compare the baseline manifests and stable projections of their IDs, ordering, governance, trace and assembled output with the candidate on identical inputs. Hash the canonical snapshots after excluding run IDs and other volatile metadata. New contributions are additive.

| Layer | Point and authoritative trigger | Input, result and failure |
|---|---|---|
| Message | `message.appended` after durable append from human, IM, plugin or Agent | Envelope includes schema version, event ID, opaque cursor, thread and message refs. Consumers read authorized content via a Host port. Dispatch is asynchronous. Replay resumes from the acknowledged cursor with at-least-once delivery and deduplication by event ID. Consumer stalls, failures and retries preserve committed messages, delivery and core enqueue. |
| Session and turn | `session.init` while computing static prompt | Read-only phase over a projected snapshot. Returns typed, ordered bounded prompt fragments with provenance. Canonical effective output contributes to the `prompt` fingerprint. Failure returns an empty contribution and emits structured diagnostics. |
| Session and turn | `session.mcp` while computing the tools configuration | Read-only phase. Returns structured MCP declarations authorized by Host. Canonical effective declarations contribute to the `tools` fingerprint. A transient failure contributes no new tools and is visible in diagnostics. |
| Session and turn | `session.prepare` just before actual launch or restart | Receives launch-scoped handles for allowed work, such as preparing a directory. Fingerprint evaluation never invokes this point or performs disk writes. Failure of required preparation aborts only that carrier launch with a reason. |
| Session and turn | `turn.init` before assembling each turn | Returns read-only prompt fragments from bounded, authorized queries. Aggregate wall-clock budget is **300 ms**, including dispatch. Host applies a finite encoded-size cap and stable order by existing hook order and contribution ID. Over-budget, late and invalid results are discarded with a diagnostic. |
| Session and turn | `turn.ended` after success, failure or cancellation is durable | Envelope carries event ID, `invocationId`, terminal outcome and terminal receipt ref. Consumers run asynchronously with deduplication. Failure cannot change the settled turn or displayed text. |
| Thread | `thread.context` and `thread.caps` on thread context/capability resolution | Context yields bounded plain text with source refs. Capabilities are the intersection of thread selection, active instance, user permission and current invocation policy. Read-only queries, with empty contribution on failure. A saved enable bit never overrides revocation. |

Read-only session hooks consume snapshots without disk I/O, network effects or writes. Host owns canonicalization and chooses existing `reuse`, `new-session` or `restart` behavior from the actual carrier's capabilities and fingerprint deltas. A prompt-only change and a tools change are distinct conformance cases. Fingerprints exclude secret material and temporary tokens. Measure bounds by real samples before freezing the schema, including per-point byte limits, session read deadlines and event replay retention. Report explicit replay gaps and recover from an authorized Host read with a fresh watermark. Cursor advancement requires successful handling by the bound consumer. Log IDs, timing and reason codes with user text and credentials excluded.

### One operation declaration

A Host module or plugin registers its operation with `registerOp`. The declaration is schema metadata plus an implementation binding. Plugin bindings run inside the existing admitted runtime. Registrations are scoped to the owning package and activation. The Host resolves the canonical operation name and exact version before dispatch. Duplicate name/version in the same namespace or HTTP route collisions fail admission without replacing an existing operation.

| Field | Proposed semantics |
|---|---|
| `name`, `version`, `about` | Stable namespaced operation name, exact operation version and caller-facing description. Discovery returns available versions under current authority. |
| `input`, `output` | JSON Schemas shared by HTTP, MCP and schedules. Validate at the ingress and result boundaries. Reject invalid input before dispatch and report an invalid result without re-running a committed effect. |
| `http`, `handler` | Optional declared HTTP method and path, plus the implementation binding. URL-derived target fields must agree with the validated target. Binary uploads, Range downloads and SSE keep their established transport with the same authority and activation checks. |
| `scope` | `global`, `thread` or `subtree`. Host resolves actual thread/workspace ownership and ancestry before authorization. A target ref is a selector. |
| `access` | `owner_only`, `agent` or `agent_approve`. Owner-only operations are absent from Agent discovery and denied at Agent execution. Approval-required calls have no side effects before Host approval. |
| `mcpTool` | `none`, `via_gateway` (default discovery/schema lookup/invoke), or `direct` for explicitly admitted high-frequency tools. Owner-only declarations require `none`. Current tool policy filters discovery and invocation. |
| `idempotency` | Declare read-only or effectful. An effectful call requires a stable key and emits a durable result or receipt under authenticated principal, target and operation version. The normalized semantic input is bound to the key. Same input reuses the receipt. Changed input with the same key returns conflict. |

Dispatch sequence is resolve registration and effective identity, check scope/authorization/tool policy/activation, validate canonical arguments, obtain required approval, then recheck authority and commit through the owning boundary. The Host policy applies identically across HTTP, gateway tools, direct tools and scheduled calls. Discovery and cached results also honor current authorization. Side-effect owners must provide an atomic deduplication/receipt boundary or a reconcilable provider receipt. A disconnect before a known commit may retry with the same key. A possibly committed effect remains pending reconciliation with a receipt handle, with automatic repeat dispatch suppressed. Provide conformance fixtures for disconnect before and after commit, same-key replay, parameter mutation and cross-principal reads.

### Persistent invocation fence and F306

Reuse [`/api/member-mcp/mcp`](../../packages/api/src/routes/member-mcp.ts) and [`/api/plugin-mcp/:instanceId/:contributionId`](../../packages/api/src/routes/plugin-shared-mcp.ts). Each call derives user, thread, member, deployment and current attempt from the verified Host record. Client-supplied routing data cannot supply authority.

[`InvocationRegistry`](../../packages/api/src/domains/cats/services/agents/invocation/InvocationRegistry.ts) remains the durable owner for `invocationId`, `verifyLatest`, `ownerAuthProvenance`, `toolExecutionPolicy`, `sharedMcpContext`, `expectedCompactionCarrier` and `clientMessageIds`. A turn credential belongs to that attempt. A transport session can persist across turns only if authorization still rotates per attempt. Recheck after await boundaries where authority can change and at the committing owner. A per-thread/per-member long-lived token cannot authorize an effect.

At `e96e183c`, the [member route wiring](../../packages/api/src/index.ts) passes the registry directly. Its `verify` path checks the requested attempt and does not enforce latest generation. The shared-plugin route checks recovery and invokes `verifyLatest`. The [gateway](../../packages/mcp-server/src/member-gateway.ts) currently translates all verification denials to HTTP 401, including `startup_recovery_pending` from the shared-plugin route. [The browser MCP route](../../packages/api/src/routes/browser-mcp.ts) already distinguishes recovery from credential rejection.

**G1 implementation prerequisite.** Both MCP entry points must check `isStartupRecoveryComplete()` before authenticating a well-formed invocation request through `InvocationRegistry.verifyLatest()`. Use the shared gateway's typed denial reason to emit HTTP 503 with `{ "error": "startup_recovery_pending" }` for that exact recovery condition. Once recovery is complete, stale, cancelled and foreign invocation credentials return HTTP 401. Existing request-shape checks and post-auth resource or policy decisions retain their own status codes. Enforce this check before tool discovery and dispatch, with zero effects on denial. Both the still-active superseded attempt and a cancelled previous attempt must be rejected when a new attempt is current. The Host prerequisite and the real-carrier wire receipts are separate G1 checks.

Host retains [F306's `RuntimeInteractionService`](../../packages/api/src/domains/runtime-interaction/RuntimeInteractionService.ts), including the synchronous waiter, interaction revision CAS, responder eligibility, cancellation and durable receipt. Same-message and inbox projections address the same approval. Bind approval to exact operation/version, normalized args, target, original principal, invocation and activation revision. Host rechecks current state and executes with the original principal and approved disposition. Changed parameters or target require fresh confirmation. Denial, cancellation, timeout and stale/revoked requests commit zero effects. Plugin UI and asynchronous observers may project this state.

Bind each plugin route, tool, listener, queued delivery and schedule to `pluginInstanceId + activationRevision`. Revocation invalidates visibility and admission, cancels pending work, and prevents stale deliveries from committing. Old handles fail with the established surface-specific error. An already-committed effect retains its authorized receipt. Secret material stays inside trusted Host/carrier boundaries and out of Worker DTOs and logs.

### Scheduler action

`invoke_op(op, args, principalRef, planVersion)` stores a Host-issued principal reference, normalized validated args, exact operation version and the current plan revision. The scheduler retains instance and activation binding in the plan. On due delivery, derive the effect key from the schedule and occurrence, re-resolve the plan and eligibility, authorize the still-current principal/target and operation, check activation and record the result against the occurrence. Revoked principals, stale plans or activations, missing ops and denied approvals settle without a side effect. Schedules carry no invocation credential and cannot borrow a past round. `agent_approve` requires a current Host approval in a supported interactive context, otherwise the occurrence records the explicit denial/unavailable result.

Keep [`TaskRunnerV2`](../../packages/api/src/infrastructure/scheduler/TaskRunnerV2.ts) and [`WaitTerminationService`](../../packages/api/src/domains/ball-custody/WaitTerminationService.ts) as owners of the two-phase cancel reservation and restart reconciliation. The operation dispatch must compete through that existing fence. One durable occurrence receipt records the winning cancelled or completed outcome, including a reconciliation route for committing work whose result was lost.

### Compatibility and freeze criteria

- G1 validates one candidate Host revision and one contract archive digest. Use real human/IM/plugin/Agent append, a real memory contribution, an actual carrier lifecycle and both approved and unattended approval-required scheduled operations. Demonstrate identical authority through HTTP, MCP and schedule, with independent cancel/restart and revocation evidence. The wave 1 checklist records each expected observation and owner.
- Sign the six carrier families independently, with exec and App Server for Codex, CLI print and SDK for Claude Code, both specified DSH Desktop versions, AGY Native/`--pure` and ACP, local and managed Kimi, and OpenCode plus named compatibility exceptions. Capture versions, native Streamable HTTP capability, header rotation or a measured stdio-to-HTTP forwarder, cold/warm restart, native history readback and late callback rejection. A documented deferred carrier is a gap until its applicable path is witnessed.
- T2 owns the memory compatibility decision in [Host #2056](https://github.com/zts212653/clowder-ai/pull/2056) and [Plugin #244](https://github.com/zts212653/clowder-ai-plugins/pull/244). Host keeps identity, source visibility, privacy/forgetting constraints, approval CAS and receipts. Plugin owns authorized serial backing-store writes and retrieval. T2 supplies M1–M8 including historical data, stop-write-copy upgrade/rollback/re-upgrade and single writer proof. Retire Host memory implementations and hot-path direct imports only after their replacement paths and persistence invariants pass.
- T3 continues [Host #2030](https://github.com/zts212653/clowder-ai/pull/2030) and [Plugin #258](https://github.com/zts212653/clowder-ai-plugins/pull/258). Unify declarative ACP and trusted executable adapters under versioned admission with distinct capabilities. Keep raw credentials and account snapshots in Host-owned ports. On real-client sign-off and activation, retire that vendor's legacy implementation in the same or immediately following change.
- Freeze requires paired schema/fixture review, actual G1 evidence and one independent reviewer. Add schemas and fixtures in the plugins repository, integrate narrow consumers in public `next`, and keep the cross-cutting assembly/routes/MCP skeleton work with upstream maintainers. Recheck public delta on the F251 full sync. RFC B owns frontend mounts and realtime transport. RFC C remains the final standalone effort for a startup-selected static storage driver.
