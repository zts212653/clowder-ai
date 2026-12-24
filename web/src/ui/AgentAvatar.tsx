import { ArrowLeftRight } from "lucide-react";
import { useId } from "react";
import type { Agent, DetectedHarness, Usage } from "../lib/api";
import {
  formatAgentRuntimeParts,
  resolveAgentRuntimeDisplay,
  resolveMessageRuntimeMeta,
  type FormattedAgentRuntime,
  type MessageRuntimeFallback,
  type ResolvedMessageRuntimeMeta,
} from "../lib/topicEffort";
import { AVATAR_GLYPH_SENTINEL, findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import { tr } from "../lib/i18n";

export interface HarnessInfo {
  id: string;
  label: string;
  color: string;
  models: string[];
  iconUrl?: string;
  source?: string;
  detected?: DetectedHarness;
}

export const HARNESS_LIST: HarnessInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    color: "#D97757",
    models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  },
  {
    id: "codex",
    label: "Codex",
    color: "#171715",
    models: ["gpt-5.3-codex", "o3-pro", "o4-mini"],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    color: "#3186FF",
    models: ["gemini-2.5-pro", "claude-opus-4-6"],
  },
  {
    id: "pi",
    label: "Pi",
    color: "#10B981",
    models: [],
  },
  {
    id: "kimi",
    label: "Kimi Code",
    color: "#6B6F9E",
    models: ["kimi-k2-thinking", "kimi-k2-0905-preview"],
  },
  {
    id: "opencode",
    label: "OpenCode",
    color: "#C8A951",
    models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.3-codex"],
  },
  {
    id: "deepseek",
    label: "DeepSeek (DSH)",
    color: "#4D6BFE",
    models: ["deepseek-reasoner", "deepseek-chat"],
  },
  {
    id: "grok",
    label: "Grok",
    color: "#171715",
    models: ["grok-4.6", "grok-4.5"],
  },
  {
    id: "devin",
    label: "Devin",
    color: "#21C19A",
    models: ["adaptive", "swe-2.1", "swe-2"],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    color: "#3186FF",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "mock",
    label: "Mock",
    color: "#6b6962",
    models: [],
  },
];

const HARNESS_MAP: Record<string, HarnessInfo> = Object.fromEntries(
  HARNESS_LIST.map((h) => [h.id, h]),
);

/** Sync server-reported harness metadata (single source of truth from BuiltinSpecs + Plugins). */
export function syncDetectedHarnesses(harnesses: DetectedHarness[]): void {
  for (const h of harnesses) {
    if (!h.id) continue;
    const prev = HARNESS_MAP[h.id];
    HARNESS_MAP[h.id] = {
      id: h.id,
      label: h.label || prev?.label || h.id,
      color: h.color || prev?.color || "#6b6962",
      models: h.models?.length ? h.models : (prev?.models ?? []),
      iconUrl: h.iconUrl || prev?.iconUrl,
      source: h.source || prev?.source,
      detected: h,
    };
  }
}

export function getHarnessInfo(adapter: string): HarnessInfo {
  return (
    HARNESS_MAP[adapter] ?? {
      id: adapter || "custom",
      label: adapter || "CLI",
      color: "#6b6962",
      models: [],
    }
  );
}

function getEffectiveHarnesses(
  adapter: string,
  harnesses?: readonly DetectedHarness[],
): readonly DetectedHarness[] {
  if (harnesses && harnesses.some((h) => h.id === adapter)) {
    return harnesses;
  }
  const cached = HARNESS_MAP[adapter]?.detected;
  return cached ? [cached] : (harnesses ?? []);
}

export function resolveFormattedAgentRuntime(
  agent: Pick<Agent, "adapter" | "model" | "reasoningEffort">,
  harnesses?: readonly DetectedHarness[],
  topicEffortOverride?: string,
): FormattedAgentRuntime {
  const effectiveHarnesses = getEffectiveHarnesses(agent.adapter, harnesses);
  const h = getHarnessInfo(agent.adapter);
  const display = resolveAgentRuntimeDisplay(agent, effectiveHarnesses, topicEffortOverride);
  return formatAgentRuntimeParts(h.label, display);
}

export function resolveMessageRuntime(
  usage?: Usage,
  agent?: Pick<Agent, "adapter" | "model" | "reasoningEffort">,
  harnesses?: readonly DetectedHarness[],
  fallback?: MessageRuntimeFallback | null,
): ResolvedMessageRuntimeMeta {
  const adapter = (usage?.adapter ?? agent?.adapter ?? "").trim();
  const effectiveHarnesses = adapter ? getEffectiveHarnesses(adapter, harnesses) : (harnesses ?? []);
  const h = adapter ? getHarnessInfo(adapter) : null;
  return resolveMessageRuntimeMeta({
    usage,
    agent,
    harnesses: effectiveHarnesses,
    harnessLabel: h?.label ?? "",
    fallback,
  });
}

export function formatHarnessModel(
  adapter: string,
  model?: string,
  harnesses?: readonly DetectedHarness[],
  reasoningEffort?: string,
  topicEffortOverride?: string,
): string {
  return resolveFormattedAgentRuntime(
    { adapter, model: model ?? "", reasoningEffort: reasoningEffort ?? "" },
    harnesses,
    topicEffortOverride,
  ).fullText;
}

interface StaticSvgPath {
  d: string;
  fill?: string;
  fillRule?: "evenodd";
  fillOpacity?: string;
  stroke?: string;
  strokeWidth?: string;
  strokeLinecap?: "round";
  strokeLinejoin?: "round";
}

interface StaticGlyphSpec {
  viewBox: string;
  fill: string;
  paths: StaticSvgPath[];
}

const STATIC_HARNESS_GLYPHS: Record<string, StaticGlyphSpec> = {
  claude: {
    viewBox: "0 0 24 24",
    fill: "none",
    paths: [
      {
        d: "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
        fill: "#D97757",
      },
    ],
  },
  codex: {
    viewBox: "0 0 24 24",
    fill: "var(--ink-strong)",
    paths: [
      {
        fillRule: "evenodd",
        d: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
      },
    ],
  },
  devin: {
    viewBox: "0 0 24 24",
    fill: "none",
    paths: [
      {
        d: "M2.033 9.867l2.554 1.483a.589.589 0 00.592 0l2.554-1.483.01-.008a.608.608 0 00.11-.084l.013-.015a.631.631 0 00.076-.1c.003-.005.008-.01.01-.016a.558.558 0 00.052-.125l.007-.028a.611.611 0 00.019-.14V7.868c0-.572.307-1.105.8-1.392a1.595 1.595 0 011.598 0l1.277.742a.54.54 0 00.129.053l.028.01c.044.01.088.015.133.016h.006l.013-.002a.587.587 0 00.27-.074l.011-.004 2.554-1.483a.596.596 0 00.297-.516V2.253a.595.595 0 00-.297-.516L12.293.257a.587.587 0 00-.591 0L9.148 1.737l-.01.01a.609.609 0 00-.109.083l-.014.015a.632.632 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.028a.612.612 0 00-.018.14v1.483c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.603.603 0 00-.13-.053l-.028-.008a.658.658 0 00-.133-.018h-.02a.57.57 0 00-.269.074c-.003.002-.008.002-.012.005L2.033 5.872a.596.596 0 00-.297.515v2.966c0 .213.113.41.297.515z",
        fill: "#3969CA",
      },
      {
        d: "M15.943 10.607a1.596 1.596 0 011.599 0l1.276.74c.041.025.085.04.13.055l.028.008c.043.01.088.016.133.018h.005c.005 0 .01-.002.014-.003a.474.474 0 00.122-.016l.021-.005a.616.616 0 00.126-.052c.004-.002.009-.002.013-.005l2.554-1.482a.597.597 0 00.297-.516V6.383a.596.596 0 00-.297-.515l-2.552-1.483a.587.587 0 00-.592 0l-2.553 1.482-.011.008a.61.61 0 00-.108.084l-.014.016a.637.637 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.029a.612.612 0 00-.018.14v1.482c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.584.584 0 00-.13-.053l-.028-.008a.62.62 0 00-.133-.018h-.02a.587.587 0 00-.269.074l-.012.004L9.15 10a.596.596 0 00-.296.516v2.966c0 .212.112.409.296.515l2.554 1.483s.008.002.012.005c.04.022.082.04.126.052l.02.004a.57.57 0 00.123.017l.014.002h.006c.054 0 .108-.01.16-.025a.587.587 0 00.13-.054l1.277-.741a1.597 1.597 0 012.398 1.392v1.482c0 .049.007.095.019.14l.007.028a.619.619 0 00.051.125c.004.006.008.01.01.016a.6.6 0 00.076.1l.014.015c.033.032.069.06.108.084.004.002.006.006.011.008l2.554 1.483a.59.59 0 00.593 0l2.554-1.483a.597.597 0 00.296-.516v-2.965a.595.595 0 00-.296-.516l-2.554-1.483s-.008-.002-.012-.005a.54.54 0 00-.126-.051c-.007-.003-.013-.003-.02-.005a.635.635 0 00-.125-.017h-.018a.557.557 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.595 1.595 0 01-1.598 0 1.615 1.615 0 010-2.785l-.005-.001z",
        fill: "#21C19A",
      },
      {
        d: "M14.848 18.265l-2.554-1.482-.012-.005a.526.526 0 00-.126-.052c-.007-.002-.014-.002-.02-.005a.64.64 0 00-.124-.017h-.02a.56.56 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.594 1.594 0 01-1.598 0c-.493-.286-.8-.82-.8-1.393V14.65a.563.563 0 00-.018-.14l-.008-.028a.604.604 0 00-.051-.124l-.01-.017a.603.603 0 00-.076-.1l-.014-.015a.596.596 0 00-.109-.084c-.003-.002-.005-.006-.01-.008L5.178 12.65a.587.587 0 00-.591 0l-2.554 1.483a.596.596 0 00-.297.516v2.965c0 .213.113.41.297.516l2.554 1.483.012.004a.618.618 0 00.267.074l.016.002h.007a.55.55 0 00.16-.026.584.584 0 00.129-.053l1.277-.742a1.597 1.597 0 012.398 1.393v1.482c0 .05.007.095.019.14l.007.028c.013.044.03.085.051.125l.01.016c.022.036.047.07.076.1l.014.015c.032.032.069.06.109.084l.01.008 2.554 1.483a.587.587 0 00.593 0l2.554-1.483a.596.596 0 00.296-.515v-2.966a.596.596 0 00-.296-.516h-.002z",
        fill: "#0294DE",
      },
    ],
  },
  deepseek: {
    viewBox: "0 0 24 24",
    fill: "none",
    paths: [
      {
        d: "M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z",
        fill: "#4D6BFE",
      },
    ],
  },
  grok: {
    viewBox: "0 0 24 24",
    fill: "var(--ink-strong)",
    paths: [
      {
        fillRule: "evenodd",
        d: "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815",
      },
    ],
  },
  pi: {
    viewBox: "0 0 24 24",
    fill: "none",
    paths: [
      {
        d: "M5 7h14M9 7v10.5c0 1.1-.6 1.8-1.5 2M15 7v9.2c0 1.5.7 2.3 2 2.3.5 0 1-.1 1.5-.4",
        stroke: "#10B981",
        strokeWidth: "2.2",
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    ],
  },
  kimi: {
    viewBox: "-0.5 0 25 25",
    fill: "none",
    paths: [
      {
        d: "M21.7202 0.939941C22.9502 0.939941 23.9502 1.93994 23.9502 3.16994C23.9502 4.39994 22.9502 5.39994 21.7202 5.39994H19.7502C19.6002 5.39994 19.4902 5.27994 19.4902 5.13994V3.16994C19.4902 1.93994 20.4902 0.939941 21.7202 0.939941Z",
        fill: "#1783FF",
      },
      {
        d: "M9.39 13.9501L17.82 5.59012C17.98 5.43012 17.89 5.12012 17.68 5.12012H13.14C13.14 5.12012 13.04 5.14012 13 5.18012L3.92 14.1901C3.78 14.3301 3.57 14.2101 3.57 13.9801V5.39012C3.57 5.24012 3.47 5.12012 3.35 5.12012H0.219999C0.0999993 5.12012 0 5.24012 0 5.39012V23.9201C0 24.0701 0.0999993 24.1901 0.219999 24.1901H3.35C3.47 24.1901 3.57 24.0701 3.57 23.9201V20.1401C3.57 20.0601 3.6 19.9801 3.65 19.9301L6.47 17.1401C6.54 17.0701 6.63 17.0601 6.71 17.1101L14.24 22.6501C15.47 23.4801 16.85 23.9901 18.25 24.1401C18.37 24.1501 18.48 24.0301 18.48 23.8701V20.3101C18.48 20.1701 18.4 20.0601 18.29 20.0501C17.47 19.9201 16.66 19.6001 15.94 19.1101L9.42 14.3901C9.28 14.3001 9.27 14.0701 9.39 13.9501Z",
        fill: "var(--ink-strong)",
      },
    ],
  },
  opencode: {
    viewBox: "0 0 24 24",
    fill: "none",
    paths: [
      { d: "M16 18H8v-8h8v8z", fill: "var(--ink-strong)", fillOpacity: "0.24" },
      { fillRule: "evenodd", d: "M16 6H8v12h8V6zm4 16H4V2h16v20z", fill: "var(--ink-strong)" },
    ],
  },
};

const GEMINI_STAR_PATH =
  "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z";

function AntigravityGlyph({ size, uid }: { size: number; uid: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"
        fill={`url(#antigravity_${uid})`}
      />
      <defs>
        <linearGradient id={`antigravity_${uid}`} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
          <stop stopColor="#00B95C" />
          <stop offset="0.34" stopColor="#FABC12" />
          <stop offset="0.68" stopColor="#3186FF" />
          <stop offset="1" stopColor="#FC413D" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function GeminiGlyph({ size, uid }: { size: number; uid: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={GEMINI_STAR_PATH} fill="#3186FF" />
      <path d={GEMINI_STAR_PATH} fill={`url(#gm0_${uid})`} />
      <path d={GEMINI_STAR_PATH} fill={`url(#gm1_${uid})`} />
      <defs>
        <linearGradient id={`gm0_${uid}`} gradientUnits="userSpaceOnUse" x1="7" x2="11" y1="15.5" y2="12">
          <stop stopColor="#08B962" />
          <stop offset="1" stopColor="#08B962" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`gm1_${uid}`} gradientUnits="userSpaceOnUse" x1="8" x2="11.5" y1="5.5" y2="11">
          <stop stopColor="#F94543" />
          <stop offset="1" stopColor="#F94543" stopOpacity="0" />
        </linearGradient>
      </defs>
    </svg>
  );
}

/** Exact official brand SVGs (built-in) plus dynamic plugin iconUrl support. */
export function HarnessGlyph({
  adapter,
  size = 14,
  iconUrl,
}: {
  adapter: string;
  size?: number;
  iconUrl?: string;
}) {
  const uid = useId().replace(/:/g, "");

  if (adapter === "antigravity") return <AntigravityGlyph size={size} uid={uid} />;
  if (adapter === "gemini") return <GeminiGlyph size={size} uid={uid} />;

  const staticSpec = STATIC_HARNESS_GLYPHS[adapter];
  if (staticSpec) {
    return (
      <svg width={size} height={size} viewBox={staticSpec.viewBox} fill={staticSpec.fill} aria-hidden="true">
        {staticSpec.paths.map((p, idx) => (
          <path key={idx} {...p} />
        ))}
      </svg>
    );
  }

  const dynamicIcon = iconUrl || HARNESS_MAP[adapter]?.iconUrl;
  if (dynamicIcon) {
    return (
      <img
        src={dynamicIcon}
        width={size}
        height={size}
        alt=""
        draggable={false}
        aria-hidden="true"
        style={{ display: "block", objectFit: "contain", flexShrink: 0 }}
      />
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M8.5 7L3.5 12l5 5M15.5 7l5 5-5 5M13.5 5.5l-3 13"
        stroke="var(--ink-2)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export async function resizeImageToAvatarDataURL(file: File, maxSize = 160): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error(tr("读取图片失败", "Failed to read image")));
    reader.onerror = () => reject(new Error(tr("读取图片失败", "Failed to read image")));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(tr("无法解析该图片格式", "Unsupported image format")));
    el.src = dataUrl;
  });

  const side = Math.min(img.width, img.height);
  const sx = (img.width - side) / 2;
  const sy = (img.height - side) / 2;
  const canvas = document.createElement("canvas");
  canvas.width = maxSize;
  canvas.height = maxSize;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.drawImage(img, sx, sy, side, side, 0, 0, maxSize, maxSize);
  try {
    const webp = canvas.toDataURL("image/webp", 0.86);
    if (webp.startsWith("data:image/webp")) return webp;
  } catch {
    // fallback to png
  }
  return canvas.toDataURL("image/png");
}

export const AVATAR_SIZE = {
  /** Tiny filter/tag chips (14px). */
  chip: 14,
  /** Inline markdown @mentions matching body text line height (15px). */
  text: 15,
  /** Inline composer pills and compact tabs (16px). */
  inline: 16,
  /** Compact pills, status stacks, and card metadata (18px). */
  compact: 18,
  /** Unified standard size for avatar pickers, menu rows, and stacks (20px). */
  control: 20,
  /** Settings member sidebar rows (30px). */
  list: 30,
  /** Chat timeline message rows — intentionally large (36px). */
  message: 36,
  /** Settings member detail hero preview (46px). */
  hero: 46,
} as const;

interface AgentAvatarProps {
  agent?: Pick<Agent, "displayName" | "name" | "avatar" | "color" | "adapter">;
  size?: number;
  showHarnessCorner?: boolean;
}

export function AgentAvatar({
  agent,
  size = AVATAR_SIZE.message,
  showHarnessCorner,
}: AgentAvatarProps) {
  const { uiStyle, presets } = useUIStyle();
  const displayName = agent?.displayName || agent?.name || "A";
  const avatarVal = (agent?.avatar ?? "").trim();
  const adapter = agent?.adapter || "claude";

  let imgSrc = "";
  let text = "";
  let isEmoji = false;

  if (avatarVal === AVATAR_GLYPH_SENTINEL) {
    // Explicit override: always render official CLI brand glyph.
  } else if (
    avatarVal.startsWith("data:image/") ||
    avatarVal.startsWith("http://") ||
    avatarVal.startsWith("https://") ||
    avatarVal.startsWith("/")
  ) {
    imgSrc = avatarVal;
  } else if (avatarVal.startsWith("emoji:")) {
    text = avatarVal.slice(6).trim() || "✦";
    isEmoji = true;
  } else if (avatarVal.startsWith("mono:")) {
    text = avatarVal.slice(5).trim().slice(0, 2);
  } else if (!avatarVal && uiStyle === "catcafe") {
    const preset = findCatCafePreset(presets, adapter);
    if (preset?.avatar) {
      imgSrc = preset.avatar;
    }
  }

  const hasNonGlyphAvatar = Boolean(imgSrc || text);
  const shouldShowCorner =
    hasNonGlyphAvatar &&
    (showHarnessCorner !== undefined ? showHarnessCorner : size >= AVATAR_SIZE.list);
  const radius = Math.max(6, Math.round(size * 0.27));
  const cornerSize = Math.max(11, Math.min(18, Math.round(size * 0.44)));

  return (
    <span className="agent-avatar-wrap" style={{ width: size, height: size }}>
      <span
        className="agent-avatar"
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          background: "var(--subtle)",
          color: "var(--ink-strong)",
          fontSize: isEmoji ? Math.round(size * 0.54) : Math.round(size * 0.38),
        }}
      >
        {imgSrc ? (
          <img src={imgSrc} alt={displayName} />
        ) : text ? (
          <span>{text}</span>
        ) : (
          <HarnessGlyph adapter={adapter} size={Math.round(size * 0.56)} />
        )}
      </span>

      {shouldShowCorner && (
        <span
          className="agent-avatar-corner"
          style={{ width: cornerSize, height: cornerSize }}
          title={getHarnessInfo(adapter).label}
        >
          <HarnessGlyph adapter={adapter} size={Math.round(cornerSize * 0.64)} />
        </span>
      )}
    </span>
  );
}

export function AgentRuntimeBadges({
  msgRuntime,
  modelClassName = "",
}: {
  msgRuntime: ResolvedMessageRuntimeMeta;
  modelClassName?: string;
}) {
  return (
    <span className="msg-runtime-group">
      {msgRuntime.modelBadge && (
        <span
          className={`runtime-model-kbd${modelClassName ? ` ${modelClassName}` : ""}${msgRuntime.isRerouted ? " is-rerouted" : ""}`}
          title={msgRuntime.modelTitle || msgRuntime.modelBadge}
        >
          {msgRuntime.isRerouted && <ArrowLeftRight size={11} aria-hidden="true" />}
          <span>{msgRuntime.modelBadge}</span>
        </span>
      )}
      {msgRuntime.effortBadge && (
        <span
          className={`runtime-effort-kbd is-compact${msgRuntime.effortOverridden ? " is-overridden" : ""}${msgRuntime.isEffortFallback ? " is-rerouted" : ""}`}
          data-effort-tier={msgRuntime.isEffortFallback ? undefined : (msgRuntime.effortTier ?? undefined)}
          title={msgRuntime.effortTitle || msgRuntime.line || msgRuntime.effortBadge}
        >
          {msgRuntime.isEffortFallback && <ArrowLeftRight size={10} aria-hidden="true" />}
          <span>{msgRuntime.effortBadge}</span>
        </span>
      )}
    </span>
  );
}
