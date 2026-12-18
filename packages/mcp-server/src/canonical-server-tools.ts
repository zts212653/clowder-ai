import { buildCanonicalToolRegistry, type CanonicalToolSources } from './canonical-tool-registry.js';
import { consoleThemeTools } from './tools/console-theme-tools.js';
import { homeActionTools } from './tools/home-action-tools.js';
import {
  artifactReviewTools,
  audioTools,
  autoDreamTools,
  callbackTools,
  contentEditorTools,
  contentModificationTools,
  developmentReturnTools,
  developmentWorkTools,
  entrustedWorkReadTools,
  eventMemoryTools,
  evidenceTools,
  externalRuntimeSessionCallbackTools,
  externalRuntimeSessionReadTools,
  fileSliceTools,
  homeStateTools,
  hubActionTools,
  libraryLifecycleTools,
  limbTools,
  perspectiveTools,
  pluginManagementTools,
  realtimeCompanionTools,
  recallMetricsTools,
  richBlockRulesTools,
  runtimeInteractionTools,
  scheduleTools,
  sessionChainTools,
  shellTools,
  signalStudyTools,
  signalsTools,
  skillConsumptionTools,
  suggestionTools,
  workTools,
} from './tools/index.js';
import { liveMeetingTools } from './tools/live-meeting-tools.js';
import { memberImageTools } from './tools/member-image-tools.js';
import { pageActionTools } from './tools/page-action-tools.js';
import { readMemoryTools } from './tools/read-memory-tools.js';
import { rememberTools } from './tools/remember-tool.js';
import { watcherTools } from './tools/watcher-tools.js';

export const CANONICAL_TOOL_SOURCES = {
  collab: [
    ...watcherTools,
    ...callbackTools,
    ...autoDreamTools,
    ...contentEditorTools,
    ...artifactReviewTools,
    ...contentModificationTools,
    ...workTools,
    ...externalRuntimeSessionCallbackTools,
    ...hubActionTools,
    ...pageActionTools,
    ...homeActionTools,
    ...liveMeetingTools,
    ...memberImageTools,
    ...consoleThemeTools,
    ...skillConsumptionTools,
    ...entrustedWorkReadTools,
    ...developmentWorkTools,
    ...developmentReturnTools,
    ...suggestionTools,
    ...eventMemoryTools,
    ...richBlockRulesTools,
    ...runtimeInteractionTools,
    ...scheduleTools,
    ...homeStateTools,
    ...shellTools,
    ...pluginManagementTools,
  ],
  memory: [
    ...readMemoryTools,
    ...rememberTools,
    ...recallMetricsTools,
    ...evidenceTools,
    ...externalRuntimeSessionReadTools,
    ...fileSliceTools,
    ...libraryLifecycleTools,
    ...perspectiveTools,
    ...sessionChainTools,
  ],
  signals: [...signalsTools, ...signalStudyTools],
  limb: [...limbTools],
  audio: [...audioTools, ...realtimeCompanionTools],
} as const satisfies CanonicalToolSources;

/** The only executable catalog. Every other server/profile view is derived from this registry. */
export const CANONICAL_TOOL_REGISTRY = buildCanonicalToolRegistry(CANONICAL_TOOL_SOURCES);
