import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatMessageFullTime, formatMessageTime, formatMessageTimeRange } from "../src/lib/messageTime.ts";
import { withViteSSR } from "./_helpers.ts";

test("formatMessageTimeRange dates the end only when it falls on another day", () => {
  const now = new Date(2026, 11, 29, 23, 30);
  const range = (a: Date, b: Date) => formatMessageTimeRange(a.toISOString(), b.toISOString(), now, "zh-CN");
  assert.equal(range(new Date(2026, 11, 29, 10, 12, 5), new Date(2026, 11, 29, 10, 12, 50)), "10:12");
  assert.equal(range(new Date(2026, 11, 29, 10, 12), new Date(2026, 11, 29, 10, 16)), "10:12–10:16");
  assert.equal(range(new Date(2026, 11, 28, 22, 16), new Date(2026, 11, 28, 22, 27)), "12/28 22:16–22:27");
  assert.equal(range(new Date(2026, 11, 28, 23, 58), new Date(2026, 11, 29, 0, 3)), "12/28 23:58 – 00:03");
  assert.equal(formatMessageTimeRange("", "", now, "zh-CN"), "");
});

test("formatMessageTime omits date on same day and includes date for other days and years", () => {
  const now = new Date(2026, 11, 29, 11, 30, 0);
  const today = new Date(2026, 11, 29, 9, 5, 7);
  const yesterday = new Date(2026, 11, 28, 9, 5, 7);
  const lastYear = new Date(2025, 11, 28, 9, 5, 7);

  assert.equal(
    formatMessageTime(today.toISOString(), now, "zh-CN"),
    today.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
  );
  assert.equal(
    formatMessageTime(yesterday.toISOString(), now, "zh-CN"),
    yesterday.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );
  assert.equal(
    formatMessageTime(lastYear.toISOString(), now, "zh-CN"),
    lastYear.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );

  assert.equal(
    formatMessageTime(today.toISOString(), now, "en"),
    today.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" }),
  );
  assert.equal(
    formatMessageTime(yesterday.toISOString(), now, "en"),
    yesterday.toLocaleString("en-US", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );
  assert.equal(
    formatMessageTime(lastYear.toISOString(), now, "en"),
    lastYear.toLocaleString("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );

  assert.equal(formatMessageTime("", now, "zh-CN"), "");
  assert.equal(formatMessageTime("not-a-date", now, "zh-CN"), "");
});

test("formatMessageFullTime returns full timestamp with seconds and handles invalid input", () => {
  const sample = new Date(2026, 11, 28, 9, 5, 7);
  assert.equal(
    formatMessageFullTime(sample.toISOString(), "zh-CN"),
    sample.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }),
  );
  assert.equal(formatMessageFullTime("", "zh-CN"), "");
  assert.equal(formatMessageFullTime("invalid", "en"), "");
});

test("MessageTime renders semantic <time> with non-today date text and full timestamp tooltip", async () => {
  const oldIso = new Date(2025, 11, 28, 9, 5, 7).toISOString();
  const expectedText = formatMessageTime(oldIso, new Date(), "zh-CN");
  const expectedTitle = formatMessageFullTime(oldIso, "zh-CN");

  await withViteSSR(async (server) => {
    const parts = await server.ssrLoadModule("/src/components/ChatTimelineRowParts.tsx");
    const html = renderToStaticMarkup(
      React.createElement(parts.MessageTime, { iso: oldIso, className: "msg-meta" }),
    );
    assert.match(html, /<time\b/);
    assert.ok(html.includes(`class="msg-meta"`), html);
    assert.ok(html.includes(`dateTime="${oldIso}"`), html);
    assert.ok(html.includes(`title="${expectedTitle}"`), html);
    assert.ok(html.includes(`>${expectedText}</time>`), html);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(parts.MessageTime, { iso: "invalid", className: "msg-meta" }),
    );
    assert.equal(emptyHtml, "");
  });
});
