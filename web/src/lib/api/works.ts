import { req } from "./client.ts";

export type WorkKind = "html" | "image" | "doc" | "media";

export interface WorkImageItem {
  name: string;
  mime: string;
  size: number;
}

export type WorkTarget = { item: number; bundle?: never } | { bundle: "zip"; item?: never };

function selection(target?: WorkTarget) {
  return target ? target.bundle ? "bundle=zip" : "item=" + target.item : "";
}

export interface WorkCardRef {
  itemCount?: number;
  agentName?: string;
  workId: string;
  slug: string;
  title: string;
  kind: WorkKind;
  version: number;
  fileName: string;
  note?: string;
}

export interface WorkVersion {
  itemCount?: number;
  items?: WorkImageItem[];
  id: string;
  workId: string;
  version: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  note?: string;
  excerpt?: string;
  sourcePath?: string;
  messageId?: string;
  agentId?: string;
  agentName?: string;
  rawUrl?: string;
  createdAt: string;
}

export interface Work {
  id: string;
  slug: string;
  title: string;
  kind: WorkKind;
  topicId?: string;
  topicTitle?: string;
  projectName?: string;
  agentId?: string;
  agentName?: string;
  latestVersion: number;
  latest?: WorkVersion;
  versions?: WorkVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkDownloadResult {
  ok: boolean;
  path: string;
  index: number;
}

export interface WorkCover {
  kind: "pptx" | "none";
  slideCount?: number;
  title?: string;
  subtitle?: string;
  bg?: string;
}

export interface WorkShareRequest {
  targetKind: "friend" | "group";
  targetId: string;
  version?: number;
  text?: string;
  cat?: string;
  topicId?: string;
  directHuman?: boolean;
}

export interface WorkShareResult {
  ok?: boolean;
  status: "sent" | "pending_approval";
  targetKind: "friend" | "group";
  targetId: string;
  targetName: string;
  groupId?: string;
  topicId?: string;
  via?: string;
  seq?: number;
  files?: number;
  workId?: string;
  version?: number;
  approvalId?: string;
  offline?: boolean;
  error?: string;
}

export function workVersionRawUrl(workId: string, version: number, download = false, target?: WorkTarget): string {
  const base = `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/raw`;
  const query = [download && "download=1", selection(target)].filter(Boolean).join("&");
  return query ? base + "?" + query : base;
}

export function workVersionCoverUrl(workId: string, version: number): string {
  return `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/cover`;
}

// raw 响应带 immutable 缓存，HTML 预览用固定参数区分旧 CSP 缓存。
export function workHTMLPreviewUrl(workId: string, version: number): string {
  return `${workVersionRawUrl(workId, version)}?csp=2`;
}

export const worksApi = {
  // Works (global versioned deliverable library)
  listWorks: (opts?: { topicId?: string; kind?: WorkKind | ""; q?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.topicId) qs.set("topicId", opts.topicId);
    if (opts?.kind) qs.set("kind", opts.kind);
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<{ works: Work[] }>(`/api/v1/works${tail}`);
  },
  getWork: (idOrSlug: string, hostId?: string) =>
    req<Work>(`/api/v1/works/${encodeURIComponent(idOrSlug)}`, undefined, hostId),
  getWorkVersionCover: (workId: string, version: number, hostId?: string) =>
    req<WorkCover>(workVersionCoverUrl(workId, version), undefined, hostId),
  updateWorkTitle: (id: string, title: string) =>
    req<Work>(`/api/v1/works/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  deleteWork: (id: string) =>
    req<{ deleted: boolean; id: string }>(`/api/v1/works/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  downloadWorkVersion: (workId: string, version: number, target?: WorkTarget) =>
    req<WorkDownloadResult>(
      `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/download${target ? "?" + selection(target) : ""}`,
      { method: "POST" },
    ),
  revealWorkDownload: (workId: string, version: number, index: number, target?: WorkTarget) =>
    req<{ ok: boolean }>(
      `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/download/reveal`,
      { method: "POST", body: JSON.stringify({ index, ...target }) },
    ),
  shareWork: (workId: string, payload: WorkShareRequest) =>
    req<WorkShareResult>(`/api/v1/works/${encodeURIComponent(workId)}/share`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
