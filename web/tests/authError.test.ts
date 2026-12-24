import assert from "node:assert/strict";
import test from "node:test";
import { isAuthErrorText } from "../src/lib/authError.ts";

test("isAuthErrorText: ignores NODE_TLS_REJECT_UNAUTHORIZED and benign diagnostic stderr", () => {
  const epipeWithNodeWarning = [
    "active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683",
    "(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.",
    "(Use `node --trace-warnings ...` to show where the warning was created)",
    "error: EPIPE: broken pipe, write",
    "    at emitError (node:events:50:13)",
  ].join("\n");

  assert.equal(isAuthErrorText(epipeWithNodeWarning), false);
  assert.equal(
    isAuthErrorText(
      "active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683 (node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification. error: EPIPE: broken pipe, write",
    ),
    false,
  );
  assert.equal(isAuthErrorText("tls config rejectUnauthorized=false: connection reset"), false);
  assert.equal(isAuthErrorText('Post "https://oauth2.googleapis.com/token": EOF'), false);
  assert.equal(isAuthErrorText("author field invalid; session expired"), false);
});

test("isAuthErrorText: respects backend non-auth classification prefixes", () => {
  assert.equal(
    isAuthErrorText(
      "上游临时波动（已自动重试 2 次仍失败）：(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0'",
    ),
    false,
  );
  assert.equal(
    isAuthErrorText(
      "模型配置或上下文受限（请检查成员模型设置或缩短上下文）：model switch failed: invalid API key",
    ),
    false,
  );
  assert.equal(
    isAuthErrorText("CLI 不可用或权限受限（请检查对应 CLI 安装与权限设置）：permission denied"),
    false,
  );
  assert.equal(
    isAuthErrorText(
      "未配置有效 API Key（请在「设置 → 账号」配置有效的 API Key 后重试）：missing api key",
    ),
    false,
  );
});

test("isAuthErrorText: detects genuine auth failures across zh and en signals", () => {
  const genuine = [
    "登录或鉴权失效（请重新登录对应 CLI 或检查凭证）：HTTP 401 Unauthorized",
    "Claude 登录凭证已过期，请重新登录",
    "HTTP 401 Unauthorized: token expired",
    '{"error":"unauthorized","message":"invalid token"}',
    "rpc error: code = Unauthenticated desc = missing credentials",
    "Not signed in. Run login first.",
    "Authentication required: no auth method id provided",
    "Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0'\nHTTP 401 Unauthorized",
  ];
  for (const sample of genuine) {
    assert.equal(isAuthErrorText(sample), true, `expected auth error for: ${sample}`);
  }
});
