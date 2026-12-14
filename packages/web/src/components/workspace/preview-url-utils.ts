import { deploymentDefaults } from '@cat-cafe/shared';

/**
 * F120: Preview URL parsing + Clowder AI Hub URL detection.
 * Extracted as pure function for testability.
 */

/** Paths that indicate a Clowder AI Hub page (not a dev server app) */
const HUB_PATH_PATTERNS = [/^\/thread\//, /^\/api\//, /^\/settings\/?/];

/** F322 v2: typed issue codes so each presentation can render its own copy. */
export type PreviewUrlIssueCode =
  | 'invalid_url'
  | 'hub_page'
  | 'unsupported_file'
  | 'workspace_file_outside';

export interface ParsePreviewUrlOptions {
  /** Authorized workspace roots, used only to explain a clearly external absolute path. */
  workspaceRoots?: readonly string[];
}

export interface ParsedPreviewUrl {
  valid: boolean;
  port?: number;
  path?: string;
  /** Workspace-relative or absolute HTML path, validated again by the Host before any read. */
  filePath?: string;
  error?: string;
  errorCode?: PreviewUrlIssueCode;
  /** Non-blocking warning: URL looks like a Clowder AI Hub page */
  warning?: string;
  warningCode?: PreviewUrlIssueCode;
}

const MESSAGES = {
  zh: {
    invalid_url: '请输入有效的本地服务地址（如 `localhost:5173`）或当前工作区内的 `.html` 文件路径',
    unsupported_file: '仅支持预览 `.html` 或 `.htm` 文件',
    workspace_file_outside: '仅支持预览当前已授权工作区内的 HTML 文件',
    hub_page:
      `该地址看起来是 ${deploymentDefaults.brand.displayName} Hub 页面，而不是本地开发服务。` +
      '预览用于 Vite、Next.js 等本地开发服务。',
  },
  en: {
    invalid_url:
      'Enter a valid localhost URL (e.g. localhost:5173) or an .html file path inside the current workspace',
    unsupported_file: 'Only .html or .htm files can be previewed',
    workspace_file_outside: 'Only HTML files inside the currently authorized workspace can be previewed',
    hub_page:
      `This URL looks like a ${deploymentDefaults.brand.displayName} Hub page, not a dev server. ` +
      'Preview is designed for dev servers (Vite, Next.js, etc.).',
  },
} as const;

/** Localized preview copy; the default follows the app's Chinese UI. */
export function previewUrlMessage(code: PreviewUrlIssueCode, locale = 'zh'): string {
  return (locale.toLowerCase().startsWith('zh') ? MESSAGES.zh : MESSAGES.en)[code];
}

const HTML_EXTENSION = /\.html?$/i;
const LOCALHOST_URL = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|::1):(\d+)(\/.*)?$/;
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;
const UNC_ABSOLUTE = /^\\\\/;
const LOOKS_LIKE_FILE = /(?:[\\/]|\.[a-z0-9]{1,8})$/i;

function unquote(input: string) {
  return input.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

/** `file:///G:/x/foo.html`, `file:///home/me/foo.html` → a desktop path. */
function fileUrlPath(input: string): string | undefined {
  if (!/^file:\/\//i.test(input)) return undefined;
  try {
    const url = new URL(input);
    const decoded = decodeURIComponent(url.pathname);
    // Windows file URLs keep the drive in the pathname: /G:/x → G:/x
    return /^\/[a-zA-Z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return undefined;
  }
}

function normalizeForCompare(path: string) {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
}

function underRoot(path: string, root: string) {
  const candidate = normalizeForCompare(path);
  const base = normalizeForCompare(root);
  return Boolean(base) && (candidate === base || candidate.startsWith(base + '/'));
}

function relativeToRoot(path: string, root: string) {
  const splashed = path.replace(/\\/g, '/');
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return splashed.slice(base.length).replace(/^\/+/, '');
}

function filePreview(
  path: string,
  options: ParsePreviewUrlOptions,
): ParsedPreviewUrl {
  if (!HTML_EXTENSION.test(path)) {
    return { valid: false, error: previewUrlMessage('unsupported_file'), errorCode: 'unsupported_file' };
  }
  const absolute = WINDOWS_ABSOLUTE.test(path) || UNC_ABSOLUTE.test(path) || path.startsWith('/');
  const roots = options.workspaceRoots ?? [];
  if (absolute) {
    const root = roots.find((candidate) => underRoot(path, candidate));
    if (roots.length > 0 && !root) {
      return {
        valid: false,
        error: previewUrlMessage('workspace_file_outside'),
        errorCode: 'workspace_file_outside',
      };
    }
    // An absolute path inside an authorized root is sent as a workspace-relative locator.
    return { valid: true, filePath: root ? relativeToRoot(path, root) : path };
  }
  return { valid: true, filePath: path.replace(/^\.\//, '') };
}

export function parsePreviewUrl(input: string, options: ParsePreviewUrlOptions = {}): ParsedPreviewUrl {
  const address = unquote(input);
  if (!address) {
    return { valid: false, error: previewUrlMessage('invalid_url'), errorCode: 'invalid_url' };
  }

  const match = address.match(LOCALHOST_URL);
  if (match) {
    const port = Number.parseInt(match[1], 10);
    const path = match[2] ?? '/';

    let warning: string | undefined;
    for (const pattern of HUB_PATH_PATTERNS) {
      if (pattern.test(path)) {
        warning = previewUrlMessage('hub_page');
        break;
      }
    }

    return { valid: true, port, path, warning, warningCode: warning ? 'hub_page' : undefined };
  }

  const fromFileUrl = fileUrlPath(address);
  if (fromFileUrl) return filePreview(fromFileUrl, options);

  if (WINDOWS_ABSOLUTE.test(address) || UNC_ABSOLUTE.test(address) || address.startsWith('/')) {
    return filePreview(address, options);
  }

  // A bare relative path such as `foo.html` or `docs/demo.htm`.
  if (HTML_EXTENSION.test(address) || (LOOKS_LIKE_FILE.test(address) && /[\\/]/.test(address))) {
    return filePreview(address, options);
  }

  return { valid: false, error: previewUrlMessage('invalid_url'), errorCode: 'invalid_url' };
}
