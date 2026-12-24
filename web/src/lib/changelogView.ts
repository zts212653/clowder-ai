import type {
  ChangelogCategory,
  ChangelogEntry,
  ChangelogItem,
  UpdateReleaseNote,
  UpdateStatus,
} from "./desktopBridge.ts";
import { tr } from "./i18n.ts";

export type ChangelogViewMode = "category" | "version";
export type UpdateModalMode = "update" | "history";

export interface StructuredRelease {
  version: string;
  tag: string;
  name?: string;
  date: string;
  prerelease: boolean;
  items: ChangelogItem[];
  body?: string;
  htmlUrl?: string;
}

export interface CategoryGroupItem {
  text: string;
  version: string;
  tag: string;
  prerelease: boolean;
}

export interface CategoryGroup {
  key: ChangelogCategory;
  label: string;
  items: CategoryGroupItem[];
}

export const CATEGORY_ORDER: readonly { key: ChangelogCategory; label: string }[] = [
  {
    key: "feature",
    get label() {
      return tr("新功能", "Features");
    },
  },
  {
    key: "improvement",
    get label() {
      return tr("改进", "Improvements");
    },
  },
  {
    key: "fix",
    get label() {
      return tr("修复", "Fixes");
    },
  },
];

export const CATEGORY_LABELS: Record<ChangelogCategory, string> = {
  get feature() {
    return tr("新功能", "Features");
  },
  get improvement() {
    return tr("改进", "Improvements");
  },
  get fix() {
    return tr("修复", "Fixes");
  },
};

const DESCRIBE_SUFFIX_RE = /(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$/;

export function cleanVersion(raw?: string | null): string {
  return String(raw ?? "").trim().replace(/^[vV]/, "");
}

export function formatVersionTag(raw?: string | null): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return /^[vV]/.test(s) ? s : `v${s}`;
}

export function formatReleaseDate(raw?: string | null): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s;
}

function isPrereleaseTag(raw?: string | null): boolean {
  const norm = cleanVersion(raw).split("+")[0].replace(DESCRIBE_SUFFIX_RE, "");
  return /^\d+\.\d+(\.\d+)?-[0-9A-Za-z.-]+$/.test(norm);
}

export function defaultChangelogView(mode: UpdateModalMode): ChangelogViewMode {
  return mode === "update" ? "category" : "version";
}

function normalizeCategory(raw: string): ChangelogCategory | null {
  switch (raw.trim().toLowerCase()) {
    case "feature":
    case "features":
    case "new features":
    case "新功能":
      return "feature";
    case "improvement":
    case "improvements":
    case "改进":
    case "优化":
      return "improvement";
    case "fix":
    case "fixes":
    case "修复":
      return "fix";
    default:
      return null;
  }
}

/**
 * Fallback parser for legacy release notes rendered by FormatChangelogEntryMarkdown
 * ("### 新功能\n\n- ..."). Returns an empty list if the markdown is freeform.
 */
export function parseMarkdownChangelogItems(body?: string): ChangelogItem[] {
  const text = String(body ?? "").trim();
  if (!text) return [];
  const items: ChangelogItem[] = [];
  let current: ChangelogCategory | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = normalizeCategory(heading[1]);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet && current) {
      const itemText = bullet[1].trim();
      if (itemText) {
        items.push({ category: current, text: itemText });
      }
      continue;
    }
    // Non-standard content under a recognized section -> bail out so raw Markdown renders safely.
    if (current) {
      return [];
    }
  }
  return items;
}

function sanitizeItems(raw?: ChangelogItem[]): ChangelogItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ChangelogItem[] = [];
  for (const it of raw) {
    const cat = normalizeCategory(String(it?.category ?? ""));
    const txt = String(it?.text ?? "").trim();
    if (cat && txt) out.push({ category: cat, text: txt });
  }
  return out;
}

export function structuredReleasesFromUpdateStatus(status: UpdateStatus): StructuredRelease[] {
  const rawList: UpdateReleaseNote[] =
    status.releases && status.releases.length > 0
      ? status.releases
      : status.latestVersion && status.releaseBody
        ? [
            {
              tag: status.latestVersion,
              name: status.releaseName,
              body: status.releaseBody,
              htmlUrl: status.releaseUrl,
              publishedAt: status.publishedAt,
              prerelease: status.latestPrerelease,
            },
          ]
        : [];

  return rawList
    .map((rel) => {
      const version = cleanVersion(rel.tag);
      const tag = formatVersionTag(rel.tag);
      const explicitItems = sanitizeItems(rel.items);
      const items = explicitItems.length > 0 ? explicitItems : parseMarkdownChangelogItems(rel.body);
      return {
        version,
        tag,
        name: rel.name?.trim(),
        date: formatReleaseDate(rel.publishedAt),
        prerelease: Boolean(rel.prerelease) || isPrereleaseTag(rel.tag),
        items,
        body: rel.body?.trim(),
        htmlUrl: rel.htmlUrl?.trim(),
      };
    })
    .filter((rel) => Boolean(rel.tag));
}

export function structuredReleasesFromEntries(entries: readonly ChangelogEntry[]): StructuredRelease[] {
  return entries
    .map((entry) => {
      const version = cleanVersion(entry.version);
      const tag = formatVersionTag(entry.version);
      return {
        version,
        tag,
        date: formatReleaseDate(entry.date),
        prerelease: isPrereleaseTag(version),
        items: sanitizeItems(entry.items),
      };
    })
    .filter((rel) => Boolean(rel.version) && rel.items.length > 0);
}

export function hasStructuredChangelogItems(releases: readonly StructuredRelease[]): boolean {
  return releases.length > 0 && releases.every((rel) => rel.items.length > 0);
}

export function groupChangelogByCategory(releases: readonly StructuredRelease[]): CategoryGroup[] {
  const buckets: Record<ChangelogCategory, CategoryGroupItem[]> = {
    feature: [],
    improvement: [],
    fix: [],
  };
  for (const rel of releases) {
    for (const item of rel.items) {
      if (buckets[item.category]) {
        buckets[item.category].push({
          text: item.text,
          version: rel.version,
          tag: rel.tag || formatVersionTag(rel.version),
          prerelease: rel.prerelease,
        });
      }
    }
  }
  return CATEGORY_ORDER
    .map((spec) => ({ ...spec, items: buckets[spec.key] }))
    .filter((group) => group.items.length > 0);
}

export function formatChangelogSummary(options: {
  totalReleases: number;
  displayedReleases: number;
  rangeStart?: string | null;
  rangeEnd?: string | null;
}): string {
  const { totalReleases, displayedReleases } = options;
  if (displayedReleases <= 0) return "";
  const start = cleanVersion(options.rangeStart);
  const end = cleanVersion(options.rangeEnd);
  const range =
    start && end
      ? start === end
        ? `v${end}`
        : `v${start} – v${end}`
      : end
        ? `v${end}`
        : "";
  if (totalReleases > displayedReleases) {
    return tr(
      `${totalReleases} 个版本 · 显示最新 ${displayedReleases} 个${range ? `，${range}` : ""}`,
      `${totalReleases} releases · showing latest ${displayedReleases}${range ? `, ${range}` : ""}`,
    );
  }
  return tr(
    `${displayedReleases} 个版本${range ? ` · ${range}` : ""}`,
    `${displayedReleases} ${displayedReleases === 1 ? "release" : "releases"}${range ? ` · ${range}` : ""}`,
  );
}

/** Splits backtick inline code spans (e.g. `clowder handoff`) for clean lightweight rendering. */
export function splitInlineCode(text: string): Array<{ text: string; code: boolean }> {
  const parts: Array<{ text: string; code: boolean }> = [];
  const re = /`([^`\n]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parts.push({ text: text.slice(last, m.index), code: false });
    }
    parts.push({ text: m[1], code: true });
    last = re.lastIndex;
  }
  if (last < text.length) {
    parts.push({ text: text.slice(last), code: false });
  }
  return parts.length > 0 ? parts : [{ text, code: false }];
}
