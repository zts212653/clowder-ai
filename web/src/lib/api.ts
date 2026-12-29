// catscoop:allow type-only star re-exports; all runtime exports below are named explicitly
export type {
  ChangelogCategory,
  ChangelogEntry,
  ChangelogItem,
  ChangelogResponse,
  DesktopUpdateState,
  UpdateChannel,
  UpdateProgress,
  UpdateProgressEvent,
  UpdateProgressPhase,
  UpdateReleaseNote,
  UpdateStatus,
  UpdateTarget,
} from "./desktopBridge.ts";

export {
  ApiError,
  formatUIStyleSaveError,
  isBackendReachabilityError,
  subscribeApiNetworkErrors,
} from "./api/client.ts";
export type { ReqOptions } from "./api/client.ts";

export {
  FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX,
  isFriendThreadTopic,
  isSocialChatTopic,
  isSocialFriendMailTopic,
  isSocialSidebarTopic,
} from "./friendPrivacy.ts";

export type * from "./api/topics.ts";
export type * from "./api/workspace.ts";
export type * from "./api/accounts.ts";
export type * from "./api/works.ts";
export type * from "./api/library.ts";
export type * from "./api/usage.ts";
export type * from "./api/friends.ts";
export type * from "./api/social.ts";
export type * from "./api/groups.ts";
export type * from "./api/stickers.ts";
export type * from "./api/system.ts";
export type * from "./api/sse.ts";

export { STATUS_META, topicsApi } from "./api/topics.ts";
export {
  COMPANION_TOPIC_EXTERNAL_KEY,
  FRIEND_TOPIC_EXTERNAL_KEY_PREFIX,
  GROUP_TOPIC_EXTERNAL_KEY_PREFIX,
  isAgentReady,
  isCompanionDailyTopic,
  isFriendTopic,
} from "./api/topicsTypes.ts";
export {
  terminalWebSocketUrl,
  topicFileDownloadUrl,
  topicFileRawUrl,
  topicVisualUrl,
  workspaceApi,
} from "./api/workspace.ts";
export { accountsApi } from "./api/accounts.ts";
export {
  workHTMLPreviewUrl,
  workVersionCoverUrl,
  workVersionRawUrl,
  worksApi,
} from "./api/works.ts";
export { libraryApi } from "./api/library.ts";
export { usageApi, usageRequestsCsvUrl } from "./api/usage.ts";
export { friendsApi } from "./api/friends.ts";
export { socialApi } from "./api/social.ts";
export {
  groupCatToAgent,
  groupIdFromTopic,
  groupsApi,
  isAutoAuthorizedGroupReply,
  isGroupTopic,
  parseGroupEventMeta,
  parseGroupFileAttachmentUrl,
} from "./api/groups.ts";
export {
  getCachedStickers,
  hasLoadedStickers,
  stickersApi,
  subscribeStickers,
} from "./api/stickers.ts";
export { systemApi } from "./api/system.ts";
export {
  reconnectGlobalEvents,
  resetGlobalEventsForTest,
  subscribeGlobalEvents,
  subscribeTopicEvents,
} from "./api/sse.ts";

import { fetchAttachment } from "./api/client.ts";
import { accountsApi } from "./api/accounts.ts";
import { friendsApi } from "./api/friends.ts";
import { groupsApi } from "./api/groups.ts";
import { stickersApi } from "./api/stickers.ts";
import { socialApi } from "./api/social.ts";
import { libraryApi } from "./api/library.ts";
import { systemApi } from "./api/system.ts";
import { topicsApi } from "./api/topics.ts";
import { usageApi } from "./api/usage.ts";
import { worksApi } from "./api/works.ts";
import { workspaceApi } from "./api/workspace.ts";

export const api = {
  fetchAttachment,
  ...systemApi,
  ...topicsApi,
  ...workspaceApi,
  ...accountsApi,
  ...worksApi,
  ...libraryApi,
  ...usageApi,
  ...friendsApi,
  ...socialApi,
  ...groupsApi,
  ...stickersApi,
};
