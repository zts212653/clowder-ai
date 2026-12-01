# AGY background command launch receipts

## Observed failure

A 2026-12-01 Carbon native invocation launched a long-lived HTTP server through
`run_command`. The CLI stream contained `tool / ACTIVE` for this step and a final
`SUCCESS` reply, but no terminal tool update. The existing host hook ledger had
already bound this exact conversation, step and approved command to a native
background task. The host ignored that receipt and projected an error tool result
plus `Native tool results unconfirmed at turn end: run_command`.

The command had not reported completion. A launch receipt and a completed command
are different observations; neither the final reply nor a task ID proves continued
process liveness or authorizes replay.

## Fix

At each verified native result boundary, read the existing command ledger in
read-only mode. Accept a receipt only for an unambiguous matching conversation,
step, original command and conversation-owned native task ID. Only an otherwise
valid `ACTIVE` command is eligible.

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
  uses the production hook ledger writer in a temporary profile. Its events,
  identities and commands are synthetic; no real server is started.
- The original 197 archived events and one matching receipt were separately
  replayed in isolation: the affected result changed from `error` to `unknown`,
  the generic warning changed from one to zero, and completion remained false.
- Regression coverage includes single-turn and continuous input, absent and
  mismatched receipts, unreadable storage, protocol errors, real tool completion,
  tool failure and carrier failure.

This record describes the implementation and isolated verification. It does not
claim that the running installation has loaded the change.
