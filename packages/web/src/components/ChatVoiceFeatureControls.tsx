'use client';

import { ChatVoiceFeatureControlsV2 } from './ChatVoiceFeatureControlsV2';

interface ChatVoiceFeatureControlsProps {
  threadId?: string;
  defaultCatId: string;
  disabled?: boolean;
}

export function ChatVoiceFeatureControls(props: ChatVoiceFeatureControlsProps) {
  return <ChatVoiceFeatureControlsV2 {...props} />;
}
