import type { AgyDeniedAction, AgyProtocolAnomaly } from './agy-stream-json-parser.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Absence is allowed for sparse updates; present unreadable evidence is never absence. */
export function parseAgyToolFields(value: unknown): {
  toolParameters: Record<string, unknown> | null;
  toolOutput: string | null;
  toolErrorMessage: string | null;
  anomalies: readonly AgyProtocolAnomaly[];
} {
  const anomalies: AgyProtocolAnomaly[] = [];
  const invalid = (field: string): void => {
    anomalies.push({ kind: 'invalid_tool_evidence', detail: `unrecognized ${field}` });
  };
  const info = asRecord(value);
  if (value != null && !info) invalid('tool_info');
  const parameters = asRecord(info?.parameters);
  if (info?.parameters != null && !parameters) invalid('tool_info.parameters');
  const output = typeof info?.output === 'string' ? info.output : null;
  if (info?.output != null && output === null) invalid('tool_info.output');
  const error = asRecord(info?.error);
  const message = typeof error?.message === 'string' && error.message.trim() ? error.message : null;
  if (info?.error != null && message === null) invalid('tool_info.error');
  return {
    toolParameters: parameters,
    toolOutput: output,
    toolErrorMessage:
      message ?? (anomalies.length > 0 ? 'Native tool result unconfirmed: unreadable tool evidence.' : null),
    anomalies,
  };
}

function parseSubagentInput(value: unknown, invalid: (field: string) => void): Record<string, unknown> | null {
  const child = asRecord(value);
  if (!child || typeof child.type_name !== 'string' || !child.type_name.trim()) {
    invalid('subagent_info.subagents child identity');
    return null;
  }
  for (const key of ['role', 'initial_prompt', 'conversation_id', 'log_uri']) {
    if (child[key] != null && typeof child[key] !== 'string') invalid(`subagent_info.subagents.${key}`);
  }
  if (
    child.workspace_uris != null &&
    (!Array.isArray(child.workspace_uris) || child.workspace_uris.some((uri) => typeof uri !== 'string'))
  )
    invalid('subagent_info.subagents.workspace_uris');
  return { type_name: child.type_name, role: child.role, initial_prompt: child.initial_prompt };
}

function subagentLaunchReceipt(value: unknown): Record<string, unknown> | null {
  const child = asRecord(value);
  if (child === null) return null;
  if (!['conversation_id', 'log_uri', 'workspace_uris'].some((key) => child[key] != null)) return null;
  return {
    conversation_id: child.conversation_id,
    log_uri: child.log_uri,
    workspace_uris: child.workspace_uris,
  };
}

/** The subagent step records invoke_subagent launching children, not their task completion. */
export function parseAgySubagentFields(value: unknown, toolInfo: unknown): ReturnType<typeof parseAgyToolFields> {
  const fields = parseAgyToolFields(toolInfo);
  const anomalies: AgyProtocolAnomaly[] = [...fields.anomalies];
  const invalid = (field: string): void => {
    anomalies.push({ kind: 'invalid_tool_evidence', detail: `unrecognized ${field}` });
  };
  const info = asRecord(value);
  if (value != null && !info) invalid('subagent_info');
  const subagents = Array.isArray(info?.subagents) ? info.subagents : null;
  if (info && subagents === null) invalid('subagent_info.subagents');
  const children = subagents ?? [];
  const inputs = children.flatMap((child) => {
    const input = parseSubagentInput(child, invalid);
    return input ? [input] : [];
  });
  const receipts = children.flatMap((child) => {
    const receipt = subagentLaunchReceipt(child);
    return receipt ? [receipt] : [];
  });
  // ACTIVE/ERROR may repeat only the request. Keep actual launch receipts,
  // including a child started before a partial ERROR, distinct from that input.
  let output = fields.toolOutput;
  if (!output && receipts.length > 0) output = JSON.stringify({ subagents: receipts });
  return {
    toolParameters: fields.toolParameters ?? (subagents ? { subagents: inputs } : null),
    toolOutput: output,
    toolErrorMessage:
      fields.toolErrorMessage ??
      (anomalies.length > 0 ? 'Native subagent launch unconfirmed: unreadable launch evidence.' : null),
    anomalies,
  };
}

export function parseAgyResultFields(result: Record<string, unknown>): {
  error: string | null;
  deniedActions: readonly AgyDeniedAction[];
  anomalies: readonly AgyProtocolAnomaly[];
} {
  const anomalies: AgyProtocolAnomaly[] = [];
  const error = typeof result.error === 'string' ? result.error : null;
  if (result.error != null && error === null) {
    anomalies.push({ kind: 'invalid_result_evidence', detail: 'unrecognized result.error' });
  }
  const deniedActions: AgyDeniedAction[] = [];
  const denied = result.denied_actions;
  const invalidDenial = (): void => {
    anomalies.push({ kind: 'invalid_denial_evidence', detail: 'unrecognized result.denied_actions' });
  };
  if (denied != null) {
    if (!Array.isArray(denied)) invalidDenial();
    else {
      for (const entry of denied) {
        const record = asRecord(entry);
        if (!record || typeof record.action !== 'string' || !record.action.trim()) {
          invalidDenial();
          continue;
        }
        deniedActions.push({
          action: record.action,
          displayName: typeof record.display_name === 'string' ? record.display_name : record.action,
        });
      }
    }
  }
  return { error, deniedActions, anomalies };
}
