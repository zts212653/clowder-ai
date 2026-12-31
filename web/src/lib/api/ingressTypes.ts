export type EventMode = "wake" | "record" | "notify";

export interface EventMeta {
  sourceId: string;
  sourceName?: string;
  eventType?: string;
  title?: string;
  url?: string;
  externalId?: string;
  topicKey?: string;
  mode?: EventMode;
  local?: boolean;
}

export interface IngressSource {
  id: string;
  name: string;
  tokenPrefix?: string;
  hasToken: boolean;
  hasHmacSecret: boolean;
  defaultProjectId?: string;
  defaultTopicId?: string;
  defaultTargets?: string[];
  defaultMode: EventMode;
  maxWakesPerHour: number;
  enabled: boolean;
  relayEnabled: boolean;
  relayWebhookUrl?: string;
  wakePattern?: string;
  wakeCooldownSec?: number;
  wakeCheckCmd?: string;
  wakeCheckTimeoutSec?: number;
  wakeFallbackMode?: EventMode;
  lastEventAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IngressSourcesResponse {
  sources: IngressSource[];
  relayAvailable: boolean;
  relayConnected: boolean;
  relayBaseUrl?: string;
}
