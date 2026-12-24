import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeUnknownError,
  reportClientError,
  resetClientErrorForTest,
} from "../src/lib/clientError.ts";

test("reportClientError posts normalized payload, deduplicates, and filters ResizeObserver noise", async () => {
  const origFetch = globalThis.fetch;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const calls: { url: string; body: Record<string, unknown> }[] = [];

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "TestUA/1.0" },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    resetClientErrorForTest();

    // Benign ResizeObserver browser noise is ignored
    assert.equal(
      reportClientError({
        kind: "error",
        message: "ResizeObserver loop completed with undelivered notifications.",
      }),
      false,
    );
    assert.equal(calls.length, 0);

    // Valid React error is sent and truncated safely
    const longStack = "line\n".repeat(1000);
    assert.equal(
      reportClientError({
        kind: "react",
        message: "Cannot read properties of undefined",
        stack: longStack,
        componentStack: "  at ChatPane\n  at App",
        url: "http://127.0.0.1:3030/?topic=abc",
        desktop: true,
      }),
      true,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/client-errors");
    assert.equal(calls[0].body.kind, "react");
    assert.equal(calls[0].body.desktop, true);
    assert.ok(String(calls[0].body.stack).length <= 2005);

    // Identical error inside dedupe window is suppressed
    assert.equal(
      reportClientError({
        kind: "react",
        message: "Cannot read properties of undefined",
      }),
      false,
    );
    assert.equal(calls.length, 1);

    // Distinct error passes through
    assert.equal(
      reportClientError({
        kind: "unhandledrejection",
        message: "Network failure",
      }),
      true,
    );
    assert.equal(calls.length, 2);

    assert.equal(normalizeUnknownError(new Error("boom")).message, "boom");
    assert.equal(normalizeUnknownError("plain").message, "plain");
  } finally {
    resetClientErrorForTest();
    globalThis.fetch = origFetch;
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
    }
  }
});
