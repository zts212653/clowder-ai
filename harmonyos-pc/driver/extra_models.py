# SPDX-License-Identifier: MIT
"""供 run_members 在新建的每轮私有目录内生成配置。输入已经过 load_models 校验。"""
import json
from pathlib import Path


def _write(path, value):
    # JSON 也是 YAML 1.2 的子集。用同一个序列化器转义配置中的字符串。
    with path.open("x", encoding="utf-8") as out:
        json.dump(value, out, ensure_ascii=False)


def configure_extra(member, env, cfg):
    host = f"http://127.0.0.1:{cfg['port']}"
    name = cfg["model"]
    home = Path(env["HOME"])
    if member == "gemini":
        folder = home / ".gemini"
        folder.mkdir(mode=0o700)
        env.update(GEMINI_API_KEY="offline-placeholder", GOOGLE_GEMINI_BASE_URL=host, GEMINI_MODEL=name)
        _write(folder / "settings.json", {
            "security": {"auth": {"selectedType": "gemini-api-key"}},
            "model": {"name": name}, "general": {"enableAutoUpdate": False},
        })
    elif member == "kimi":
        folder = home / ".kimi"
        folder.mkdir(mode=0o700)
        env["KIMI_SHARE_DIR"] = str(folder)
        (folder / "config.toml").write_text(f'''default_model = "pc"
[models.pc]
provider = "localpc"
model = "{name}"
max_context_size = 131072
[providers.localpc]
type = "openai_legacy"
base_url = "{host}/v1"
api_key = "offline-placeholder"
''', encoding="utf-8")
        (folder / "lab.md").write_text("Only answer with plain text.", encoding="utf-8")
        _write(folder / "agent.yaml", {
            "version": 1, "agent": {"name": "PC", "system_prompt_path": "./lab.md", "tools": []},
        })
    elif member == "deepseek":
        folder = home / ".dsh"
        profile = folder / "profiles/acp"
        profile.mkdir(mode=0o700, parents=True)
        env.update(DSH_HOME=str(folder), LAB_API_KEY="offline-placeholder")
        provider = {"apiKeyEnv": "LAB_API_KEY", "api": "openai-completions",
                    "baseURL": host + "/v1", "models": [{"id": name}]}
        _write(profile / "cordis.patch.yml", [
            {"id": "llm-pi-ai", "config": {"providers": {"localpc": provider}}},
            {"id": "acp", "config": {"provider": "localpc", "model": name}},
        ])
    else:
        raise ValueError("Unsupported offline member")
