import type { LegacyDetectResponse } from "../../lib/api/systemTypes";

export function shouldShowSettingsLegacyMigration(detected: LegacyDetectResponse | undefined, manualRequested: boolean) {
  return Boolean(manualRequested || detected?.found === true || detected?.lastTopicId?.trim());
}
