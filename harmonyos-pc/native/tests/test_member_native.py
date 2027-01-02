# SPDX-License-Identifier: MIT
"""仅读写调用者提供的临时测试目录，所有 CLI 都替换为本地 Python。"""
from contextlib import nullcontext
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import member_native as native

QUESTION = '问候 🐷\n--选项\t"<文本>"'
REPLY = ("replied", "答复：好呀 🐾")
STDIO = ("claude", "pi", "codex")
OWNS_LISTENER = native._owns_listener


class NativeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=os.environ["CLOWDER_SCRATCH_DIR"])
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "home"
        self.cwd = self.root / "work"
        self.home.mkdir()
        self.cwd.mkdir()
        self.env = {"HOME": str(self.home), "PATH": str(Path(sys.executable).parent),
                    "HTTP_PROXY": "invalid", "OPENAI_API_KEY": "invalid", "TEST_SECRET": "invalid",
                    "KERNEL_CONFIG_DIR": "invalid", "OPENCODE_CONFIG": "invalid",
                    "NODE_TLS_REJECT_UNAUTHORIZED": "invalid"}
        self.children = []
        self.invoke = native.invoke
        if sys.platform != "linux":
            # Windows 没有 /proc。只替换套接字归属判定，实际请求仍须经过回环和鉴权。
            def owner(pid, port):
                proof = self.cwd / "listener"
                return (self.children[-1].pid == pid and proof.is_file()
                        and proof.read_text(encoding="ascii") == f"{pid} {port}")

            mock = patch.object(native, "_owns_listener", owner)
            mock.start()
            self.addCleanup(mock.stop)

    def run_case(self, member, case="ok", op="chat", *, check=lambda: None, timeout=5, text=None):
        popen = subprocess.Popen

        def substitute(args, **options):
            self.assertEqual(sys.executable, args[0])
            self.assertFalse(options["shell"])
            self.assertEqual(str(self.cwd), options["cwd"])
            cmd = [sys.executable, "-I", "-B", str(HERE / "fake_member.py"), case, *args[1:]]
            if os.name == "nt":
                # Windows 测试替身的 Winsock 需要 SystemRoot。生产环境仍只接收驱动的白名单。
                options["env"] = {**options["env"], "SystemRoot": os.environ["SystemRoot"]}
            self.children.append(popen(cmd, **options))
            return self.children[-1]

        if text is None:
            text = QUESTION if op == "chat" else ""
        entry = (patch.object(native, "_elf_entry", lambda _: nullcontext({}))
                 if sys.platform != "linux" else nullcontext())
        with patch.object(native.subprocess, "Popen", substitute), entry:
            try:
                return self.invoke(member, sys.executable, op, text, str(self.cwd), self.env,
                                   time.monotonic() + timeout, check)
            finally:
                for proc in self.children:
                    self.assertIsNotNone(proc.returncode)
                    self.assertTrue(proc.stdout.closed)
                    self.assertTrue(proc.stdin is None or proc.stdin.closed)

    def test_probes(self):
        for member in STDIO:
            for case, expected in (("ok", "verified"), ("auth", "auth"), ("wrong", "failed"),
                                   ("version", "failed")):
                with self.subTest(member=member, case=case):
                    self.assertEqual(self.run_case(member, case, "probe"), (expected, ""))

    def test_driver_contract(self):
        # 只使用调度器的纯分派和临时目录准备函数。无网关、发现扫描或模型调用。
        driver = HERE.parents[1] / "driver"
        if not (driver / "run_members.py").is_file():
            self.skipTest("未随独立模块提供调度源码")
        sys.path.insert(0, str(driver))
        try:
            import run_members
        finally:
            sys.path.pop(0)
        self.invoke = run_members.invoke
        self.assertEqual(run_members.NATIVE, {*STDIO, "codearts"})
        models = {m: {"port": 55001, "model": "pc.offline-v1_2"} for m in STDIO}
        for member in (*STDIO, "codearts"):
            with self.subTest(member=member):
                run = self.root / member
                run.mkdir()
                cwd, self.env = run_members.environment(run, member, str(Path(sys.executable).parent), models)
                self.cwd = Path(cwd)
                history = [{"id": key, "state": "replied", "text": "前问", "reply": "前答"}
                           for key in ("unrelated", member)]
                prompt = run_members.prompt({"id": member, "op": "chat", "text": QUESTION}, history)
                value = self.run_case(member, "history", text=prompt)
                self.assertEqual(run_members.outcome(value, "chat", self.root), REPLY)

    def test_chat(self):
        for member in STDIO:
            with self.subTest(member=member):
                self.assertEqual(self.run_case(member), REPLY)
                self.assertEqual(self.run_case(member, "long", text="问" * 4000), REPLY)

    def test_refuse(self):
        for member in STDIO:
            for case, status in (("permission", "blocked"), ("tool", "blocked"), ("partial", "failed")):
                with self.subTest(member=member, case=case):
                    self.assertEqual(self.run_case(member, case), (status, ""))

    def test_protocol_edges(self):
        self.assertEqual(self.run_case("pi", "late"), REPLY)
        self.assertEqual(self.run_case("claude", "lateauth"), ("auth", ""))
        self.assertEqual(self.run_case("codex", "network"), ("blocked", ""))
        for member, case in (("pi", "length"), ("pi", "retry"), ("pi", "mismatch"),
                             ("codex", "foreign"), ("codex", "wrongturn"), ("codex", "unfinished"),
                             ("codex", "mismatch"), ("claude", "mismatch"), ("claude", "orphan"),
                             ("claude", "foreign")):
            with self.subTest(member=member, case=case):
                self.assertEqual(self.run_case(member, case), ("failed", ""))

    def test_invalid_frames(self):
        for case in ("duplicate", "badutf", "badfloat", "huge", "nolastlf"):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("pi", case, "probe"), ("failed", ""))

    def test_codex_remote_status(self):
        self.assertEqual(self.run_case("codex", "remote_disabled"), REPLY)
        for case in ("remote_connected", "remote_unknown", "remote_missing", "remote_request"):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("codex", case), ("blocked", ""))

    def test_pi_system_context(self):
        self.assertEqual(self.run_case("pi"), REPLY)
        self.assertEqual(self.run_case("pi", "system"), REPLY)
        self.assertEqual(self.run_case("pi", "system_only"), ("failed", ""))
        for case in ("system_tool", "system_permission", "system_turn"):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("pi", case), ("blocked", ""))

    def test_text_limits(self):
        self.assertEqual(self.run_case("pi", "boundary"), ("replied", "🐾" * 512))
        for bad in ("empty", "oversize", "control", "path", "placeholder"):
            with self.subTest(case=bad):
                self.assertEqual(self.run_case("pi", bad), ("failed", ""))

    def test_invalid_inputs_do_not_spawn(self):
        for member, op, text in (("other", "chat", QUESTION), ("pi", "probe", "x"),
                                 ("pi", "chat", "  "), ("pi", "chat", "x\r"),
                                 ("pi", "chat", "x" * 16385), ("pi", "write", "")):
            self.assertEqual(self.run_case(member, op=op, text=text), ("failed", ""))
        self.assertEqual(self.children, [])

    def test_claude_local(self):
        clean = self.env
        local = {"ANTHROPIC_BASE_URL": "http://127.0.0.1:55001", "ANTHROPIC_MODEL": "pc.offline-v1_2",
                 "ANTHROPIC_AUTH_TOKEN": "offline-placeholder"}
        for key in local:
            self.env = {**clean, **local}
            del self.env[key]
            self.assertEqual(self.run_case("claude"), ("blocked", ""))
        for url in ("http://localhost:5000", "https://127.0.0.1:5000", "http://127.0.0.1:3030",
                    "http://127.0.0.1:31443", "http://127.0.0.1:1234/", "http://127.0.0.1:8080?x",
                    "http://127.0.0.1:65536", "http://127.0.0.1:1023", "http://127.0.0.1:1234@else"):
            self.env = {**clean, **local, "ANTHROPIC_BASE_URL": url}
            self.assertEqual(self.run_case("claude"), ("blocked", ""))
        for invalid in ({"ANTHROPIC_AUTH_TOKEN": "wrong"}, {"ANTHROPIC_MODEL": "-x"},
                        {"ANTHROPIC_MODEL": "x" * 65}, {"ANTHROPIC_MODEL": "x\n"}):
            self.env = {**clean, **local, **invalid}
            self.assertEqual(self.run_case("claude"), ("blocked", ""))
        self.assertEqual(self.children, [])
        self.env = {**clean, **local}
        self.assertEqual(self.run_case("claude", "local"), REPLY)
        self.assertEqual(self.run_case("pi"), REPLY)

    def test_codearts_probe(self):
        for case, state in (("ok", "verified"), ("noauth", "blocked"), ("redirect", "failed"),
                            ("badid", "failed"), ("auth", "auth"), ("trust", "blocked"),
                            ("trust_zh", "blocked"), ("nonlocal", "blocked"), ("badurl", "blocked")):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("codearts", case, "probe"), (state, ""))
                self.assertFalse((self.cwd / "unexpected").exists())

    def test_elf_gate(self):
        binary = self.cwd / "codearts"
        head = bytearray(64)
        head[:7] = b"\x7fELF\x02\x01\x01"
        head[16], head[18], head[52] = 3, 183, 64
        with patch.object(native.sys, "platform", "linux"), patch.object(native.subprocess, "Popen") as start:
            for invalid in (b"#!/bin/bash\nexit 1\n", b"\x7fELF", b"bad" + bytes(head[3:])):
                binary.write_bytes(invalid)
                result = native.invoke("codearts", str(binary), "probe", "", str(self.cwd),
                                       self.env, time.monotonic() + 5, lambda: None)
                self.assertEqual(result, ("blocked", ""))
            start.assert_not_called()
            binary.write_bytes(head)
            with native._elf_entry(str(binary)) as params:
                fd, = params["pass_fds"]
                self.assertEqual(params["executable"], f"/proc/self/fd/{fd}")
                self.assertEqual(os.fstat(fd).st_size, 64)

    def test_codearts_chat(self):
        self.assertEqual(self.run_case("codearts"), REPLY)
        self.assertEqual(self.run_case("codearts", "long", text="问" * 4000), REPLY)
        for case in ("foreign", "parent", "partial", "delta", "echo", "noidle", "basic", "secret",
                     "length", "stale"):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("codearts", case), ("failed", ""))

    def test_codearts_refuse(self):
        for case in ("permission", "tool", "weak", "trust_zh"):
            with self.subTest(case=case):
                self.assertEqual(self.run_case("codearts", case), ("blocked", ""))
                self.assertFalse((self.cwd / "unexpected").exists())
                self.assertFalse((self.home / ".codeartsdoer").exists())
        self.assertEqual(self.run_case("codearts", "eventauth"), ("auth", ""))
        with patch.object(native, "_owns_listener", return_value=False):
            self.assertEqual(self.run_case("codearts"), ("blocked", ""))

    def test_procfs_fixture(self):
        # 合成 /proc 表，检验 socket inode、端口、地址和监听状态，不访问其他进程。
        root = self.root / "777"
        (root / "net").mkdir(parents=True)
        (root / "fd").mkdir()
        (root / "fd" / "7").touch()
        row = "0: 0100007F:CB20 00000000:0000 0A 0:0 0:0 0 1000 0 255\n"
        with patch.object(native.sys, "platform", "linux"), patch.object(native, "Path", return_value=self.root), \
                patch.object(native.os, "readlink", return_value="socket:[255]"):
            for data, ok in ((row, True), (row.replace("255", "256"), False),
                             (row.replace("0100007F", "00000000"), False),
                             (row.replace(" 0A ", " 01 "), False),
                             (row + row.replace("255", "256"), False)):
                (root / "net" / "tcp").write_text(data, encoding="ascii")
                self.assertEqual(OWNS_LISTENER(777, 52000), ok)
                self.assertFalse(OWNS_LISTENER(777, 52001))

    def test_interrupt_sse(self):
        error = BaseException()

        def check():
            if (self.cwd / "waiting").is_file():
                raise error

        with self.assertRaises(BaseException) as caught:
            self.run_case("codearts", "stall", check=check)
        self.assertIs(caught.exception, error)

    def test_deadline_and_check(self):
        start = time.monotonic()
        self.assertEqual(self.run_case("pi", "hang", timeout=0.12), ("failed", ""))
        self.assertLess(time.monotonic() - start, 2)
        for error in (BaseException(), OSError(), ValueError()):
            stop = time.monotonic() + 0.08

            def check():
                if time.monotonic() >= stop:
                    raise error

            with self.assertRaises(type(error)) as caught:
                self.run_case("codex", "hang", check=check)
            self.assertIs(caught.exception, error)

    def test_interrupt_before_io(self):
        error = RuntimeError()

        def check():
            if self.children:
                raise error

        with self.assertRaises(RuntimeError) as caught:
            self.run_case("pi", "hang", check=check)
        self.assertIs(caught.exception, error)
        self.assertEqual(len(self.children), 1)


if __name__ == "__main__":
    unittest.main()
