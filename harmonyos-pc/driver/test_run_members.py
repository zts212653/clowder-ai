# SPDX-License-Identifier: MIT
"""成员工作台离线回归。假成员只记录参数，不执行任何程序。"""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import tomllib
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import run_members as m


IDS = "claude codex antigravity pi kimi opencode deepseek grok devin gemini copilot cursor qwen codebuddy trae codearts".split()
EXES = "claude codex agy pi kimi opencode dsh grok devin gemini copilot cursor-agent qwen codebuddy traecli codearts".split()


def turn(seq=1, member="codex", text="你好", op="chat"):
    return m.encode({"seq": seq, "id": member, "op": op, "text": text})


def topic_turn(seq=1, topic=1, member="codex", text="你好", op="chat"):
    return m.encode({"seq": seq, "topic": topic, "id": member, "op": op, "text": text})


def saved_bytes(items):
    body = json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
    return m.encode({"v": 3, "messages": items, "sha256": hashlib.sha256(body).hexdigest()})


class MemoryStore:
    """用内存替代 Linux 文件系统，保留实际的编解码和会话逻辑。"""

    def __init__(self, raw=None):
        self.raw = raw

    def read(self):
        return self.raw

    def save(self, raw):
        self.raw = raw


class TestSafety(unittest.TestCase):
    def test_only_live_loopback(self):
        with patch.object(m.socket, "if_nameindex", create=True) as names, patch.object(Path, "read_text") as flags:
            for devices in ([], [(1, "eth0")], [(1, "lo"), (2, "eth0")]):
                names.return_value = devices
                with self.assertRaises(m.Stop):
                    m.offline()
            flags.assert_not_called()
            names.return_value = [(1, "lo")]
            for value in ("0x8", "0x1", "unavailable"):
                flags.return_value = value
                with self.assertRaises(m.Stop):
                    m.offline()
            flags.return_value = "0x9\n"
            m.offline()
            flags.side_effect = OSError
            with self.assertRaises(m.Stop):
                m.offline()

    def test_reject_owner_or_shared_writes(self):
        with patch.object(os, "geteuid", create=True, return_value=1001):
            for uid, mode, expected in ((0, 0o755, True), (1001, 0o700, True), (1002, 0o755, False),
                                        (0, 0o775, False), (1001, 0o757, False)):
                self.assertIs(m.trusted(SimpleNamespace(st_uid=uid, st_mode=mode)), expected)

    def test_topic_storage_must_be_private_owned_and_regular(self):
        with patch.object(os, "geteuid", create=True, return_value=1001):
            for folder, kind, mode in ((True, stat.S_IFDIR, 0o700), (False, stat.S_IFREG, 0o600)):
                info = SimpleNamespace(st_uid=1001, st_mode=kind | mode, st_nlink=1)
                m.check_private(info, folder)
                for bad in (dict(st_uid=0), dict(st_uid=1002), dict(st_mode=kind | mode | 0o040),
                            dict(st_mode=stat.S_IFLNK | mode), dict(st_mode=stat.S_IFIFO | mode),
                            dict(st_mode=kind | mode | stat.S_ISUID)):
                    with self.assertRaises(m.Stop):
                        m.check_private(SimpleNamespace(**(vars(info) | bad)), folder)
                if not folder:
                    info.st_nlink = 2
                    with self.assertRaises(m.Stop):
                        m.check_private(info, folder)

    def test_only_approved_binary_paths_executable_regular_no_setid(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(m, "ROOT", root))
        self.enterContext(patch.object(m, "trusted", return_value=True))
        (root / "member-bin").mkdir()
        outside = root / "elsewhere"
        outside.write_bytes(b"fixture")
        outside.chmod(0o700)
        self.assertIsNone(m.inspect_program(outside))
        entry = root / "member-bin/codex"
        entry.write_bytes(b"fixture")
        with patch.object(os, "access", return_value=False):
            self.assertIsNone(m.inspect_program(entry))
        for flag in (stat.S_ISUID, stat.S_ISGID):
            with patch.object(Path, "resolve", return_value=entry), patch.object(Path, "stat") as info:
                info.return_value = SimpleNamespace(st_mode=flag | stat.S_IFREG | 0o755)
                self.assertIsNone(m.inspect_program(entry))

    def test_cli_only_linux_ordinary_user_and_fixed_args(self):
        run = self.enterContext(patch.object(m, "run", return_value=0))
        for name in ("getuid", "geteuid", "getgid", "getegid"):
            self.enterContext(patch.object(os, name, create=True, return_value=1001))
        with patch.object(sys, "platform", "win32"):
            self.assertEqual(m.main([]), 2)
        self.enterContext(patch.object(sys, "platform", "linux"))
        for name, value in (("getuid", 0), ("geteuid", 1002), ("getegid", 0)):
            with patch.object(os, name, return_value=value):
                self.assertEqual(m.main([]), 2)
        for args in (["--help"], ["--offline-models", "path"], ["--port"], ["--with-opencode"]):
            self.assertEqual(m.main(args), 2)
        run.assert_not_called()
        self.assertEqual(m.main([]), 0)
        self.assertEqual(m.main(["--offline-models"]), 0)
        self.assertEqual(run.call_args_list, [call(False), call(True)])
        run.side_effect = OSError("private exception")
        console = io.StringIO()
        with contextlib.redirect_stdout(console), contextlib.redirect_stderr(console):
            self.assertEqual(m.main([]), 1)
        self.assertEqual(console.getvalue(), "")

    def test_modes_opt_in_no_duplicate_or_combined_flags(self):
        for name in ("getuid", "geteuid", "getgid", "getegid"):
            self.enterContext(patch.object(os, name, create=True, return_value=1001))
        self.enterContext(patch.object(sys, "platform", "linux"))
        run = self.enterContext(patch.object(m, "run", return_value=0))
        for args in (["--topics", "--save-topics"], ["--save-topics", "path"],
                     ["--topics", "--topics"], ["--save-topics", "--save-topics"],
                     ["--offline-models"] * 2, ["--topics", "--offline-models", "--save-topics"]):
            self.assertEqual(m.main(args), 2)
        run.assert_not_called()
        for mode in ("--topics", "--save-topics"):
            for args in ([mode], [mode, "--offline-models"], ["--offline-models", mode]):
                self.assertEqual(m.main(args), 0)
                run.assert_called_with(len(args) == 2, mode)


class TestModels(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(m, "ROOT", self.root))
        self.trusted = self.enterContext(patch.object(m, "trusted", return_value=True))
        for flag in ("O_NOFOLLOW", "O_NONBLOCK"):
            if not hasattr(os, flag):
                self.enterContext(patch.object(os, flag, 0, create=True))
        self.file = self.root / "offline-models.json"
        self.profiles = {name: {"port": 18080 + i, "model": f"test-{name}"}
                         for i, name in enumerate(("codex", "opencode", "pi", "claude", "qwen"))}

    def make(self, member, profiles):
        folder = self.root / member
        folder.mkdir()
        cwd, env = m.environment(folder, member, "fixed-path", profiles)
        self.assertTrue(Path(cwd).is_dir())
        return env

    def test_default_no_files_or_env_credentials_for_any_member(self):
        self.file.write_bytes(b"invalid")
        with patch.dict(os.environ, {"ANTHROPIC_AUTH_TOKEN": "host", "OPENAI_API_KEY": "host"}):
            for member in IDS:
                env = self.make(member, {})
                self.assertFalse(any(key.startswith(("OPENAI_", "ANTHROPIC_")) for key in env))
                self.assertFalse(any(f.is_file() for f in Path(env["HOME"]).rglob("*")))

    def test_opt_in_uses_named_member_only(self):
        self.file.write_bytes(m.encode(self.profiles))
        profiles = m.load_models()
        self.assertEqual(profiles, self.profiles)
        with patch.dict(os.environ, {"ANTHROPIC_AUTH_TOKEN": "host", "OPENAI_API_KEY": "host"}):
            envs = {member: self.make(member, profiles) for member in IDS}
        for member, env in envs.items():
            self.assertNotIn("host", env.values())
            self.assertEqual(any(k.startswith("OPENAI_") for k in env), member == "qwen")
            self.assertEqual(any(k.startswith("ANTHROPIC_") for k in env), member == "claude")
        claude = envs["claude"]
        self.assertEqual(claude["ANTHROPIC_BASE_URL"], "http://127.0.0.1:18083")
        self.assertEqual(claude["ANTHROPIC_AUTH_TOKEN"], "offline-placeholder")
        self.assertEqual(claude["ANTHROPIC_MODEL"], "test-claude")
        qwen = envs["qwen"]
        self.assertEqual(qwen["OPENAI_BASE_URL"], "http://127.0.0.1:18084/v1")
        self.assertEqual(qwen["OPENAI_API_KEY"], "offline-placeholder")
        self.assertEqual(qwen["OPENAI_MODEL"], "test-qwen")
        self.assertEqual(json.loads((Path(qwen["HOME"]) / ".qwen/settings.json").read_bytes()),
                         {"security": {"auth": {"selectedType": "openai"}}})
        conf = Path(envs["codex"]["CODEX_HOME"]) / "config.toml"
        codex = tomllib.loads(conf.read_text(encoding="utf-8"))
        self.assertEqual(codex["sandbox_mode"], "read-only")
        self.assertEqual(codex["approval_policy"], "on-request")
        self.assertEqual(codex["model"], "test-codex")
        provider = codex["model_providers"][codex["model_provider"]]
        self.assertEqual(provider["base_url"], "http://127.0.0.1:18080/v1")
        self.assertIs(provider["requires_openai_auth"], False)
        conf = Path(envs["opencode"]["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        oc = json.loads(conf.read_bytes())
        self.assertEqual(oc["permission"], {"*": "deny"})
        self.assertEqual(oc["enabled_providers"], ["localpc"])
        self.assertEqual(oc["provider"]["localpc"]["options"],
                         {"baseURL": "http://127.0.0.1:18081/v1", "apiKey": "offline-placeholder"})
        directory = Path(envs["pi"]["PI_CODING_AGENT_DIR"])
        pi = json.loads((directory / "models.json").read_bytes())["providers"]["localpc"]
        self.assertEqual(pi["baseUrl"], "http://127.0.0.1:18082/v1")
        self.assertEqual(pi["apiKey"], "offline-placeholder")
        self.assertEqual(json.loads((directory / "settings.json").read_bytes())["defaultModel"], "test-pi")

    def test_optional_config_rejects_untrusted_sources(self):
        with self.assertRaises(FileNotFoundError):
            m.load_models()
        self.file.write_bytes(m.encode(self.profiles))
        self.trusted.return_value = False
        with self.assertRaises(m.Stop):
            m.load_models()
        self.trusted.return_value = True
        (self.root / "second").hardlink_to(self.file)
        with self.assertRaises(m.Stop):
            m.load_models()

    def test_reject_alternate_endpoints_extra_fields_and_duplicates(self):
        cfg = self.profiles["codex"]
        cases = [
            b"", b"[]", b"{}", b"\xff", b" " * 4097,
            b'{"pi":{"model":"local","port":1024,"port":1024}}',
            b'{"pi":{"model":"local","port":1024},"pi":{"model":"local","port":1024}}',
            m.encode({"other": cfg}), m.encode({"codex": None}), m.encode({"codex": {"model": "local"}}),
            *(m.encode({"codex": dict(cfg, **{k: "extra"})}) for k in ("url", "env", "argv", "key", "home")),
            *(m.encode({"qwen": dict(cfg, port=x)}) for x in (0, 1, 1023, 3030, 31443, 65536, 1234.0, True, "1234")),
            *(m.encode({"claude": dict(cfg, model=x)}) for x in ([], True, "", "-m", "/p", "x\nq", "A" * 65, 'a"b')),
        ]
        for i, raw in enumerate(cases):
            self.file.write_bytes(raw)
            with self.subTest(index=i), self.assertRaises(m.Stop):
                m.load_models()

    def test_boundary_ports_and_model(self):
        for port in (1024, 65535):
            models = {"claude": {"port": port, "model": "A1-._" + "x" * 59}}
            self.file.write_bytes(m.encode(models))
            self.assertEqual(m.load_models(), models)

    def test_extra_member_models_opt_in(self):
        profiles = {name: {"port": 18080 + i, "model": "test"}
                    for i, name in enumerate(("gemini", "deepseek", "kimi"))}
        self.file.write_bytes(m.encode(profiles))
        models = m.load_models()

        def configure_extra(member, env, cfg):
            env["FIXTURE"] = f"{member}/{cfg['port']}"

        with patch.dict(sys.modules, {"extra_models": SimpleNamespace(configure_extra=configure_extra)}):
            for i, name in enumerate(("gemini", "deepseek", "kimi")):
                self.assertEqual(self.make(name, models)["FIXTURE"], f"{name}/{18080 + i}")


class TestSession(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.bin = self.root / "member-bin"
        self.bin.mkdir()
        for name in EXES:
            (self.bin / name).write_bytes(b"fixture")
            (self.bin / name).chmod(0o700)
        self.enterContext(patch.object(m, "ROOT", self.root))
        self.enterContext(patch.object(m, "SYSTEM_BIN", ()))
        # Windows 的盘符和访问控制与 Linux 不同，模拟本机已确认的安装目录。
        self.enterContext(patch.object(m, "search_dirs", return_value=[self.bin]))
        self.enterContext(patch.object(m, "trusted", return_value=True))
        self.enterContext(patch.object(m, "offline"))
        self.popen = self.enterContext(patch.object(m.subprocess, "Popen", side_effect=AssertionError))
        self.native = Mock(return_value=("replied", "答"))
        self.acp = Mock(return_value=("replied", "答"))
        self.enterContext(patch.dict(sys.modules, {
            "member_native": SimpleNamespace(invoke=self.native),
            "member_acp": SimpleNamespace(invoke=self.acp),
        }))
        self.session = m.Session(self.root, [self.bin], {})

    def tearDown(self):
        self.popen.assert_not_called()
        self.assertFalse(list(self.root.glob("turn-*")))

    def submit(self, raw):
        return self.session.advance(raw, lambda: None)

    def new_topics(self, store=None):
        self.session = m.Session(self.root, [self.bin], {}, topics=True, store=store)
        return self.session.view()

    def test_v3_modes_and_topics_are_strict(self):
        with self.assertRaises(m.Stop):
            self.submit(topic_turn())
        initial = self.new_topics()
        expected = [{"id": x, "state": "found"} for x in IDS]
        self.assertEqual(initial, {"v": 3, "phase": "idle", "seq": 0, "restored": -1,
                                   "members": expected, "messages": []})
        for raw in (turn(), topic_turn().replace(b'"topic":', b'"topic":1,"topic":'),
                    topic_turn().replace(b'"id":', b'"restored":1,"id":'),
                    *(topic_turn(topic=x) for x in (0, -1, 2, 7, True, "1", 1.0, None, []))):
            with self.assertRaises(m.Stop):
                self.submit(raw)
        self.native.assert_not_called()
        for seq in range(1, 7):
            view = self.submit(topic_turn(seq, seq))
            self.assertEqual(view["restored"], -1)
            self.assertEqual(view["messages"][-1]["topic"], seq)
        with self.assertRaises(m.Stop):
            self.submit(topic_turn(7, 7))
        for seq in range(7, 13):
            view = self.submit(topic_turn(seq, 13 - seq))
            self.assertEqual(view["seq"], seq)
        with self.assertRaises(m.Stop):
            self.submit(topic_turn(13))
        self.assertEqual(self.native.call_count, 12)

    def test_v3_prompt_isolated_by_topic_member_and_success_global_member_state(self):
        self.new_topics()
        for seq in range(1, 5):
            self.native.return_value = ("replied", f"答{seq}")
            self.submit(topic_turn(seq, text=f"问{seq}"))
        self.submit(topic_turn(5, 2, text="新话题"))
        self.assertEqual(self.native.call_args.args[3], "新话题")
        self.submit(topic_turn(6, 1, member="kimi", text="另一成员"))
        self.assertEqual(self.acp.call_args.args[3], "另一成员")
        self.native.return_value = ("auth", "")
        self.submit(topic_turn(7, 1, text="未成功"))
        self.native.return_value = ("verified", "")
        v = self.submit(topic_turn(8, 2, text="", op="probe"))
        self.assertEqual(self.native.call_args.args[3], "")
        self.assertEqual(v["members"][1]["state"], "verified")
        self.native.return_value = ("replied", "续答")
        v = self.submit(topic_turn(9, 1, text="续问"))
        sent = self.native.call_args.args[3]
        self.assertTrue(sent.endswith("续问"))
        for value in ("答1", "问1", "新话题", "未成功", "另一成员"):
            self.assertNotIn(value, sent)
        for seq in (2, 3, 4):
            self.assertIn(f"问{seq}", sent)
            self.assertIn(f"答{seq}", sent)
        self.assertEqual(v["members"][1]["state"], "replied")

    def test_save_restore_only_terminal_history_no_replay(self):
        store = MemoryStore()
        v = self.new_topics(store)
        self.assertEqual((v["restored"], v["seq"]), (0, 0))
        self.assertIsNotNone(store.raw)
        self.native.return_value = ("replied", "只给一")
        self.submit(topic_turn(1, 1, text="甲"))
        self.native.return_value = ("blocked", "")
        v = self.submit(topic_turn(2, 2, text="乙"))
        self.assertEqual(v["restored"], 0)
        saved = store.raw
        self.assertEqual(json.loads(saved)["messages"], v["messages"])
        for field in (str(self.root), "HOME", "pc-pair.json", "offline-placeholder", "members", "busy"):
            self.assertNotIn(field.encode("utf-8"), saved)
        self.native.side_effect = lambda *args: args[-1]()
        with self.assertRaises(m.Stop):
            self.session.advance(topic_turn(3), Mock(side_effect=[None, None, m.Stop()]))
        self.assertEqual(store.raw, saved)
        self.native.reset_mock(side_effect=True)
        resumed = self.new_topics(store)
        self.assertEqual(resumed, dict(v, restored=2))
        self.native.assert_not_called()
        self.acp.assert_not_called()
        with self.assertRaises(m.Stop):
            self.submit(topic_turn(2))
        self.native.return_value = ("replied", "续")
        v = self.submit(topic_turn(3, 1, text="继续"))
        sent = self.native.call_args.args[3]
        self.assertIn("只给一", sent)
        self.assertNotIn("乙", sent)
        self.assertEqual(v["restored"], 2)
        self.assertEqual(self.new_topics(store), dict(v, restored=3))
        self.native.assert_called_once()

    def test_restore_rejects_missing_member_and_keeps_saved_bytes(self):
        store = MemoryStore()
        self.new_topics(store)
        self.submit(topic_turn())
        saved = store.raw
        (self.bin / "codex").unlink()
        with self.assertRaises(m.Stop):
            self.new_topics(store)
        self.assertEqual(saved, store.raw)
        self.native.assert_called_once()

    def test_restore_detects_valid_json_text_corruption(self):
        store = MemoryStore()
        self.new_topics(store)
        self.submit(topic_turn(text="hello"))
        self.assertIn(b"hello", store.raw)
        damaged = store.raw.replace(b"hello", b"hallo")
        self.assertEqual(json.loads(damaged)["messages"][0]["text"], "hallo")
        store.raw = damaged
        with self.assertRaises(m.Stop):
            self.new_topics(store)
        self.assertEqual(store.raw, damaged)
        self.native.assert_called_once()

    def test_restore_rejects_bad_records_and_does_not_rewrite(self):
        first = dict(json.loads(topic_turn()), state="replied", reply="答")
        second = dict(first, seq=2, topic=2)
        invalid = [None, {}, [None], [dict(first, env={})], [dict(first, id="unknown")],
                   [dict(first, seq=True)], [second], [first, first], [first, dict(second, topic=3)],
                   [dict(first, state="busy", reply="")], [dict(first, state="found", reply="")],
                   [dict(first, state="auth")], [dict(first, state="verified", reply="")],
                   [dict(first, op="probe", text="")], [dict(first, text=" ")], [dict(first, reply="\r")],
                   [dict(first, reply="x" * 2049)], [dict(first, reply="pc-pair.json")],
                   [dict(first, reply="offline-placeholder")], [dict(first, topic=True)],
                   [dict(first, topic=1.0)], [dict(first, topic=2)], [dict(first, state=None)],
                   [dict(first, seq=i) for i in range(1, 14)],
                   [dict(first, seq=i, topic=i) for i in range(1, 8)],
                   *([{k: v for k, v in first.items() if k != key}] for key in first)]
        valid = saved_bytes([first, second])
        self.assertEqual(self.new_topics(MemoryStore(valid))["restored"], 2)
        cases = [b"", b"[]", b"{}", b"\xff", b" " * 65537, valid.replace(b'"v":3', b'"v":3,"v":3'),
                 valid.replace(b'"v":3', b'"v":3.0'), valid.replace(b'"v":3', b'"v":2'),
                 valid.replace(b'"v":3', b'"v":3,"token":"x"'), m.encode({"v": 3, "messages": []}),
                 *(saved_bytes(items) for items in invalid)]
        for i, raw in enumerate(cases):
            store = MemoryStore(raw)
            with self.subTest(index=i):
                with self.assertRaises(m.Stop):
                    self.new_topics(store)
                self.assertEqual(store.raw, raw)
        self.native.assert_not_called()
        self.acp.assert_not_called()

    def test_restore_global_limit_and_save_failure_no_extra_turn(self):
        store = MemoryStore()
        self.new_topics(store)
        for seq in range(1, 12):
            self.submit(topic_turn(seq, 1 if seq % 2 else 2))
        previous = store.raw
        with patch.object(store, "save", side_effect=OSError()), self.assertRaises(OSError):
            self.submit(topic_turn(12))
        self.assertEqual(self.session.view()["seq"], 11)
        self.assertEqual(previous, store.raw)
        self.assertEqual(self.new_topics(store)["restored"], 11)
        self.assertEqual(self.submit(topic_turn(12))["restored"], 11)
        self.assertEqual(self.new_topics(store)["restored"], 12)
        with self.assertRaises(m.Stop):
            self.submit(topic_turn(13))
        self.assertEqual(self.native.call_count, 13)

    def test_initial_passive_order_and_absent(self):
        (self.bin / "dsh").unlink()
        (self.bin / "agy").unlink()
        (self.bin / "agy").mkdir()
        session = m.Session(self.root, [self.bin], {})
        expected = [{"id": x, "state": "absent" if x in ("antigravity", "deepseek") else "found"} for x in IDS]
        self.assertEqual(session.view(), {"v": 2, "phase": "idle", "seq": 0, "members": expected, "messages": []})
        for member in ("antigravity", "deepseek"):
            with self.assertRaises(m.Stop):
                session.advance(turn(member=member), Mock())
        self.native.assert_not_called()
        self.acp.assert_not_called()

    def test_routes_and_strictly_one_call(self):
        self.assertEqual(list(m.COMMANDS.items()), list(zip(IDS, EXES)))
        for member, name in zip(IDS, EXES):
            with self.subTest(member=member):
                self.session = m.Session(self.root, [self.bin], {})
                handler = self.native if member in ("claude", "pi", "codex", "codearts") else self.acp
                handler.return_value = ("verified", "")
                first = self.submit(turn(1, member, "", "probe"))
                self.assertEqual(handler.call_args.args[:4], (member, str(self.bin / name), "probe", ""))
                handler.return_value = ("replied", "完成")
                second = self.submit(turn(2, member, " --示例 \t\n&<> \u2028\u2029 "))
                self.assertEqual(handler.call_args.args[3], " --示例 \t\n&<> \u2028\u2029 ")
                self.assertEqual(first["messages"], second["messages"][:-1])
                self.assertEqual(first["members"][IDS.index(member)]["state"], "verified")
                self.assertEqual(second["members"][IDS.index(member)]["state"], "replied")
                self.assertEqual(second["messages"][-1]["reply"], "完成")
        self.assertEqual((self.native.call_count, self.acp.call_count), (8, 24))

    def test_program_changed_no_retry(self):
        (self.bin / "codex").write_bytes(b"substituted")
        self.assertEqual(self.submit(turn())["messages"][0]["state"], "failed")
        self.native.assert_not_called()

    def test_bad_request_fails_closed(self):
        raw = turn()
        invalid = [
            raw.rstrip(), raw + raw, raw + b"\n", raw[:-1] + b"\r\n", raw + b" " * 8192 + b"\n",
            b"\xff\n", b'null\n', b'{"seq":1}\n', raw.replace(b'1,', b'1,"seq":1,'),
            raw.replace(b'1,', b'1,"args":[],'),
            raw.replace(b'"text":', b'"path":'), raw.replace(b'"text":', b'"Text":'),
            raw.replace(b'"text":', b'"te\\u0078t":"same","text":'),
            raw.replace("你好".encode(), b"\\ud800"),
            turn(0), turn(2), turn(True), turn(1.0), turn("1"), turn(None),
            turn(member="unknown"), turn(member=[]), turn(member="codex\n"),
            turn(text=""), turn(text=["file"]), turn(text=None), turn(text="　\n\t "),
            turn(text="中" * 342), turn(text="A" * 1025), turn(op="write"), turn(op="probe"),
            *(turn(text="x" + chr(i)) for i in (*range(32), 127) if i not in (9, 10)),
        ]
        for index, data in enumerate(invalid):
            with self.subTest(index=index), self.assertRaises(m.Stop):
                self.submit(data)
        self.assertEqual(self.session.messages, [])
        self.native.assert_not_called()
        self.acp.assert_not_called()

    def test_limit_duplicate_and_replay(self):
        for seq in range(1, 13):
            before = self.session.view()
            after = self.submit(turn(seq, text="猫" * 341 + "A"))
            self.assertEqual(after["messages"][:-1], before["messages"])
            with self.assertRaises(m.Stop):
                self.submit(turn(seq))
        with self.assertRaises(m.Stop):
            self.submit(turn(13))
        self.assertEqual(self.native.call_count, 12)

    def test_recent_replied_same_member_only(self):
        for seq in range(1, 5):
            self.native.return_value = ("replied", f"回复{seq}")
            self.submit(turn(seq, text=f"问题{seq}"))
        self.submit(turn(5, member="qwen", text="另一成员"))
        self.assertEqual(self.acp.call_args.args[3], "另一成员")
        self.native.return_value = ("auth", "")
        self.submit(turn(6, text="失败问题"))
        self.submit(turn(7, text="", op="probe"))
        self.assertEqual(self.native.call_args.args[3], "")
        view = self.submit(turn(8, text="继续"))
        sent = self.native.call_args.args[3]
        self.assertTrue(sent.endswith("继续"))
        for value in ("回复1", "问题1", "失败问题", "另一成员"):
            self.assertNotIn(value, sent)
        for seq in (2, 3, 4):
            self.assertIn(f"问题{seq}", sent)
            self.assertIn(f"回复{seq}", sent)
        self.assertEqual(view["messages"][-1]["text"], "继续")
        self.assertEqual(view["messages"][0]["reply"], "回复1")

    def test_escaped_history_fits_native_text(self):
        self.native.return_value = ("replied", "\\" * 2048)
        for i in range(1, 5):
            self.submit(turn(i, text='"' * 1024))
        sent = self.native.call_args.args[3]
        self.assertLessEqual(len(sent.encode("utf-8")), 16384)
        self.assertTrue(sent.endswith('"' * 1024))
        self.assertIn("\\" * 4096, sent)

    def test_reply_exceeds_view_fails_without_editing_history(self):
        self.native.return_value = ("replied", '"' * 2048)
        for i in range(1, 11):
            old = self.submit(turn(i, text='"' * 1024))
        view = self.submit(turn(11, text='"' * 1024))
        self.assertLessEqual(len(m.encode(view)) - 1, 65536)
        self.assertEqual(old["messages"], view["messages"][:-1])
        self.assertEqual(view["messages"][-1]["state"], "failed")
        self.assertEqual(view["messages"][-1]["reply"], "")

    def test_result_shape_and_utf8(self):
        for invalid in (None, [], ["replied", "x"], ("replied",), ("replied", True), ("replied", "x", 1),
                        ("unknown", ""), ("busy", ""), ("found", ""), ("auth", "detail"), ("blocked", "trace"),
                        ("replied", " "), ("replied", "A" * 2049), ("replied", "中" * 683),
                        ("replied", "x\r"), ("replied", "\udfff"), ("replied", str(self.root / "file")),
                        ("replied", "offline-placeholder"), ("replied", "pc-pair.json")):
            self.assertEqual(m.outcome(invalid, "chat", self.root), m.FAILED)
        self.assertEqual(m.outcome(("verified", ""), "chat", self.root), m.FAILED)
        self.assertEqual(m.outcome(("replied", "x"), "probe", self.root), m.FAILED)
        for op in ("chat", "probe"):
            for state in ("auth", "blocked", "failed"):
                self.assertEqual(m.outcome((state, ""), op, self.root), (state, ""))
        self.native.return_value = ("replied", "中" * 682 + "\t\n")
        self.assertEqual(self.submit(turn())["messages"][0]["reply"], self.native.return_value[1])

    def test_environment_empty_and_disposable(self):
        observed = []

        def record(member, exe, op, text, cwd, env, deadline, check):
            check()
            observed.append((Path(cwd), env, deadline - m.time.monotonic()))
            (Path(env["HOME"]) / "discard").write_bytes(b"fixture")
            return "replied", "完成"

        self.native.side_effect = record
        with patch.dict(os.environ, {"HOME": "host", "HTTPS_PROXY": "proxy", "CLOWDER_BIN": "host",
                                     "OPENAI_API_KEY": "fixture", "PATH": "untrusted", "NODE_OPTIONS": "fixture"}):
            self.submit(turn(1))
            self.submit(turn(2))
        self.assertEqual(len(observed), 2)
        self.assertNotEqual(observed[0][1]["HOME"], observed[1][1]["HOME"])
        for cwd, env, seconds in observed:
            self.assertTrue(170 < seconds <= 180)
            self.assertNotIn("fixture", env.values())
            self.assertNotIn("host", env.values())
            self.assertNotIn("HTTPS_PROXY", env)
            self.assertEqual(env["PATH"], str(self.bin))
            self.assertEqual(Path(env["CODEX_HOME"]), Path(env["HOME"]) / ".codex")
            for folder in [cwd, *[Path(v) for k, v in env.items() if "HOME" in k or k.endswith("DIR")]]:
                self.assertTrue(folder.is_relative_to(self.root))
                self.assertFalse(folder.exists())

    def test_protocol_failure_silent_one_turn(self):
        def fail(*args):
            print("unexpected diagnostic", file=sys.stderr)
            print("unexpected output")
            raise RuntimeError("private exception")

        self.native.side_effect = fail
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            msg = self.submit(turn())["messages"][-1]
        self.assertEqual(out.getvalue(), "")
        self.assertEqual((msg["state"], msg["reply"]), m.FAILED)
        self.assertEqual(self.native.call_count, 1)

    def test_deadline_checked_after_invoke(self):
        with patch.object(m.time, "monotonic", side_effect=[1, 1, 182]):
            msg = self.submit(turn())["messages"][-1]
        self.assertEqual((msg["state"], msg["reply"]), m.FAILED)
        self.native.assert_called_once()

    def test_disconnect_in_protocol_is_fatal(self):
        self.native.side_effect = lambda *args: args[-1]()
        with self.assertRaises(m.Stop):
            self.session.advance(turn(), Mock(side_effect=[None, None, m.Stop()]))
        self.assertEqual(self.session.messages, [])
        self.native.assert_called_once()

    def test_one_shot_cancellation_propagates_after_cleanup(self):
        self.native.side_effect = lambda *args: args[-1]()
        signal = Interrupted()
        with self.assertRaises(Interrupted) as err:
            self.session.advance(turn(), Mock(side_effect=[None, None, signal, None]))
        self.assertIs(err.exception, signal)
        self.assertEqual(self.session.messages, [])
        self.native.assert_called_once()

    def test_no_local_endpoint_echo(self):
        self.session.models = {"codex": {"port": 18080, "model": "test"}}
        self.native.return_value = ("replied", "http://127.0.0.1:18080/v1")
        msg = self.submit(turn())["messages"][-1]
        self.assertEqual((msg["state"], msg["reply"]), m.FAILED)

    def test_view_exact_json_limit_excludes_lf(self):
        expected = self.session.view(dict(json.loads(turn()), state="replied", reply="答"))
        size = len(m.encode(expected)) - 1
        with patch.object(m, "VIEW_LIMIT", size):
            self.assertEqual(self.submit(turn()), expected)
        with patch.object(m, "VIEW_LIMIT", size), self.assertRaises(m.Stop):
            self.submit(turn(2))
        self.native.assert_called_once()


class TestPipe(unittest.TestCase):
    def setUp(self):
        self.clock = 100
        self.enterContext(patch.object(m.time, "monotonic", side_effect=lambda: self.clock))
        self.enterContext(patch.object(m.time, "sleep", side_effect=self.advance))
        self.offline = self.enterContext(patch.object(m, "offline"))
        self.io = self.enterContext(patch.object(m, "os"))
        self.io.read.side_effect = BlockingIOError
        self.proc = Mock()
        self.proc.poll.return_value = None
        self.proc.stdout.fileno.return_value = 20
        self.proc.stdin.fileno.return_value = 21
        self.interrupted = Mock()
        self.pipe = m.Pipe(self.proc, self.interrupted)

    def advance(self, delay):
        self.clock += delay

    def test_fragmented_request_nonblocking(self):
        frame = turn(text="猫🐱\t\n\u2028\u2029")
        self.io.read.side_effect = [BlockingIOError(), frame[:3], frame[3:-5], frame[-5:], BlockingIOError()]
        self.assertEqual(self.pipe.receive(), frame)
        self.assertEqual(self.io.set_blocking.call_args_list, [call(20, False), call(21, False)])

    def test_partial_frame_deadline(self):
        self.io.read.side_effect = [b"{"] + [BlockingIOError()] * 60
        with self.assertRaises(m.Stop):
            self.pipe.receive()
        self.assertTrue(102 <= self.clock < 103)

    def test_extra_oversized_eof_and_unsolicited_frames(self):
        for parts in ([turn() + turn(2)], [turn(), turn(2)], [b"x" * 8193], [b""], [OSError()]):
            self.io.read.side_effect = parts
            with self.assertRaises(m.Stop):
                self.pipe.receive()
        self.io.read.side_effect = [turn()]
        with self.assertRaises(m.Stop):
            self.pipe.send({})
        self.io.write.assert_not_called()

    def test_write_complete_without_replay(self):
        view = {"messages": ["文字"]}
        data = m.encode(view)
        self.io.write.side_effect = [BlockingIOError(), 3, len(data) - 3]
        self.pipe.send(view)
        self.assertEqual(self.io.write.call_args_list, [call(21, data), call(21, data), call(21, data[3:])])

    def test_stalled_or_invalid_writes(self):
        with self.assertRaises(m.Stop):
            self.pipe.send({"messages": ["x" * 65536]})
        self.io.write.assert_not_called()
        self.io.write.return_value = 0
        with self.assertRaises(m.Stop):
            self.pipe.send({})
        self.io.write.side_effect = BlockingIOError
        with self.assertRaises(m.Stop):
            self.pipe.send({})
        self.assertTrue(105 <= self.clock < 106)

    def test_gateway_exit_network_change_and_total_deadline(self):
        self.proc.poll.return_value = 0
        with self.assertRaises(m.Stop):
            self.pipe.check()
        self.proc.poll.return_value = None
        self.pipe.check()
        self.offline.side_effect = m.Stop()
        self.advance(1)
        with self.assertRaises(m.Stop):
            self.pipe.check()
        self.offline.side_effect = None
        self.advance(2399)
        with self.assertRaises(m.Stop):
            self.pipe.check()

    def test_pair_announcement_only_after_publish(self):
        directory = Path("fixture")
        path = directory / "pc-pair.json"
        private = Mock(side_effect=[None, FileNotFoundError(), None, SimpleNamespace(st_size=1, st_nlink=2),
                                    None, SimpleNamespace(st_size=1, st_nlink=1)])
        output = io.StringIO()
        with patch.dict(sys.modules, {"run_paired": SimpleNamespace(private=private)}), contextlib.redirect_stdout(output):
            self.pipe.announce(directory)
        self.assertEqual(output.getvalue(), f"PAIR_PATH {path}\n")
        self.assertEqual(private.call_args_list, [call(directory, 0o700, stat.S_ISDIR), call(path, 0o600, stat.S_ISREG)] * 3)

    def test_empty_or_invalid_pair_not_announced(self):
        for size, nlink in ((0, 1), (8193, 1), (10, 3)):
            private = Mock(side_effect=[None, SimpleNamespace(st_size=size, st_nlink=nlink)])
            console = io.StringIO()
            with patch.dict(sys.modules, {"run_paired": SimpleNamespace(private=private)}), \
                    contextlib.redirect_stdout(console), self.assertRaises(m.Stop):
                self.pipe.announce(Path("fixture"))
            self.assertEqual(console.getvalue(), "")


class Interrupted(Exception):
    signum = 15


class TestLifecycle(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.bundle = SimpleNamespace(path=self.base / "bin/pcpair")
        self.interrupt = Mock()
        self.sl = SimpleNamespace(LabInterrupted=Interrupted, Lab=Mock())
        self.checksum = Mock(return_value=self.bundle)
        paired = SimpleNamespace(sl=self.sl, private=Mock(), check_gateway=self.checksum,
                                 protect_cleanup=lambda: contextlib.nullcontext(self.interrupt))
        self.enterContext(patch.dict(sys.modules, {"run_paired": paired}))
        self.enterContext(patch.object(m, "TEMP_ROOT", self.base))
        self.enterContext(patch.object(m, "ROOT", self.base))
        self.enterContext(patch.object(m, "offline"))
        self.enterContext(patch.object(m, "search_dirs", return_value=[]))
        self.load = self.enterContext(patch.object(m, "load_models", return_value={}))
        self.popen = self.enterContext(patch.object(m.subprocess, "Popen"))
        self.proc = self.popen.return_value
        self.proc.poll.return_value = 0
        self.pipe = self.enterContext(patch.object(m, "Pipe")).return_value
        self.pipe.receive.side_effect = Interrupted()

    def tearDown(self):
        self.assertEqual(list(self.base.iterdir()), [])
        self.assertNotIn(str(self.base), sys.path)

    def test_v3_opt_in_storage_checked_before_pairing(self):
        store = MemoryStore()
        with patch.object(m, "saved_topics", create=True, side_effect=lambda: contextlib.nullcontext(store)) as opened:
            self.assertEqual(m.run(False), 143)
            self.assertEqual(m.run(True, "--topics"), 143)
            opened.assert_not_called()
            self.assertEqual(self.pipe.send.call_args.args[0]["restored"], -1)
            self.assertEqual(m.run(False, "--save-topics"), 143)
            self.assertEqual(self.pipe.send.call_args.args[0]["restored"], 0)
            self.assertEqual(self.pipe.send.call_args.args[0]["seq"], 0)
            self.assertEqual(len({c.kwargs["cwd"] for c in self.popen.call_args_list}), 3)
            store.raw = b"bad record"
            with self.assertRaises(m.Stop):
                m.run(True, "--save-topics")
            self.assertEqual(self.popen.call_count, 3)
            self.assertEqual(store.raw, b"bad record")

    def test_idle_then_interrupt_cleanup_uses_owned_gateway(self):
        self.assertEqual(m.run(False), 143)
        self.load.assert_not_called()
        self.assertEqual(self.checksum.call_args_list, [call(), call(self.bundle)])
        self.popen.assert_called_once()
        args, opts = self.popen.call_args
        self.assertEqual(args[0], [str(self.bundle.path), opts["cwd"]])
        self.assertEqual(opts["env"], {"LANG": "C.UTF-8"})
        self.assertTrue(opts["start_new_session"])
        self.assertEqual(opts["stderr"], m.subprocess.DEVNULL)
        self.pipe.send.assert_called_once_with(m.Session(self.base, [], {}).view())
        self.pipe.announce.assert_called_once_with(Path(opts["cwd"]))
        self.proc.stdin.close.assert_called_once()
        self.proc.wait.assert_called_once_with(timeout=2)
        self.proc.stdout.close.assert_called_once()
        self.sl.Lab._stop_owned_process.assert_not_called()

    def test_hash_change_blocks_launch(self):
        self.checksum.side_effect = [self.bundle, ValueError()]
        with self.assertRaises(ValueError):
            m.run(True)
        self.load.assert_called_once()
        self.popen.assert_not_called()

    def test_interrupt_before_exec(self):
        self.interrupt.side_effect = [None, Interrupted()]
        self.assertEqual(m.run(False), 143)
        self.popen.assert_not_called()

    def test_stop_owned_process_on_shutdown_timeout(self):
        self.proc.wait.side_effect = m.subprocess.TimeoutExpired("fixture", 2)
        self.proc.poll.return_value = 1
        with self.assertRaises(m.Stop):
            m.run(False)
        self.sl.Lab._stop_owned_process.assert_called_once_with(self.proc, timeout=2)
        self.proc.stdout.close.assert_called_once()

    def test_no_dispatch_if_offline_gate_fails(self):
        with patch.object(m, "offline", side_effect=m.Stop()), self.assertRaises(m.Stop):
            m.run(True)
        self.load.assert_not_called()
        self.checksum.assert_not_called()
        self.popen.assert_not_called()


@unittest.skipUnless(sys.platform == "linux", "需要 Linux 目录描述符、文件模式和 flock")
class TestTopicFiles(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.base / "blank"
        self.home.mkdir(mode=0o700)
        self.enterContext(patch.dict(os.environ, {"HOME": str(self.home)}))
        self.folder = self.home / ".clowder-pc-topics-v3"
        self.file = self.folder / "messages.json"

    def create(self):
        with m.saved_topics() as store:
            return m.Session(self.base, [], {}, topics=True, store=store).view()

    def test_private_open_lock_round_trip_and_atomic_failure(self):
        with m.saved_topics() as store:
            session = m.Session(self.base, [], {}, topics=True, store=store)
            self.assertEqual(session.view()["restored"], 0)
            for path, mode in ((self.folder, 0o700), (self.file, 0o600)):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
                self.assertEqual(path.stat().st_uid, os.geteuid())
            saved = self.file.read_bytes()
            self.assertEqual(json.loads(saved)["messages"], [])
            with self.assertRaises((m.Stop, OSError)):
                self.create()
            with patch.object(os, "replace", side_effect=OSError()), self.assertRaises(OSError):
                store.save(b"never publish")
            self.assertEqual(self.file.read_bytes(), saved)
            self.assertEqual(list(self.folder.iterdir()), [self.file])
            previous = self.file.stat()
            store.save(saved)
            self.assertFalse(os.path.samestat(previous, self.file.stat()))
        self.assertEqual(self.create()["restored"], 0)

    def test_reject_links_and_non_private_or_nonempty_home(self):
        target = self.base / "elsewhere"
        target.mkdir(mode=0o700)
        self.folder.symlink_to(target, target_is_directory=True)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.assertEqual(list(target.iterdir()), [])
        self.folder.unlink()
        self.home.chmod(0o755)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.home.chmod(0o700)
        (self.home / "user-file").write_bytes(b"existing")
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.assertEqual(list(self.home.iterdir()), [self.home / "user-file"])
        alias = self.base / "alias"
        alias.symlink_to(target, target_is_directory=True)
        for home in (alias, "", "relative"):
            with patch.dict(os.environ, {"HOME": str(home)}), self.assertRaises((m.Stop, OSError)):
                self.create()
        self.assertEqual(list(target.iterdir()), [])

    def test_reject_mode_corruption_hardlink_symlink_fifo(self):
        self.create()
        self.folder.chmod(0o750)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.folder.chmod(0o700)
        self.file.chmod(0o640)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.file.chmod(0o600)
        target = self.base / "outside"
        target.hardlink_to(self.file)
        data = target.read_bytes()
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.file.unlink()
        self.file.symlink_to(target)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.assertEqual(target.read_bytes(), data)
        self.file.unlink()
        os.mkfifo(self.file, 0o600)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.file.unlink()
        self.file.write_bytes(b"broken")
        self.file.chmod(0o600)
        with self.assertRaises((m.Stop, OSError)):
            self.create()
        self.assertEqual(self.file.read_bytes(), b"broken")

    def test_reject_changed_file_after_load_without_overwrite(self):
        self.create()
        with m.saved_topics() as store:
            data = store.read()
            self.file.write_bytes(b"changed")
            with self.assertRaises((m.Stop, OSError)):
                store.save(data)
            self.assertEqual(self.file.read_bytes(), b"changed")


if __name__ == "__main__":
    unittest.main()
