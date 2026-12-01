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

At each verified native result boundary, read the existing command ledger in
read-only mode, including approved commands whose task ID is still null. A
background command does not trigger `PostToolUse` while it remains `ACTIVE`;
when it is the last or only command, no later hook hydrates the ledger binding.

Accept an existing ledger binding, or read the current session's native
`transcript.jsonl` for an unbound approved command. Transcript evidence must be a
`GENERIC` / `MODEL` / `RUNNING` record with the exact step, conversation-owned
task ID and executed command description (including any host command wrapper).
Validate the session name, physical path, ordinary non-symlink file and 16 MiB
size limit. Do not write transcript bindings back to SQLite. Both paths require
an unambiguous matching approved conversation, step and original command; only
an otherwise valid `ACTIVE` command is eligible.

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
  shape. Its events, identities and commands are synthetic; no real server is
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
  and oversized files; partial JSON lines do not hide a valid earlier record.

This record describes the implementation and isolated verification. It does not
claim that the running installation has loaded the change.
