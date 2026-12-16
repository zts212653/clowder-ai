/**
 * One display name for every member surface: `品种 · 名字 · 模型 思考强度`.
 *
 * A member that follows the local default stores an empty model. The card still has to say what will
 * actually run (the resolved default) or, before the catalog is read, that it follows the local
 * default — never "未设置模型".
 */
export interface MemberDisplayInput {
  breed?: string;
  name?: string;
  model?: string;
  modelLabel?: string;
  effort?: string;
  effortLabel?: string;
  /** The member stores no model and follows the tool's local default. */
  followsLocal?: boolean;
  /** Text used while the resolved default is unknown ("跟随本机默认"). */
  followDefault?: string;
  /** Suffix attached to a resolved model that still follows the local default ("跟随本机"). */
  followSuffix?: string;
}

export function memberDisplayLine(input: MemberDisplayInput): string {
  const resolvedModel = input.modelLabel || input.model || (input.followsLocal ? input.followDefault : '');
  const resolvedEffort = input.effortLabel || input.effort || '';
  let line = [resolvedModel, resolvedEffort].filter(Boolean).join(' ');
  if (input.followsLocal && (input.modelLabel || input.model) && input.followSuffix) {
    line += ' · ' + input.followSuffix;
  }
  return line;
}

export function memberFullName(input: MemberDisplayInput): string {
  return [input.breed === input.name ? undefined : input.breed, input.name, memberDisplayLine(input)]
    .filter(Boolean)
    .join(' · ');
}
