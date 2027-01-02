import { createContext } from "react";
import type { Approval, WorkCardRef } from "../lib/api";
import type { FeedbackDraft } from "../lib/feedback";

export const InboxFeedback = createContext<{
  approvalId: string;
  item: WorkCardRef;
  consume: () => void;
} | null>(null);

export interface FeedbackDraftOpener {
  openPrefill: (draft: FeedbackDraft) => void;
  openFeedbackTab: () => void;
}

export const FeedbackDraftOpenerContext = createContext<FeedbackDraftOpener | null>(null);

export interface EvolutionDetailOpenOptions {
  hostId?: string;
  hostName?: string;
}

export const EvolutionDetailOpenerContext = createContext<
  ((approval: Approval, opts?: EvolutionDetailOpenOptions) => void) | null
>(null);
