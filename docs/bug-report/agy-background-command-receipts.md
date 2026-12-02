# AGY background command launch receipts

## Observed failure

A 2026-12-01 Carbon native invocation launched a long-lived HTTP server through
`run_command`. The CLI stream contained `tool / ACTIVE` for this step and a final
`SUCCESS` reply, but no terminal tool update. The existing host hook ledger had
already bound this exact conversation, step and approved command to a native
background task through a later completed command's hook. The host ignored that
receipt and projected an error tool result
plus `Native tool results unconfirmed at turn end: run_command`.

The command had not reported completion. A launch receipt and a completed command
are different observations; neither the final reply nor a task ID proves continued
process liveness or authorizes replay.

## Fix

At the host projection boundary, read the existing command ledger in
read-only mode, including approved commands whose task ID is still null. A
background command does not trigger `PostToolUse` while it remains `ACTIVE`;
when it is the last or only command, no later hook hydrates the ledger binding.

Read the current session's native `transcript.jsonl` for every matching approved
command, including commands with an existing ledger binding. A hydrated task ID
is only the hook's last binding; it does not retain conflicting earlier IDs.
Require one unique native task ID and reject a ledger binding that contradicts
it. Identical repeated receipts do not create ambiguity. Transcript evidence must be a
`GENERIC` / `MODEL` / `RUNNING` record with the exact step, conversation-owned
task ID and executed command description (including any host command wrapper).
Validate the session name and, for both the ledger and transcript, the physical
path and ordinary single-link file. Reject redirected parent directories as well
as symlinked files; the transcript also has a 16 MiB size limit. Do not write
transcript bindings back to SQLite. Both hydrated and unbound commands require
an unambiguous matching approved conversation, step and original command; only
an otherwise valid `ACTIVE` command is eligible.

SQLite queries, physical-path checks, transcript reading and parsing all run
in the existing bounded module-process executor, away from the API event loop.
Zero matching approved commands return before touching the transcript. A single
turn reads once at process end; continuous input reads once at its result and
reuses that snapshot until the turn closes, then starts a fresh lookup for the
next turn. Later transport and cancellation evidence still retains its meaning.
The executor bounds concurrency, queueing, memory and lookup time (five seconds
including queue time); cancellation or unavailable evidence retains the warning.

Project a matched command as `toolResultStatus: unknown`, retaining its task ID
and stating that its final result has not been reported. Do not emit the generic
missing-result warning for that identified background handoff. Preserve the raw
step state, `stepsComplete`, `toolResultsConfirmed` and carrier outcome.

Missing, unreadable or mismatched receipts retain the existing warning. A later
`DONE`, `ERROR`, malformed step, unknown state or carrier failure keeps its own
meaning. The adapter does not run, restart, wait for or terminate the background
command. The ledger writer, permissions and native protocol vocabulary are unchanged.

## Verification and provenance

- The service-level regression reconstructs the captured stream structure and
  uses the production hook ledger writer in a temporary profile. It separately
  covers an already hydrated ledger and a null binding with the native transcript
  shape, including contradictory IDs before and after hydration, identical
  duplicate records, and a binding that disagrees with or has lost its source.
  Its events, identities and commands are synthetic; no real server is
  started. Both regression files use the public CI's `.test.js` discovery path.
- A real installed AGY CLI is driven by an isolated local mock SSE provider to
  start only `sleep 3` in the background and reply immediately. The ledger task
  ID remains null before and after projection; the resulting status is `unknown`,
  completion stays unconfirmed and the false warning is absent. No model provider
  network access or runtime profile is used.
- The original 197 archived events and one matching receipt were separately
  replayed in isolation: the affected result changed from `error` to `unknown`,
  the generic warning changed from one to zero, and completion remained false.
- Regression coverage includes single-turn and continuous input, absent and
  mismatched receipts, unreadable storage, protocol errors, real tool completion,
  tool failure and carrier failure. Transcript controls reject forged user/input
  records, mismatched commands/steps/task ownership, ambiguity, symlinked paths
  and oversized files; ledger controls also reject hardlinks and redirected
  config or profile-data directories. Partial JSON lines do not hide a valid
  earlier record.
- A 14 MiB synthetic transcript and controlled slow-file read verify zero reads
  without an approved match, one isolated read per turn, and an actual HTTP
  response while the read is still in progress, in both input modes.

This record describes the implementation and isolated verification. It does not
claim that the running installation has loaded the change.
