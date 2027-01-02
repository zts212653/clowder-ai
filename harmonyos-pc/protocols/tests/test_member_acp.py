# SPDX-License-Identifier: MIT
"""只允许测试进程启动当前 Python 解释器和隔离 ACP 替身。"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import member_acp as acp


# 独立核对每个命令，不从被测模块读取期望参数。
COMMANDS = {
    "antigravity": "agy acp",
    "kimi": "kimi acp",
    "opencode": "opencode acp",
    "deepseek": "dsh --profile acp",
    "grok": "grok agent --no-leader stdio",
    "devin": "devin acp",
    "gemini": "gemini --acp",
    "copilot": "copilot --acp",
    "cursor": "cursor-agent acp",
    "qwen": "qwen --acp",
    "codebuddy": "codebuddy --acp",
    "trae": "traecli acp serve",
}
PROMPT = '第一行\n--flag "猫"\t$(echo 不执行) 🐷'
Popen = subprocess.Popen
write = os.write


class ProtocolTest(unittest.TestCase):
    """纯内存测试也能在不支持匿名管道非阻塞模式的 Windows Python 3.11 上运行。"""

    def test_minimal_acp_and_nullable_optional_fields(self):
        pipe = Mock(pending=bytearray())

        def response(body):
            rid = pipe.send.call_args.args[0]["id"]
            msg = {"jsonrpc": "2.0", "id": rid, "result": body}
            return acp._decode(json.dumps(msg).encode())

        def frames():
            yield response({"protocolVersion": 1, "authMethods": None})
            yield response({"sessionId": "s", "modes": None, "configOptions": None})
            yield acp._decode(json.dumps({"jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk",
                           "content": {"type": "text", "text": "有效"}}}}).encode())
            yield response({"stopReason": "end_turn"})

        pipe.receive.side_effect = frames()
        self.assertEqual(acp._Turn(pipe).run("chat", "你好", "work", "home"), ("replied", "有效"))
        self.assertEqual(pipe.send.call_count, 3)
        self.assertEqual(pipe.send.call_args.args[0]["params"]["sessionId"], "s")

    def test_qwen_last_prompt_schema_and_scope(self):
        self._check_qwen_time_notice("qwen/notify/session/last-user-prompt", nullable=True)

    def test_qwen_recency_schema_and_scope(self):
        self._check_qwen_time_notice("qwen/notify/session/recency", nullable=False)

    def _check_qwen_time_notice(self, method, nullable):
        params = {"v": 1, "sessionId": "s", "timestamp": "2026-12-31T12:00:00.123Z"}
        notice = {"jsonrpc": "2.0", "method": method, "params": params}

        def consume(msg, member="qwen", stage="session/prompt"):
            pipe = Mock(pending=bytearray())
            turn = acp._Turn(pipe, member)
            turn.session = "s"  # 即使提前知道 sessionId，仍须检查所属阶段。

            def frames():
                yield acp._decode(json.dumps(msg).encode())
                yield {"id": turn.request_id, "result": {}}

            pipe.receive.side_effect = frames()
            turn._call(stage, {})
            self.assertEqual(turn.parts, [])
            self.assertEqual(pipe.send.call_count, 1)

        consume(notice)
        empty = {**notice, "params": {**params, "timestamp": None}}
        if nullable:
            consume(empty)
        else:
            with self.assertRaises(acp._Stop):
                consume(empty)
        for member in COMMANDS.keys() - {"qwen"}:
            with self.subTest(member=member), self.assertRaises(acp._Stop):
                consume(notice, member=member)
        for stage in ("initialize", "session/new"):
            with self.subTest(stage=stage), self.assertRaises(acp._Stop):
                consume(notice, stage=stage)
        invalid = [None, [], {}, {"v": 1, "sessionId": "s"}, {"v": 1, "timestamp": None},
                   {**params, "sessionId": "wrong"}, {**params, "text": "伪造的回复"},
                   *({**params, "v": v} for v in (True, 1.0, 2)),
                   *({**params, "timestamp": t} for t in (0, "用户正文", "2026-02-30T12:00:00.123Z",
                                                          "2026-12-31 12:00:00.123Z",
                                                          "2026-12-31T12:00:00Z",
                                                          "2026-12-31T12:00:00.123+00:00"))]
        for value in invalid:
            with self.subTest(params=value), self.assertRaises(acp._Stop):
                consume({**notice, "params": value})
        for change in ({"id": None}, {"id": False}, {"result": {}}, {"error": {}},
                       {"method": method + "/more"}, {"method": method.upper()},
                       {"method": "qwen/notify/session/goal-changed"},
                       {"_meta": {"text": "伪造的回复"}}):
            with self.subTest(change=change), self.assertRaises(acp._Stop):
                consume({**notice, **change})

    def test_strict_frame_and_limits(self):
        for frame in (b"[]", b"null", b"{}", b"\xff", b"{" * 5000,
                      b'{"jsonrpc":"2.0","id":1,"id":2}',
                      b'{"jsonrpc":"2.0","result":{"x":NaN}}',
                      b'{"jsonrpc":"2.0","result":{"x":-1e999}}'):
            with self.assertRaises(acp._Stop):
                acp._decode(frame)
        for text in ("", "\t\n", "a\0", "a\ud800", "a" * 2049):
            with self.assertRaises(acp._Stop):
                acp._check_reply(text, "work", "home")
        for mode in ("bypass", "danger-full-access", "allow-all", "acceptEdits", "yolo"):
            with self.assertRaises(acp._Stop) as exc:
                acp._check_modes({"modes": {"currentModeId": mode}})
            self.assertEqual(exc.exception.state, "blocked")

    def test_posix_cleanup_targets_owned_group(self):
        proc = Mock(pid=1234)
        system = Mock()
        system.name = "posix"
        with patch.object(acp, "os", system), patch.object(acp, "signal", Mock(SIGKILL=9)):
            self.assertTrue(acp._close(proc))
        system.killpg.assert_called_once_with(1234, 9)
        proc.poll.assert_not_called()
        proc.kill.assert_not_called()
        proc.wait.assert_called_once_with(timeout=2)
        proc.stdin.close.assert_called_once()
        proc.stdout.close.assert_called_once()

    def test_failed_reap_is_reported_to_caller(self):
        proc = Mock(pid=1234)
        proc.wait.side_effect = subprocess.TimeoutExpired("fixture", 2)
        system = Mock()
        system.name = "posix"
        with patch.object(acp, "os", system), patch.object(acp, "signal", Mock(SIGKILL=9)):
            self.assertFalse(acp._close(proc))


@unittest.skipUnless(hasattr(os, "set_blocking"), "需支持匿名管道非阻塞读写")
class ACPTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(dir=os.environ.get("CLOWDER_SCRATCH_DIR"))
        self.addCleanup(work.cleanup)
        self.cwd = Path(work.name).resolve()
        self.children = []
        self.sent = bytearray()

    def frames(self):
        return [json.loads(line) for line in self.sent.splitlines()]

    def call(self, member="kimi", op="chat", case="normal", text=None,
             seconds=4, check=lambda: None):
        binary, *args = COMMANDS[member].split()
        executable = str(self.cwd / binary)
        home = str(self.cwd)
        env = {"HOME": home, "PATH": home, "DSH_PERMISSION_MODE": "test",
               "FAKE_CASE": case, "FAKE_OP": op}
        if case.startswith("wire-"):
            env["KIMI_SHARE_DIR"] = str(self.cwd / ".kimi")
            args = ["--wire", "--agent-file", str(self.cwd / ".kimi/agent.yaml")]
        if case in ("qwen", "placeholder"):
            env.update(OPENAI_API_KEY="offline-placeholder", OPENAI_MODEL="offline",
                       OPENAI_BASE_URL="http://127.0.0.1:18001/v1")
        expected_env = {k: v for k, v in env.items() if k != "DSH_PERMISSION_MODE"}
        if member == "antigravity":
            expected_env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
        if text is None:
            text = PROMPT if op == "chat" else ""
        self.sent.clear()

        def record(fd, data):
            n = write(fd, data)
            self.sent.extend(data[:n])
            return n

        def launch(argv, **kw):
            self.assertTrue(argv == [executable, *args])
            self.assertTrue(kw["env"] == expected_env and kw["cwd"] == home)
            self.assertIs(kw["shell"], False)
            self.assertIs(kw["stderr"], subprocess.DEVNULL)
            self.assertIs(kw["start_new_session"], os.name == "posix")
            child = Popen([sys.executable, "-I", "-B", "-S", str(HERE / "fake_agent.py"),
                           *argv[1:]], **kw)
            self.children.append(child)
            return child

        with patch.object(acp.subprocess, "Popen", side_effect=launch), \
                patch.object(acp.os, "write", new=record):
            try:
                return acp.invoke(member, executable, op, text, home, env,
                                  time.monotonic() + seconds, check)
            finally:
                self.assertEqual(env["DSH_PERMISSION_MODE"], "test")
                self.assertNotIn("AGY_CLI_DISABLE_AUTO_UPDATE", env)
                for child in self.children:
                    self.assertTrue(child.stdin.closed and child.stdout.closed)
                    self.assertIsNotNone(child.returncode)

    def test_commands(self):
        self.assertEqual(set(COMMANDS), set(acp._ARGS))
        for member in COMMANDS:
            with self.subTest(member=member, op="probe"):
                self.assertEqual(self.call(member, "probe"), ("verified", ""))
                self.assertEqual([msg["method"] for msg in self.frames()], ["initialize"])
            with self.subTest(member=member, op="chat"):
                self.assertEqual(self.call(member), ("replied", "你好，猫猫🐷\n完成"))
                self.assertEqual([msg["method"] for msg in self.frames()],
                                 ["initialize", "session/new", "session/prompt"])
        self.assertEqual(len(self.children), 24)

    def test_kimi_wire_explicit_profile(self):
        self.assertEqual(self.call(case="wire-ok"), ("replied", "隔离答案"))
        frames = self.frames()
        self.assertEqual([m["method"] for m in frames], ["initialize", "prompt"])
        self.assertEqual(frames[1]["params"], {"user_input": PROMPT})
        self.assertNotEqual(frames[0]["id"], frames[1]["id"])
        self.assertEqual(self.call(case="wire-ok", op="probe"), ("verified", ""))
        self.assertEqual(len(self.frames()), 1)

    def test_kimi_wire_commands_and_tools(self):
        self.assertEqual(self.call(case="wire-ok", text="  /help"), ("blocked", ""))
        self.assertFalse(self.children)
        for case in ["wire-request", "wire-tool", "wire-approval"]:
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), ("blocked", ""))
                self.assertEqual([m["method"] for m in self.frames()], ["initialize", "prompt"])

    def test_kimi_wire_requires_current_text_and_finished(self):
        for case in ["wire-different", "wire-duplicate", "wire-incomplete", "wire-thinking",
                     "wire-wrong-id", "wire-wrong-version", "wire-error", "wire-extra",
                     "wire-cancelled", "wire-oversize", "wire-two-steps"]:
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), ("failed", ""))

    def test_cancel_permission_for_each_member(self):
        for member in COMMANDS:
            with self.subTest(member=member):
                self.assertEqual(self.call(member, case="permission_wait"), ("blocked", ""))
                self.assertEqual(len(self.frames()), 4)
                self.assertEqual(self.frames()[-1], {"jsonrpc": "2.0", "id": "p",
                                 "result": {"outcome": {"outcome": "cancelled"}}})

    def test_unsupported_requests(self):
        for case, state in (("fs/read_text_file", "blocked"), ("fs/write_text_file", "blocked"),
                            ("terminal/create", "blocked"), ("extra/run", "failed")):
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), (state, ""))
                self.assertEqual(len(self.frames()), 4)
                self.assertEqual(self.frames()[-1], {"jsonrpc": "2.0", "id": 42,
                                 "error": {"code": -32601, "message": "Method not found"}})

    def test_no_prompt_if_broad_permissions_already_enabled(self):
        for case in ("bypass", "unrestricted"):
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), ("blocked", ""))
                self.assertEqual([msg["method"] for msg in self.frames()],
                                 ["initialize", "session/new"])

    def test_session_identity_and_completion(self):
        for case in ("empty_sid", "not_string", "wrong_meta", "early", "early_coalesced",
                     "missing_sid", "nested_sid", "foreign_result", "wrong_id", "duplicate",
                     "unknown_notification", "unknown_update", "no_stop", "not_done"):
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), ("failed", ""))

    def test_no_false_success(self):
        for case, state in (("other", "failed"), ("permission", "blocked"),
                            ("tool", "blocked"), ("unknown", "failed"),
                            ("tool_update", "blocked"), ("mode_change", "blocked"),
                            ("cancel", "failed"), ("auth", "auth")):
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), (state, ""))

    def test_probe_requires_valid_response(self):
        for case in ("version", "invalid_utf8", "invalid_result", "wrong_version", "wrong_rpc",
                     "wrong_type", "mixed", "malformed", "json_dup", "non_finite", "overflow",
                     "init_auth", "init_blocked", "init_failed"):
            with self.subTest(case=case):
                state = {"init_auth": "auth", "init_blocked": "blocked"}.get(case, "failed")
                self.assertEqual(self.call(op="probe", case=case), (state, ""))

    def test_diagnostics_are_not_answers(self):
        for case in ("payment_notice", "quota_notice", "api_notice", "executor_notice",
                     "login_notice", "auth_warning", "blocked_warning", "error_after_text",
                     "eof_after_text", "cwd", "placeholder"):
            with self.subTest(case=case):
                state = {"login_notice": "auth", "auth_warning": "auth",
                         "blocked_warning": "blocked", "error_after_text": "blocked"}.get(
                             case, "failed")
                self.assertTrue(self.call("qwen", case=case) == (state, ""))
        self.assertEqual(self.call(case="quoted_notice"),
                         ("replied", "页面提示 “Please sign in to continue.”"))

    def test_only_complete_text(self):
        for case in ("media", "no_agent", "whitespace", "escape", "del", "over_text"):
            with self.subTest(case=case):
                self.assertEqual(self.call(case=case), ("failed", ""))
        self.assertEqual(self.call(case="max_text"), ("replied", "🐷" * 512))
        self.assertEqual(self.call(case="split"), ("replied", "猫🐷"))

    def test_qwen_last_prompt_is_metadata_only(self):
        self.assertEqual(self.call("qwen", case="qwen_last_final"), ("replied", "本轮回复"))
        self.assertEqual(len(self.frames()), 3)
        for case in ("qwen_last_prompt", "qwen_last_null"):
            with self.subTest(case=case):
                self.assertEqual(self.call("qwen", case=case), ("replied", "你好，猫猫🐷\n完成"))
                self.assertEqual(len(self.frames()), 3)
        self.assertEqual(self.call("gemini", case="qwen_last_prompt"), ("failed", ""))

    def test_qwen_last_prompt_still_requires_complete_reply(self):
        self._check_qwen_completion("qwen_last_")

    def test_qwen_recency_after_last_prompt(self):
        self.assertEqual(self.call("qwen", case="qwen_last_recency_final"), ("replied", "本轮回复"))
        self.assertEqual([frame["method"] for frame in self.frames()],
                         ["initialize", "session/new", "session/prompt"])
        self.assertEqual(self.call("qwen", case="qwen_last_recency_prompt"),
                         ("replied", "你好，猫猫🐷\n完成"))
        self._check_qwen_completion("qwen_last_recency_")

    def _check_qwen_completion(self, prefix):
        for case in ("no_agent", "eof_after_text", "wrong_id", "foreign_result", "no_stop",
                     "cancel", "not_done", "duplicate", "unknown_notification", "late"):
            with self.subTest(case=case):
                self.assertEqual(self.call("qwen", case=prefix + case), ("failed", ""))

    def test_qwen_last_prompt_never_permits_requests(self):
        self._check_qwen_denials("qwen_last_")

    def test_qwen_recency_never_permits_requests(self):
        self._check_qwen_denials("qwen_last_recency_")

    def _check_qwen_denials(self, prefix):
        self.assertEqual(self.call("qwen", case=prefix + "request"), ("failed", ""))
        self.assertEqual(self.frames()[-1], {"jsonrpc": "2.0", "id": 42,
                         "error": {"code": -32601, "message": "Method not found"}})
        self.assertEqual(self.call("qwen", case=prefix + "permission_wait"), ("blocked", ""))
        self.assertEqual(self.frames()[-1], {"jsonrpc": "2.0", "id": "p",
                         "result": {"outcome": {"outcome": "cancelled"}}})
        for case in ("tool", "tool_update", "mode_change"):
            with self.subTest(case=case):
                self.assertEqual(self.call("qwen", case=prefix + case), ("blocked", ""))

    def test_environment_and_context(self):
        for case in ("qwen", "history", "stdio_noise"):
            with self.subTest(case=case):
                prompt = "历史" * 2048 + PROMPT if case == "history" else PROMPT
                self.assertEqual(self.call("qwen", case=case, text=prompt),
                                 ("replied", "你好，猫猫🐷\n完成"))
                self.assertEqual(len(self.frames()), 3)

    def test_limits_on_untrusted_stream(self):
        with patch.object(acp, "_LINE_LIMIT", 2048):
            self.assertEqual(self.call(op="probe", case="long_line"), ("failed", ""))
            self.assertEqual(self.call(case="total_limit"), ("failed", ""))

    def test_callback_after_launch_is_rethrown_unchanged(self):
        class Interrupted(BaseException):
            pass

        for reason in (Interrupted(), OSError(), ValueError()):
            def stop():
                if self.sent.count(b"\n") >= 2:
                    raise reason

            with self.subTest(kind=type(reason).__name__):
                with self.assertRaises(type(reason)) as caught:
                    self.call(check=stop)
                self.assertIs(caught.exception, reason)
                self.assertEqual([msg["method"] for msg in self.frames()],
                                 ["initialize", "session/new"])

    def test_deadline_for_incomplete_read_and_blocked_write(self):
        for case in ("stall_read", "stall_write"):
            with self.subTest(case=case):
                start = time.monotonic()
                self.assertEqual(self.call(case=case, seconds=0.8, text="x" * 65536),
                                 ("failed", ""))
                self.assertLess(time.monotonic() - start, 3)
                self.assertIn(b"initialize", self.sent)
                if case == "stall_write":
                    self.assertIn(b"session/prompt", self.sent)

    def test_invalid_request_cannot_launch(self):
        with patch.object(acp.subprocess, "Popen") as launch:
            root = str(self.cwd)
            for member, op, text in (("other", "chat", "x"), ("qwen", "probe", "x"),
                                     ("qwen", "tool", ""), ("qwen", "chat", "\n\t"),
                                     ("qwen", "chat", "a\x1b"), ("qwen", "chat", "x" * 65537)):
                self.assertEqual(acp.invoke(member, root, op, text, root, {"HOME": root},
                                            time.monotonic() + 2, lambda: None), ("failed", ""))
            self.assertEqual(self.call(seconds=-1), ("failed", ""))
            self.assertEqual(self.call(seconds=float("nan")), ("failed", ""))
            self.assertFalse(self.children)
            launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
