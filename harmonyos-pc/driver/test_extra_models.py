# SPDX-License-Identifier: MIT
"""通过隔离驱动验证临时配置，不访问命令行程序或真实账户。"""
import json
import os
from pathlib import Path
import tempfile
import tomllib
import unittest
from unittest.mock import patch

import run_members as driver


class OfflineProfiles(unittest.TestCase):
    def test_undisplayable_answer_cannot_poison_a_saved_topic(self):
        for bad in ("a\u202eb", "x\u2066", "\ufeff", "-----BEGIN CERTIFICATE-----"):
            with self.subTest(bad=bad):
                self.assertEqual(driver.outcome(("replied", bad), "chat", Path("/private")),
                                 ("failed", ""))
                self.assertFalse(driver.valid_text(bad, 1024))

    def profile(self, member, **cfg):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        with patch.dict(os.environ, {"GEMINI_API_KEY": "not-for-guest", "OPENAI_API_KEY": "not-for-guest",
                                    "DSH_PERMISSION_MODE": "unsafe", "DEEPSEEK_API_KEY": "not-for-guest"}):
            _, env = driver.environment(folder, member, "/bin", {member: cfg} if cfg else {})
        self.assertNotIn("not-for-guest", env.values())
        self.assertNotIn("DSH_PERMISSION_MODE", env)
        self.assertEqual(Path(env["HOME"]), folder / "home")
        return Path(env["HOME"]), env

    def test_blank_without_opt_in(self):
        for name in ("gemini", "kimi", "deepseek"):
            home, env = self.profile(name)
            self.assertFalse(any(path.is_file() for path in home.rglob("*")))
            self.assertNotIn("offline-placeholder", env.values())

    def test_gemini_uses_local_api_key_provider(self):
        home, env = self.profile("gemini", port=18401, model="test-gemini")
        self.assertEqual(env.get("GOOGLE_GEMINI_BASE_URL"), "http://127.0.0.1:18401")
        self.assertEqual(env.get("GEMINI_API_KEY"), "offline-placeholder")
        cfg = json.loads((home / ".gemini/settings.json").read_bytes())
        self.assertEqual(cfg["security"]["auth"]["selectedType"], "gemini-api-key")
        self.assertEqual(cfg["model"]["name"], "test-gemini")

    def test_kimi_local_model_selection(self):
        home, _ = self.profile("kimi", port=18402, model="test-kimi")
        config = home / ".kimi/config.toml"
        self.assertTrue(config.is_file())
        cfg = tomllib.loads(config.read_text("utf-8"))
        model = cfg["models"][cfg["default_model"]]
        provider = cfg["providers"][model["provider"]]
        self.assertEqual(model["model"], "test-kimi")
        self.assertEqual(provider["base_url"], "http://127.0.0.1:18402/v1")
        self.assertEqual(provider["api_key"], "offline-placeholder")
        self.assertEqual(provider["type"], "openai_legacy")

    def test_kimi_wire_no_tools(self):
        home, env = self.profile("kimi", port=18402, model="test-kimi")
        directory = home / ".kimi"
        self.assertEqual(env.get("KIMI_SHARE_DIR"), str(directory))
        agent = json.loads((directory / "agent.yaml").read_bytes())["agent"]
        self.assertEqual(agent["tools"], [])
        self.assertNotIn("extend", agent)
        self.assertTrue((directory / agent["system_prompt_path"]).is_file())

    def test_dsh_acp_profile_and_provider_match(self):
        home, env = self.profile("deepseek", port=18403, model="test-dsh")
        self.assertEqual(env.get("DSH_HOME"), str(home / ".dsh"))
        config = home / ".dsh/profiles/acp/cordis.patch.yml"
        overrides = {entry["id"]: entry["config"] for entry in json.loads(config.read_bytes())}
        default = overrides["acp"]
        provider = overrides["llm-pi-ai"]["providers"][default["provider"]]
        self.assertEqual(default["model"], "test-dsh")
        self.assertEqual(provider["models"][0]["id"], "test-dsh")
        self.assertEqual(provider["baseURL"], "http://127.0.0.1:18403/v1")
        self.assertEqual(provider["api"], "openai-completions")
        self.assertEqual(env.get(provider["apiKeyEnv"]), "offline-placeholder")


if __name__ == "__main__":
    unittest.main()
