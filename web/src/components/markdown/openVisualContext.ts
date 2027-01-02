import { createContext } from "react";
import type { PreviewTab } from "../../lib/workbenchTabs";

export const OpenVisualContext = createContext<
  ((tab: Extract<PreviewTab, { kind: "visual" }>) => void) | null
>(null);
