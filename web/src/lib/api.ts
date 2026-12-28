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

export * from "./api/topics.ts";
export {
  FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX,
  isFriendThreadTopic,
  isSocialFriendMailTopic,
  isSocialSidebarTopic,
} from "./friendPrivacy.ts";
export * from "./api/workspace.ts";
export * from "./api/accounts.ts";
export * from "./api/works.ts";
export * from "./api/library.ts";
export * from "./api/usage.ts";
export * from "./api/friends.ts";
export * from "./api/social.ts";
export * from "./api/groups.ts";
export * from "./api/stickers.ts";
export * from "./api/system.ts";
export * from "./api/sse.ts";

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
