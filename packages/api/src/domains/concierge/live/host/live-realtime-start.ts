import type { LiveNativeClient } from '../companion/live-native-port.js';
import { liveInitialItems, liveRealtimePrompt } from '../live-conversation-context.js';

export function startLiveRealtime(input: {
  client: LiveNativeClient;
  nativeThreadId: string;
  offer: string;
  conversation: string;
  catId: string;
  householdToolsEnabled?: boolean;
  compositionInstructions?: string;
}): Promise<unknown> {
  return input.client.request('thread/realtime/start', {
    threadId: input.nativeThreadId,
    version: 'v3',
    transport: { type: 'webrtc', sdp: input.offer },
    outputModality: 'audio',
    includeStartupContext: false,
    clientManagedHandoffs: true,
    codexResponseHandoffMode: 'commentary',
    prompt: liveRealtimePrompt({
      catId: input.catId,
      householdToolsEnabled: input.householdToolsEnabled,
      compositionInstructions: input.compositionInstructions,
    }),
    initialItems: liveInitialItems(input.conversation),
  });
}
