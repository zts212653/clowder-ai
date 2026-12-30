import { tr } from "./i18n.ts";

export interface DefaultModelTooltipInput {
  defaultModel?: string;
  defaultModelLabel?: string;
  defaultDescription?: string;
  harnessLabel?: string;
}

export function buildDefaultModelTooltip(input: DefaultModelTooltipInput): string {
  const id = input.defaultModel?.trim();
  const label = input.defaultModelLabel?.trim();
  const description = input.defaultDescription?.trim();
  const hint = id || label;
  const cliDefault = tr("CLI 默认", "CLI default");
  if (!hint) {
    const harness = input.harnessLabel?.trim();
    return harness
      ? tr(`${cliDefault}\n跟随 ${harness} 当前默认模型`, `${cliDefault}\nFollows ${harness}'s current default model`)
      : cliDefault;
  }

  const main = label && label !== hint ? `${cliDefault} · ${label}` : cliDefault;
  const detail =
    description && description.startsWith(hint)
      ? description
      : `${hint}${description ? ` · ${description}` : ""}`;
  return `${main}\n${detail}`;
}
