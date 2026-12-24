import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryMCPServer } from "../src/lib/api";
import { setActiveLocale } from "../src/lib/i18n.ts";
import {
  buildMcpFormState,
  formatKVLines,
  hasMultilineArgs,
  hasNonLosslessKV,
  parseArgsLines,
  parseKVLinesStrict,
  resolveMcpServerPayload,
} from "../src/components/library/mcpFormSerializer.ts";

function sampleStdioServer(): LibraryMCPServer {
  const env: Record<string, string> = {};
  Object.defineProperty(env, "PRIVATE_KEY", { value: "line1\nline2", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "DB_PASS", { value: " abc ", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "EMPTY_VAL", { value: "", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "#X-Key", { value: "hash-val", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "__proto__", { value: "proto-val", enumerable: true, writable: true, configurable: true });
  return {
    name: "sample-stdio",
    pluginId: "plugin-abc",
    transport: "stdio",
    command: "npx",
    args: ["--label", "", "--next"],
    env,
    agents: ["claude", "codex"],
    allAgents: false,
    startupTimeout: 15,
    callTimeout: 45,
    local: true,
    disabled: false,
    pausedAgents: ["dsh"],
    note: "original note",
    routeMode: "direct",
  };
}

test("editing only note preserves untouched multiline env, padded secret, special keys, empty args and hidden fields", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    note: "updated note",
  };
  const resolved = resolveMcpServerPayload(form, existing, { note: true });
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.payload, {
    ...existing,
    note: "updated note",
  });
  assert.equal(Object.getOwnPropertyDescriptor(resolved.payload.env!, "__proto__")?.value, "proto-val");
  assert.equal(resolved.payload.env!["#X-Key"], "hash-val");
  assert.notEqual(resolved.payload.args, existing.args);
  assert.notEqual(resolved.payload.env, existing.env);
  assert.notEqual(resolved.payload.agents, existing.agents);
  assert.notEqual(resolved.payload.pausedAgents, existing.pausedAgents);
});

test("editing one field only updates that field while leaving others verbatim", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    command: "node",
    local: false,
  };
  const resolved = resolveMcpServerPayload(form, existing, { command: true, local: true });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.payload.command, "node");
  assert.equal(resolved.payload.local, false);
  assert.deepEqual(resolved.payload.args, existing.args);
  assert.deepEqual(resolved.payload.env, existing.env);
  assert.equal(resolved.payload.note, existing.note);
  assert.equal(resolved.payload.pluginId, existing.pluginId);
  assert.equal(resolved.payload.startupTimeout, existing.startupTimeout);
  assert.equal(resolved.payload.callTimeout, existing.callTimeout);
  assert.deepEqual(resolved.payload.pausedAgents, existing.pausedAgents);
  assert.equal(resolved.payload.routeMode, existing.routeMode);
});

test("parseArgsLines preserves whitespace and intermediate empty entries", () => {
  assert.deepEqual(parseArgsLines("--label\r\n\r\n--next"), ["--label", "", "--next"]);
  assert.deepEqual(parseArgsLines(""), []);
});

test("parseKVLinesStrict accepts valid lines losslessly and keeps special keys as own properties", () => {
  const res = parseKVLinesStrict(
    "\n# comment line\nDB_PASS= abc \r\nTOKEN=a=b=c\r\nEMPTY=\r\n__proto__=proto-v\r\nconstructor=ctor-v\n",
    "环境变量",
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.DB_PASS, " abc ");
  assert.equal(res.value.TOKEN, "a=b=c");
  assert.equal(res.value.EMPTY, "");
  assert.equal(Object.prototype.hasOwnProperty.call(res.value, "__proto__"), true);
  assert.equal(Object.getOwnPropertyDescriptor(res.value, "__proto__")?.value, "proto-v");
  assert.equal(Object.prototype.hasOwnProperty.call(res.value, "constructor"), true);
  assert.equal(res.value.constructor, "ctor-v");

  const roundTripped = parseKVLinesStrict(formatKVLines(res.value), "环境变量");
  assert.equal(roundTripped.ok, true);
  assert.deepEqual(roundTripped.value, res.value);
});

test("parseKVLinesStrict rejects missing '=', ambiguous '#...=', empty key, padded key, and duplicate key with line numbers", () => {
  const cases: { name: string; input: string; line: number }[] = [
    { name: "pasted multiline continuation", input: "PRIVATE_KEY=line1\nline2\nOTHER= a ", line: 2 },
    { name: "ambiguous hash with equals", input: "A=1\n#X-Key=val", line: 2 },
    { name: "empty key", input: "=value", line: 1 },
    { name: "blank key", input: "   =value", line: 1 },
    { name: "leading whitespace in key", input: " KEY=value", line: 1 },
    { name: "trailing whitespace in key", input: "KEY =value", line: 1 },
    { name: "duplicate key", input: "DUP=1\nOTHER=2\nDUP=3", line: 3 },
  ];
  for (const tc of cases) {
    const res = parseKVLinesStrict(tc.input, "环境变量");
    assert.equal(res.ok, false, tc.name);
    assert.equal(res.line, tc.line, `${tc.name} line`);
    assert.match(res.error, new RegExp(`第 ${tc.line} 行`), `${tc.name} message`);
  }
});

test("both create and edit modes block invalid KV input without producing a payload", () => {
  const newForm = {
    ...buildMcpFormState("new"),
    name: "new-srv",
    command: "npx",
    envText: "PRIVATE_KEY=line1\nline2\nOTHER= a ",
  };
  const newRes = resolveMcpServerPayload(newForm);
  assert.equal(newRes.ok, false);
  assert.equal(newRes.field, "env");
  assert.equal(newRes.line, 2);

  const editExisting: LibraryMCPServer = {
    name: "edit-srv",
    transport: "http",
    url: "https://example.com/mcp",
    headers: { "X-Ok": "1" },
    agents: ["claude"],
  };
  const editForm = {
    ...buildMcpFormState("edit", editExisting),
    headersText: "X-Ok=1\ncontinuation",
  };
  const editRes = resolveMcpServerPayload(editForm, editExisting, { headers: true });
  assert.equal(editRes.ok, false);
  assert.equal(editRes.field, "headers");
  assert.equal(editRes.line, 2);
});

test("non-lossless existing KV fields are flagged for read-only mode and preserved verbatim on save", () => {
  const existing = sampleStdioServer();
  assert.equal(hasNonLosslessKV(existing.env), true);
  assert.equal(hasMultilineArgs(existing.args), false);
  const hashOnly: Record<string, string> = {};
  Object.defineProperty(hashOnly, "#X-Key", { value: "v", enumerable: true });
  assert.equal(hasNonLosslessKV(hashOnly), true);

  const httpExisting: LibraryMCPServer = {
    name: "sample-http",
    transport: "http",
    url: "https://example.com/mcp",
    headers: { "X-Cert": "BEGIN\nEND" },
    agents: ["claude"],
  };
  assert.equal(hasNonLosslessKV(httpExisting.headers), true);
  const savedHttp = resolveMcpServerPayload(
    { ...buildMcpFormState("edit", httpExisting), url: "https://example.com/v2" },
    httpExisting,
    { url: true },
  );
  assert.equal(savedHttp.ok, true);
  assert.deepEqual(savedHttp.payload, { ...httpExisting, url: "https://example.com/v2" });
});

test("switching transport clears fields from the previous transport family", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    transport: "http" as const,
    url: "https://example.com/mcp",
    headersText: "X-Token= keep-space ",
  };
  const resolved = resolveMcpServerPayload(form, existing, {
    transport: true,
    url: true,
    headers: true,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.payload.transport, "http");
  assert.equal(resolved.payload.url, "https://example.com/mcp");
  assert.deepEqual(resolved.payload.headers, { "X-Token": " keep-space " });
  assert.equal(resolved.payload.command, undefined);
  assert.equal(resolved.payload.args, undefined);
  assert.equal(resolved.payload.env, undefined);
  assert.equal(resolved.payload.startupTimeout, existing.startupTimeout);
  assert.equal(resolved.payload.callTimeout, existing.callTimeout);
  assert.equal(resolved.payload.routeMode, existing.routeMode);
});

test("parseKVLinesStrict and resolveMcpServerPayload localize error messages in English", () => {
  setActiveLocale("en");
  try {
    const cases: { input: string; line: number; pattern: RegExp }[] = [
      { input: "PRIVATE_KEY=line1\nline2", line: 2, pattern: /line 2 is missing "="/ },
      { input: "#X-Key=val", line: 1, pattern: /line 1 is ambiguous/ },
      { input: "=val", line: 1, pattern: /line 1 has an empty key/ },
      { input: "KEY =val", line: 1, pattern: /leading or trailing whitespace/ },
      { input: "DUP=1\nDUP=2", line: 2, pattern: /duplicate key "DUP"/ },
    ];
    for (const tc of cases) {
      const res = parseKVLinesStrict(tc.input, "Environment");
      assert.equal(res.ok, false);
      assert.equal(res.line, tc.line);
      assert.match(res.error, tc.pattern);
      assert.doesNotMatch(res.error, /[\u4e00-\u9fff]/);
    }

    const createRes = resolveMcpServerPayload({
      ...buildMcpFormState("new"),
      name: "en-srv",
      command: "npx",
      envText: "A=1\nBAD",
    });
    assert.equal(createRes.ok, false);
    assert.match(createRes.error, /^Environment line 2 is missing "="/);
  } finally {
    setActiveLocale("zh-CN");
  }
});
