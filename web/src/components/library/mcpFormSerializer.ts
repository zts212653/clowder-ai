import type { LibraryMCPServer } from "../../lib/api";
import { tr } from "../../lib/i18n.ts";
import { editLibraryScope } from "../../lib/librarySelection.ts";

export type McpEditableField =
  | "name"
  | "transport"
  | "command"
  | "args"
  | "env"
  | "url"
  | "headers"
  | "note"
  | "local"
  | "scope";

export type McpDirtyFields = Partial<Record<McpEditableField, true>>;

export interface McpFormState {
  editingName: string | null;
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  argsText: string;
  url: string;
  envText: string;
  headersText: string;
  note: string;
  local: boolean;
  scope: { agents: string[]; allAgents: boolean };
}

export type ParseKVResult =
  | { ok: true; value: Record<string, string> }
  | { ok: false; line: number; error: string };

export type ResolveMcpPayloadResult =
  | { ok: true; payload: LibraryMCPServer }
  | { ok: false; field: "env" | "headers"; line: number; error: string };

export const EMPTY_MCP_FORM: McpFormState = {
  editingName: null,
  name: "",
  transport: "stdio",
  command: "",
  argsText: "",
  url: "",
  envText: "",
  headersText: "",
  note: "",
  local: false,
  scope: { agents: [], allAgents: false },
};

function defineOwnKV(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneMapExact(map?: Record<string, string>): Record<string, string> | undefined {
  if (!map) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    defineOwnKV(out, k, v);
  }
  return out;
}

export function formatKVLines(map?: Record<string, string>): string {
  if (!map) return "";
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function hasMultilineValue(s?: string): boolean {
  return Boolean(s && (s.includes("\n") || s.includes("\r")));
}

/**
 * Returns true when a KV map contains entries that cannot round-trip losslessly
 * through the line editor (multiline keys/values, empty keys, keys with leading/
 * trailing whitespace, keys containing "=", or keys starting with "#").
 */
export function hasNonLosslessKV(map?: Record<string, string>): boolean {
  if (!map) return false;
  return Object.entries(map).some(
    ([k, v]) =>
      hasMultilineValue(k) ||
      hasMultilineValue(v) ||
      k === "" ||
      k.trim() !== k ||
      k.trimStart().startsWith("#") ||
      k.includes("="),
  );
}

export function hasMultilineArgs(args?: string[]): boolean {
  if (!args) return false;
  return args.some((a) => hasMultilineValue(a));
}

/**
 * Parse one argument per line while preserving leading/trailing whitespace and
 * intermediate empty arguments.
 */
export function parseArgsLines(raw: string): string[] {
  const norm = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (norm === "") return [];
  return norm.split("\n");
}

/**
 * Single strict, lossless KEY=VALUE parser shared by create and edit flows.
 * - Blank lines and pure "# comment" lines (without "=") are ignored.
 * - Lines missing "=", ambiguous "#...=..." lines, empty keys, keys with
 *   leading/trailing whitespace, and duplicate keys fail with a 1-based line number.
 * - Values preserve leading/trailing whitespace, internal "=", and empty values.
 * - Special keys like "__proto__" and "constructor" are stored as own properties.
 */
export function parseKVLinesStrict(raw: string, fieldLabel = "KV"): ParseKVResult {
  const out: Record<string, string> = {};
  const norm = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = norm.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line.trim() === "") continue;
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith("#")) {
      if (line.includes("=")) {
        return {
          ok: false,
          line: lineNo,
          error: tr(
            `${fieldLabel} 第 ${lineNo} 行歧义：以 # 开头但包含 "="，无法判断是注释还是键值对。`,
            `${fieldLabel} line ${lineNo} is ambiguous: starts with # and contains "=", cannot tell whether it is a comment or a key-value pair.`,
          ),
        };
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) {
      return {
        ok: false,
        line: lineNo,
        error: tr(
          `${fieldLabel} 第 ${lineNo} 行缺少 "="（暂不支持多行值，请使用单行 KEY=VALUE）。`,
          `${fieldLabel} line ${lineNo} is missing "=" (multiline values are not supported; use single-line KEY=VALUE).`,
        ),
      };
    }
    const key = line.slice(0, eq);
    if (key.trim() === "") {
      return {
        ok: false,
        line: lineNo,
        error: tr(
          `${fieldLabel} 第 ${lineNo} 行键名不能为空。`,
          `${fieldLabel} line ${lineNo} has an empty key.`,
        ),
      };
    }
    if (key !== key.trim()) {
      return {
        ok: false,
        line: lineNo,
        error: tr(
          `${fieldLabel} 第 ${lineNo} 行键名首尾包含空白字符，请去掉空白后重试。`,
          `${fieldLabel} line ${lineNo} has leading or trailing whitespace in the key; remove it and retry.`,
        ),
      };
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      return {
        ok: false,
        line: lineNo,
        error: tr(
          `${fieldLabel} 第 ${lineNo} 行存在重复键名 "${key}"。`,
          `${fieldLabel} line ${lineNo} has duplicate key "${key}".`,
        ),
      };
    }
    defineOwnKV(out, key, line.slice(eq + 1));
  }
  return { ok: true, value: out };
}

export function buildMcpFormState(
  mode: "new" | "edit",
  server?: LibraryMCPServer,
): McpFormState {
  if (mode === "edit" && server) {
    return {
      editingName: server.name,
      name: server.name,
      transport: server.transport === "http" || server.transport === "sse" ? server.transport : "stdio",
      command: server.command ?? "",
      argsText: (server.args ?? []).join("\n"),
      url: server.url ?? "",
      envText: formatKVLines(server.env),
      headersText: formatKVLines(server.headers),
      note: server.note ?? "",
      local: Boolean(server.local),
      scope: editLibraryScope(server),
    };
  }
  return { ...EMPTY_MCP_FORM, scope: { agents: [], allAgents: true } };
}

function normalizeTransport(raw?: string): "stdio" | "http" | "sse" {
  return raw === "http" || raw === "sse" ? raw : "stdio";
}

/**
 * Strictly validate and build the API payload for create or edit.
 * In edit mode, untouched fields are copied verbatim from the GET baseline so
 * unrelated edits (e.g. changing note) never truncate multiline values, drop
 * special keys like "#X-Key" / "__proto__", trim whitespace, or drop empty args.
 */
export function resolveMcpServerPayload(
  form: McpFormState,
  existing?: LibraryMCPServer,
  dirty: McpDirtyFields = {},
): ResolveMcpPayloadResult {
  if (!form.editingName || !existing) {
    if (form.transport === "stdio") {
      const envRes = parseKVLinesStrict(form.envText, tr("环境变量", "Environment"));
      if (!envRes.ok) {
        return { ok: false, field: "env", line: envRes.line, error: envRes.error };
      }
      return {
        ok: true,
        payload: {
          name: form.name.trim(),
          pluginId: existing?.pluginId,
          transport: form.transport,
          command: form.command.trim(),
          args: parseArgsLines(form.argsText),
          env: envRes.value,
          url: undefined,
          headers: undefined,
          ...form.scope,
          startupTimeout: existing?.startupTimeout,
          callTimeout: existing?.callTimeout,
          disabled: existing?.disabled,
          pausedAgents: existing?.pausedAgents ? [...existing.pausedAgents] : undefined,
          routeMode: existing?.routeMode,
          note: form.note.trim() || undefined,
          local: form.local,
        },
      };
    }
    const hdrRes = parseKVLinesStrict(form.headersText, tr("请求头", "Headers"));
    if (!hdrRes.ok) {
      return { ok: false, field: "headers", line: hdrRes.line, error: hdrRes.error };
    }
    return {
      ok: true,
      payload: {
        name: form.name.trim(),
        pluginId: existing?.pluginId,
        transport: form.transport,
        command: undefined,
        args: undefined,
        env: undefined,
        url: form.url.trim(),
        headers: hdrRes.value,
        ...form.scope,
        startupTimeout: existing?.startupTimeout,
        callTimeout: existing?.callTimeout,
        disabled: existing?.disabled,
        pausedAgents: existing?.pausedAgents ? [...existing.pausedAgents] : undefined,
        routeMode: existing?.routeMode,
        note: form.note.trim() || undefined,
        local: form.local,
      },
    };
  }

  const prevTransport = normalizeTransport(existing.transport);
  const nextTransport = dirty.transport ? form.transport : prevTransport;
  const switchedFamily = (prevTransport === "stdio") !== (nextTransport === "stdio");

  const payload: LibraryMCPServer = {
    ...existing,
    name: dirty.name ? form.name.trim() : existing.name,
    transport: nextTransport,
    agents: dirty.scope ? [...form.scope.agents] : [...(existing.agents ?? [])],
  };
  if (existing.pausedAgents) payload.pausedAgents = [...existing.pausedAgents];
  if (dirty.scope) payload.allAgents = form.scope.allAgents;
  if (dirty.local) payload.local = form.local;
  if (dirty.note) payload.note = form.note.trim() || undefined;

  if (nextTransport === "stdio") {
    payload.command = dirty.command || switchedFamily ? form.command.trim() : existing.command;
    payload.args = dirty.args || switchedFamily
      ? parseArgsLines(form.argsText)
      : existing.args
        ? [...existing.args]
        : undefined;
    if (dirty.env || switchedFamily) {
      const envRes = parseKVLinesStrict(form.envText, tr("环境变量", "Environment"));
      if (!envRes.ok) {
        return { ok: false, field: "env", line: envRes.line, error: envRes.error };
      }
      payload.env = envRes.value;
    } else {
      payload.env = cloneMapExact(existing.env);
    }
    if (switchedFamily) {
      payload.url = undefined;
      payload.headers = undefined;
    }
  } else {
    if (switchedFamily) {
      payload.command = undefined;
      payload.args = undefined;
      payload.env = undefined;
    }
    payload.url = dirty.url || switchedFamily ? form.url.trim() : existing.url;
    if (dirty.headers || switchedFamily) {
      const hdrRes = parseKVLinesStrict(form.headersText, tr("请求头", "Headers"));
      if (!hdrRes.ok) {
        return { ok: false, field: "headers", line: hdrRes.line, error: hdrRes.error };
      }
      payload.headers = hdrRes.value;
    } else {
      payload.headers = cloneMapExact(existing.headers);
    }
  }

  return { ok: true, payload };
}
