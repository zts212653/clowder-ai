---
cell_id: callback-auth
title: Callback Auth
summary: Invocation credential、persistent agent-key、callback principal 验证、refresh、telemetry 与现场 auth failure 可见性。
canonical_features: [F174, F178]
code_anchors:
  - packages/mcp-server/src/dot-remote-proxy.ts
  - packages/api/src/domains/cats/services/agents/invocation/InvocationRegistry.ts
  - packages/api/src/domains/cats/services/agents/invocation/invocation-trigger-source.ts
  - packages/api/src/domains/cats/services/agents/invocation/private-control-source.ts
  - packages/api/src/domains/cats/services/stores/admitted-system-source.ts
  - packages/api/src/domains/cats/services/agents/invocation/RedisAuthInvocationBackend.ts
  - packages/api/src/domains/cats/services/agents/invocation/RedisAuthInvocationRecord.ts
  - packages/api/src/domains/cats/services/agents/invocation/retired-auth-authorization.ts
  - packages/api/src/domains/cats/services/agents/invocation/MemoryAuthInvocationBackend.ts
  - packages/api/src/routes/callback-auth-prehandler.ts
  - packages/api/src/routes/callback-auth-schema.ts
  - packages/api/src/routes/callback-auth-telemetry.ts
  - packages/api/src/routes/callback-auth-system-message.ts
  - packages/api/src/domains/cats/services/agents/invocation/tool-execution-policy.ts
  - packages/api/src/domains/cats/services/agents/agent-key/AgentKeyRegistry.ts
  - packages/api/src/domains/cats/services/agents/agent-key/AgentKeySidecarProvisioner.ts
  - packages/api/src/domains/cats/services/agents/agent-key/AgentKeySidecarRenewalLoop.ts
  - packages/shared/src/types/callback-auth-reasons.ts
doc_anchors:
  - docs/features/F174-callback-auth-lifecycle.md
  - docs/features/F178-persistent-mcp-agent-key-auth.md
static_scan_hints: [InvocationRegistry, AgentKeyRegistry, AgentKeySidecarProvisioner, callbackToken, agent-key, callback-auth, AuthFailureReason, refresh-token, callback auth]
cited_by:
  - {feature: F335, date: 2026-11-22, delta: "Opt-in shadow study consumes authenticated watcher-panel callbacks before tool writers; invocation credentials, route allowlists and ordinary writer authority remain canonical here."}
  - {feature: F202, date: 2026-10-20, delta: "C1 retired-authority diagnostic decoding and atomic active-credential revocation; no retired execution permissions restored"}
  - {feature: F247, date: 2026-10-10, delta: dot G1 source-bound Events and private original image consumer}
  - {feature: F325, date: 2026-09-29, delta: "P1 adds per-invocation callback route allowlisting and one task test grant route; native MCP receives a disposable scoped credential file, not ambient agent-key or API process tokens"}
  - {feature: F191, date: 2026-05-07, delta: new cell}
  - {feature: F193, date: 2026-05-07, delta: KD-1 principal-conditioned threadId enforcement (post_message vs cross_post_message contract reconcile)}
  - {feature: F178, date: 2026-08-08, delta: persistent agent-key registry and sidecar lifecycle ownership}
  - {feature: F247, date: 2026-08-08, delta: gpt-pro principal reconciliation and health probe}
---

# Callback Auth

F335's `routes/watcher-shadow-boundary.ts` is an authenticated callback consumer, not a credential
validator. Its shared pre-handler follows the existing callback authentication/route allowlist and
may seal the first qualified watcher intent instead of entering a writer, after that domain has
validated its citation, quiet state and source. The domain-owned write barrier grants no permission. The separate watcher shadow ledger
owns assignment, first-intent material and experiment silence; it grants no write authority.
Owner study controls reuse `watcherOwner`; household watcher preferences remain their own source.

## Canonical Owner

F174 owns invocation callback credential lifecycle: invocation ID, callback token, verification result reasons, Redis-backed registry, refresh endpoint, telemetry, and user-visible callback auth failure surfaces. F178 owns the separate persistent `agent_key` principal, including registry TTL/rotation/revocation and the canonical sidecar reconciliation lifecycle. Provider-specific features such as F247 consume that lifecycle rather than minting or validating credentials ad hoc.

## Trigger sources

InvocationRegistry also persists the server-owned trigger shape: a Message coordinate or a private
control admission bound while QueueProcessor still holds its claimed source row. Private controls
reuse the existing Queue private-admission fingerprint and persistent original/failure coordinates;
retiring the live row never requires minting a new authority record. Callbacks recheck that receipt
and the original messages at use and at the Task write fence. Legacy principals remain Message-bound;
an opaque synthetic id is never parsed into an authorization grant.

For public failure responses, the existing return resolver freezes each recipient's exact admitted
input IDs in the same response/Queue transaction. Binding consumes that retained selection; it never
reconstructs grants from all response inputs. An input excluded before admission has no authority,
while a genuinely admitted input withdrawn afterwards remains bound and is rejected at use time.
Existing legacy InvocationRecords remain Message-bound; an unannotated failed-response Queue row
cannot invent the missing selection by rescanning current inputs.

The shared system-source predicate distinguishes exact reads from invocation-source admission.
Published watcher notices require the exact tenant, thread and recipient. Owner-bound hold terminal
receipts remain readable, while only wake receipts can authorize search. Public reply-parent policy
keeps its separate non-quotable system boundary. TaskStore still owns owner/revision and the single
writer, and only its existing native handoff can bind a delegated child execution.

## Use This When

- Changing callback credentials, token TTL, token refresh, registry persistence, auth failure reasons, or callback auth prehandlers.
- Changing persistent agent-key TTL, rotation/revocation, sidecar publication/renewal, or authenticated principal probes.
- Adding a callback route that needs invocation credentials, callback principal extraction, or structured auth failure handling.
- Changing callback auth telemetry, system messages, Hub callback auth panels, or fallback behavior for auth failure.

## Extend By

- Use shared callback auth prehandlers and typed `AuthFailureReason` values instead of local 401 string matching.
- Store invocation credentials through `InvocationRegistry` and auth backends rather than route-local maps.
- Emit structured telemetry/reasons before building UI or fallback behavior.
- Reuse callback principal helpers and scoped callback routes for new tools.
- Reconcile file-backed agent keys through `AgentKeySidecarProvisioner`; file existence alone is not credential health.

## Do NOT Unify With

- Do not treat callback auth as general session identity. It is per-invocation credentialing, not roster identity or connector binding.
- Do not hide callback auth failures behind generic tool errors; failures must keep structured reasons.
- Do not add tool-specific token stores unless F174 cannot represent the lifecycle.
- Do not let provider lifecycle scripts write agent-key sidecars directly or equate a present secret file with a live registry record.
- Do not make retry/outbox a substitute for auth design. Retry handles transient transport/server failures; callback auth failures need explicit reasons and refresh/fallback paths.

## Static Scan Hints

Watch for new or renamed `InvocationRegistry`, `AgentKeyRegistry`, `AgentKeySidecarProvisioner`, `callbackToken`, `x-callback-token`, `x-agent-key-secret`, `callback-auth`, `AuthFailureReason`, `refresh-token`, `verify`, `missing_creds`, `invalid_token`, `agent_key_unknown`, `expired`, and route-local credential checks.
