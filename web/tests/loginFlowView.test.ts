import assert from "node:assert/strict";
import test from "node:test";
import {
  hasInteractiveMenuCue,
  loginAutoOpenKey,
  shouldAutoExpandLoginOutput,
  terminalLoginCommandForAdapter,
} from "../src/lib/loginFlowView.ts";

test("hasInteractiveMenuCue detects real Devin TUI login menu output", () => {
  const realMenu = [
    "How would you like to log in?",
    " ❭ 1 Log in with browser",
    " ↑↓ select · ↵ confirm · esc cancel",
  ].join("\n");
  assert.equal(hasInteractiveMenuCue(realMenu), true);
  assert.equal(hasInteractiveMenuCue("Opening browser for authorization..."), false);
  assert.equal(hasInteractiveMenuCue(""), false);
});

test("shouldAutoExpandLoginOutput matches stalled, menu, browserLaunched, and failed states", () => {
  assert.equal(shouldAutoExpandLoginOutput(null, true), false);
  assert.equal(shouldAutoExpandLoginOutput({ status: "waiting", output: "Starting..." }, false), false);
  assert.equal(shouldAutoExpandLoginOutput({ status: "waiting", output: "Starting..." }, true), true);
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "waiting", output: "How would you like to log in?\n↑↓ select · ↵ confirm" }, false),
    true,
  );
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "waiting", authUrl: "https://app.devin.ai/auth", output: "Starting..." }, true),
    false,
  );
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "waiting", browserLaunched: true, output: "Starting..." }, true),
    false,
  );
  assert.equal(shouldAutoExpandLoginOutput({ status: "failed", output: "Error: token exchange failed" }, false), true);
});

test("loginAutoOpenKey deduplicates active OAuth URLs and skips native-launched or terminal flows", () => {
  const url = "https://accounts.google.com/o/oauth2/auth?state=abc";
  const key = loginAutoOpenKey({ flowId: "login-1", status: "waiting", authUrl: url, browserLaunched: false }, "");
  assert.equal(key, `login-1:${url}`);
  assert.equal(loginAutoOpenKey({ flowId: "login-1", status: "waiting", authUrl: url, browserLaunched: false }, key!), null);
  assert.equal(loginAutoOpenKey({ flowId: "login-2", status: "starting", authUrl: url, browserLaunched: false }, key!), `login-2:${url}`);
  assert.equal(loginAutoOpenKey({ flowId: "login-1", status: "waiting", authUrl: url, browserLaunched: true }, ""), null);
  assert.equal(loginAutoOpenKey({ flowId: "login-1", status: "succeeded", authUrl: url, browserLaunched: false }, ""), null);
  assert.equal(loginAutoOpenKey({ flowId: "login-1", status: "waiting", authUrl: "   ", browserLaunched: false }, ""), null);
});

test("terminalLoginCommandForAdapter prefers declared method command over adapter fallback", () => {
  const methods = [
    { id: "oauth", label: "Browser", command: "codearts auth login" },
    { id: "device", label: "Device", command: "codearts auth login --device" },
  ];
  assert.equal(terminalLoginCommandForAdapter("codearts", "codearts", methods, "device"), "codearts auth login --device");
  assert.equal(terminalLoginCommandForAdapter("codearts", "codearts", methods), "codearts auth login");
  assert.equal(terminalLoginCommandForAdapter("customcli", "mybin"), "mybin login");
  assert.equal(terminalLoginCommandForAdapter("pi"), "pi auth login <provider>");
  assert.equal(terminalLoginCommandForAdapter("devin"), "devin auth login");
});
