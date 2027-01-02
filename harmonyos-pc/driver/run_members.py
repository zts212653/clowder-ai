#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""鸿蒙 PC v2/v3 成员调度器。只在断网专用 Linux 实验机运行。"""
from contextlib import ExitStack, contextmanager, nullcontext, redirect_stderr, redirect_stdout
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).absolute().parent
TEMP_ROOT = Path("/tmp")
SYSTEM_BIN = (Path("/usr/local/bin"), Path("/usr/bin"), Path("/bin"))
COMMANDS = {
    "claude": "claude", "codex": "codex", "antigravity": "agy", "pi": "pi",
    "kimi": "kimi", "opencode": "opencode", "deepseek": "dsh", "grok": "grok",
    "devin": "devin", "gemini": "gemini", "copilot": "copilot", "cursor": "cursor-agent",
    "qwen": "qwen", "codebuddy": "codebuddy", "trae": "traecli", "codearts": "codearts",
}
NATIVE = {"claude", "codex", "pi", "codearts"}
MODEL_MEMBERS = {"claude", "codex", "opencode", "pi", "qwen", "gemini", "deepseek", "kimi"}
PLACEHOLDER = "offline-placeholder"
MAX_TURNS = 12
MAX_TOPICS = 6
TOPIC_DIR = ".clowder-pc-topics-v3"
TOPIC_FILE = "messages.json"
TOPIC_STAGE = ".messages.tmp"
VIEW_LIMIT = 65536
REQUEST_LIMIT = 8192
PROMPT_LIMIT = 16384
FAILED = ("failed", "")


class Stop(BaseException):
    """配对器、隔离环境或管道失效，禁止继续分派。"""


class Expired(BaseException):
    """本轮超时，由协议模块在 finally 中回收自己的子进程。"""


class WatchInterrupted(BaseException):
    """监护回调抛出的普通异常不能降级成单次对话失败。"""


def require(ok):
    if not ok:
        raise Stop()


def offline():
    # 即使其他接口当前为 DOWN，也不允许在本实验中启用。
    try:
        require([name for _, name in socket.if_nameindex()] == ["lo"])
        flags = int(Path("/sys/class/net/lo/flags").read_text(encoding="ascii"), 0)
    except (OSError, ValueError):
        raise Stop() from None
    require(flags & 0x9 == 0x9)  # IFF_UP | IFF_LOOPBACK


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def decode(raw):
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise Stop() from None
    require(type(obj) is dict)
    return obj


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"


def trusted(st):
    return st.st_uid in (0, os.geteuid()) and not st.st_mode & 0o022


def load_models():
    """只解析固定文件、固定字段。调用者不提供 URL、凭据、命令行或文件路径。"""
    path = ROOT / "offline-models.json"
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and trusted(before))
    with open(path, "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
        st = os.fstat(src.fileno())
        require(os.path.samestat(before, st) and st.st_nlink == 1 and trusted(st))
        raw = src.read(4097)
    require(len(raw) <= 4096)
    models = decode(raw)
    require(models and models.keys() <= MODEL_MEMBERS)
    for cfg in models.values():
        require(type(cfg) is dict and cfg.keys() == {"port", "model"})
        port, model = cfg["port"], cfg["model"]
        require(type(port) is int and 1024 <= port <= 65535 and port not in (3030, 31443))
        require(type(model) is str and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", model))
    return models


def configure(member, env, cfg):
    host = f"http://127.0.0.1:{cfg['port']}"
    base = host + "/v1"
    model = cfg["model"]
    if member == "claude":
        env.update(ANTHROPIC_BASE_URL=host, ANTHROPIC_AUTH_TOKEN=PLACEHOLDER, ANTHROPIC_MODEL=model)
    elif member == "qwen":
        env.update(OPENAI_BASE_URL=base, OPENAI_API_KEY=PLACEHOLDER, OPENAI_MODEL=model)
        directory = Path(env["HOME"]) / ".qwen"
        directory.mkdir(mode=0o700)
        (directory / "settings.json").write_bytes(encode({"security": {"auth": {"selectedType": "openai"}}}))
    elif member == "codex":
        directory = Path(env["CODEX_HOME"])
        (directory / "config.toml").write_text(f'''model = "{model}"
model_provider = "localpc"
sandbox_mode = "read-only"
approval_policy = "on-request"
web_search = "disabled"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"

[model_providers.localpc]
name = "Offline PC Lab"
base_url = "{base}"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
''', encoding="utf-8")
    elif member == "opencode":
        directory = Path(env["OPENCODE_CONFIG_DIR"])
        provider = {
            "npm": "@ai-sdk/openai-compatible", "name": "PC Lab",
            "options": {"baseURL": base, "apiKey": PLACEHOLDER},
            "models": {model: {"name": model, "tool_call": False,
                               "limit": {"context": 100000, "output": 4000}}},
        }
        (directory / "opencode.json").write_bytes(encode({
            "provider": {"localpc": provider}, "enabled_providers": ["localpc"],
            "model": "localpc/" + model, "small_model": "localpc/" + model,
            "permission": {"*": "deny"}, "autoupdate": False,
        }))
    elif member == "pi":
        directory = Path(env["PI_CODING_AGENT_DIR"])
        provider = {"baseUrl": base, "api": "openai-completions",
                    "apiKey": PLACEHOLDER, "models": [{"id": model, "name": model}]}
        (directory / "models.json").write_bytes(encode({"providers": {"localpc": provider}}))
        (directory / "settings.json").write_bytes(encode({
            "defaultProvider": "localpc", "defaultModel": model, "retry": {"enabled": False},
        }))
    elif member in ("gemini", "deepseek", "kimi"):
        from extra_models import configure_extra
        configure_extra(member, env, cfg)


def environment(root, member, path, models):
    home, cwd = root / "home", root / "work"
    folders = {
        "HOME": home, "TMPDIR": root / "tmp", "XDG_RUNTIME_DIR": root / "run",
        "XDG_CONFIG_HOME": home / ".config", "XDG_CACHE_HOME": home / ".cache",
        "XDG_DATA_HOME": home / ".local/share", "XDG_STATE_HOME": home / ".local/state",
    }
    special = {
        "codex": ("CODEX_HOME", home / ".codex"),
        "claude": ("CLAUDE_CONFIG_DIR", home / ".claude"),
        "opencode": ("OPENCODE_CONFIG_DIR", home / ".config/opencode"),
        "pi": ("PI_CODING_AGENT_DIR", home / ".pi/agent"),
    }
    if member in special:
        key, directory = special[member]
        folders[key] = directory
    for folder in [cwd, *folders.values()]:
        folder.mkdir(mode=0o700, parents=True)
    env = {name: str(value) for name, value in folders.items()}
    env.update(PATH=path, LANG="C.UTF-8", LC_ALL="C.UTF-8", TERM="dumb",
               GIT_TERMINAL_PROMPT="0", NPM_CONFIG_OFFLINE="true")
    if member == "opencode":
        env.update(OPENCODE_DB=":memory:", OPENCODE_DISABLE_AUTOUPDATE="true",
                   OPENCODE_DISABLE_MODELS_FETCH="true", OPENCODE_DISABLE_DEFAULT_PLUGINS="true")
    elif member == "pi":
        env.update(PI_SKIP_VERSION_CHECK="1")
    elif member == "claude":
        env.update(DISABLE_AUTOUPDATER="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    if member in models:
        configure(member, env, models[member])
    return str(cwd), env


@dataclass(frozen=True)
class Program:
    entry: Path
    target: Path
    identity: tuple


def search_dirs():
    # 不使用进程 PATH。支持 Linux 的 /bin 合并布局和专用包内工具目录。
    result = []
    for folder in (ROOT / "member-bin", *SYSTEM_BIN):
        try:
            resolved = folder.resolve(strict=True)
            st = resolved.stat()
            if (resolved in (ROOT / "member-bin", *SYSTEM_BIN) and resolved not in result
                    and ":" not in str(resolved) and stat.S_ISDIR(st.st_mode) and trusted(st)):
                result.append(resolved)
        except (OSError, RuntimeError):
            continue
    return result


def inspect_program(entry):
    try:
        target = entry.resolve(strict=True)
        # npm 的命令链接常指向同一系统安装树中的脚本。
        roots = (ROOT / "member-bin", Path("/usr"), Path("/bin"), Path("/opt"))
        base = next((base for base in roots if target.is_relative_to(base)), None)
        if base is None:
            return None
        st = target.stat()
        if (not stat.S_ISREG(st.st_mode) or st.st_mode & (stat.S_ISUID | stat.S_ISGID)
                or not trusted(st) or not os.access(target, os.X_OK)):
            return None
        for parent in target.parents:
            if not trusted(parent.stat()):
                return None
            if parent == base:
                break
        return Program(entry, target, (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns, st.st_mtime_ns))
    except (OSError, RuntimeError):
        return None


def discover(dirs):
    found = {}
    for member, name in COMMANDS.items():
        for folder in dirs:
            program = inspect_program(folder / name)
            if program is not None:
                found[member] = program
                break
    return found


def valid_text(text, limit):
    # 与窗口的正文校验保持一致，避免无法显示的回复被写入恢复记录。
    if (type(text) is not str or len(text) > limit or not text.replace("\ufeff", "").strip()
            or "-----BEGIN CERTIFICATE-----" in text
            or re.search(r"[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]", text)):
        return False
    try:
        return len(text.encode("utf-8")) <= limit
    except UnicodeError:
        return False


def validate_turn(data, seq, programs, max_topic):
    keys = {"seq", "id", "op", "text"}
    if max_topic is not None:
        keys.add("topic")
        topic = data.get("topic")
        require(type(topic) is int and 1 <= topic <= min(MAX_TOPICS, max_topic + 1))
    require(data.keys() == keys)
    require(type(data["seq"]) is int and data["seq"] == seq and 1 <= seq <= MAX_TURNS)
    require(type(data["id"]) is str and data["id"] in programs)
    require((data["op"] == "probe" and data["text"] == "") or
            (data["op"] == "chat" and valid_text(data["text"], 1024)))


def request(raw, seq, programs, max_topic=None):
    require(len(raw) <= REQUEST_LIMIT and raw.endswith(b"\n") and b"\n" not in raw[:-1] and b"\r" not in raw)
    data = decode(raw)
    validate_turn(data, seq, programs, max_topic)
    return data


def prompt(data, messages):
    if data["op"] == "probe":
        return ""
    recent = [{"user": item["text"], "assistant": item["reply"]} for item in messages
              if item["id"] == data["id"] and item.get("topic") == data.get("topic")
              and item["state"] == "replied"][-3:]
    # 历史转成 JSON 后引号等会翻倍。仅从发给模型的背景移除最老整轮。
    while recent:
        text = ("以下是本成员近期对话记录，仅作背景。\n" + encode(recent).decode("utf-8")
                + "本轮用户消息\n" + data["text"])
        if len(text.encode("utf-8")) <= PROMPT_LIMIT:
            return text
        recent.pop(0)
    return data["text"]


def outcome(value, op, root, private_values=()):
    if type(value) is not tuple or len(value) != 2 or not all(type(x) is str for x in value):
        return FAILED
    state, reply = value
    if state == "replied" and op == "chat" and valid_text(reply, 2048):
        hidden = (str(root), str(ROOT), PLACEHOLDER, "pc-pair.json", *private_values)
        if any(item in reply for item in hidden):
            return FAILED
        return value
    if reply == "" and (state in ("auth", "blocked", "failed") or (op == "probe" and state == "verified")):
        return value
    return FAILED


def invoke(member, *args):
    if member in NATIVE:
        from member_native import invoke as call
    else:
        from member_acp import invoke as call
    return call(member, *args)


def check_private(st, directory):
    require(st.st_uid == os.geteuid() != 0)
    if directory:
        require(stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o700)
    else:
        require(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600 and st.st_nlink == 1)


def file_stamp(st):
    check_private(st, False)
    return st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns, st.st_mtime_ns


def topic_record(messages):
    # 检出仍可解析成有效 JSON 的意外损坏。本地校验和不提供身份认证。
    return {"v": 3, "messages": messages, "sha256": hashlib.sha256(encode(messages)).hexdigest()}


class TopicStore:
    """目录描述符和独占锁在整个配对周期内有效。写入前检查目标仍是上次的版本。"""

    def __init__(self, home, home_fd, directory):
        self.home = home
        self.home_fd = home_fd
        self.directory = directory
        self.previous = None

    def current(self):
        require(self.home.resolve(strict=True) == self.home)
        for path, fd in ((self.home, self.home_fd), (self.home / TOPIC_DIR, self.directory)):
            st = path.lstat()
            check_private(st, True)
            require(os.path.samestat(st, os.fstat(fd)))
        require(os.listdir(self.home_fd) == [TOPIC_DIR])
        try:
            st = os.stat(TOPIC_FILE, dir_fd=self.directory, follow_symlinks=False)
        except FileNotFoundError:
            return None
        return file_stamp(st)

    def read(self):
        self.previous = self.current()
        if self.previous is None:
            return None
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(TOPIC_FILE, flags, dir_fd=self.directory)
        with os.fdopen(fd, "rb") as src:
            require(file_stamp(os.fstat(fd)) == self.previous)
            raw = src.read(VIEW_LIMIT + 1)
            require(0 < len(raw) <= VIEW_LIMIT and self.current() == self.previous)
            return raw

    def save(self, raw):
        require(0 < len(raw) <= VIEW_LIMIT and self.current() == self.previous)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(TOPIC_STAGE, flags, 0o600, dir_fd=self.directory)
        with os.fdopen(fd, "wb") as out:
            own = os.fstat(fd)
            try:
                check_private(own, False)
                require(out.write(raw) == len(raw))
                out.flush()
                os.fsync(fd)
                require(self.current() == self.previous)
                staged = os.stat(TOPIC_STAGE, dir_fd=self.directory, follow_symlinks=False)
                check_private(staged, False)
                require(os.path.samestat(staged, own) and staged.st_size == len(raw))
                if self.previous is None:
                    # 首次发布只允许创建，不覆盖恰巧出现的同名文件。
                    os.link(TOPIC_STAGE, TOPIC_FILE, src_dir_fd=self.directory,
                            dst_dir_fd=self.directory, follow_symlinks=False)
                    os.unlink(TOPIC_STAGE, dir_fd=self.directory)
                else:
                    os.replace(TOPIC_STAGE, TOPIC_FILE, src_dir_fd=self.directory, dst_dir_fd=self.directory)
                os.fsync(self.directory)
                self.previous = file_stamp(os.fstat(fd))
                require(self.current() == self.previous)
            finally:
                try:
                    staged = os.stat(TOPIC_STAGE, dir_fd=self.directory, follow_symlinks=False)
                    if os.path.samestat(staged, own):
                        os.unlink(TOPIC_STAGE, dir_fd=self.directory)
                except FileNotFoundError:
                    pass


@contextmanager
def saved_topics():
    import fcntl
    name = os.environ.get("HOME", "")
    home = Path(name)
    require(home.is_absolute() and str(home) == name and home.resolve(strict=True) == home)
    before = home.lstat()
    check_private(before, True)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        home_fd = os.open(home, flags)
        stack.callback(os.close, home_fd)
        require(os.path.samestat(before, os.fstat(home_fd)))
        entries = os.listdir(home_fd)
        require(entries in ([], [TOPIC_DIR]))
        if not entries:
            os.mkdir(TOPIC_DIR, 0o700, dir_fd=home_fd)
            os.fsync(home_fd)
        directory = os.open(TOPIC_DIR, flags, dir_fd=home_fd)
        stack.callback(os.close, directory)
        check_private(os.fstat(directory), True)
        # 锁目录本身，避免原子替换数据文件后锁随旧文件失效。
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(os.listdir(directory) in ([], [TOPIC_FILE]))
        yield TopicStore(home, home_fd, directory)


class Session:
    def __init__(self, root, dirs, models, *, topics=False, store=None):
        self.root = root
        self.dirs = dirs
        self.programs = discover(dirs)
        self.models = models
        self.messages = []
        self.store = store
        self.restored = -1 if topics else None
        if store is not None:
            require(topics)
            raw = store.read()
            if raw is None:
                store.save(encode(topic_record([])))
            else:
                self.restore(raw)
            self.restored = len(self.messages)
            require(len(encode(self.view())) <= VIEW_LIMIT + 1)

    def hidden(self, member):
        exe = self.programs[member]
        values = [str(exe.entry), str(exe.target)]
        if member in self.models:
            values.append(f"127.0.0.1:{self.models[member]['port']}")
        return values

    def restore(self, raw):
        require(len(raw) <= VIEW_LIMIT)
        saved = decode(raw)
        require(saved.keys() == {"v", "messages", "sha256"} and type(saved["v"]) is int and saved["v"] == 3)
        items = saved["messages"]
        require(type(items) is list and len(items) <= MAX_TURNS)
        highest = 0
        for seq, item in enumerate(items, 1):
            require(type(item) is dict and {"state", "reply"} <= item.keys())
            data = {key: value for key, value in item.items() if key not in ("state", "reply")}
            validate_turn(data, seq, self.programs, highest)
            result = (item["state"], item["reply"])
            require(outcome(result, data["op"], self.root, self.hidden(data["id"])) == result)
            highest = max(highest, data["topic"])
        require(saved["sha256"] == topic_record(items)["sha256"])
        self.messages = items

    def view(self, extra=None):
        messages = self.messages if extra is None else [*self.messages, extra]
        states = {m: "found" if m in self.programs else "absent" for m in COMMANDS}
        for msg in messages:
            states[msg["id"]] = msg["state"]
        view = {"v": 2, "phase": "idle", "seq": len(messages),
                "members": [{"id": m, "state": state} for m, state in states.items()],
                "messages": [item.copy() for item in messages]}
        if self.restored is not None:
            view.update(v=3, restored=self.restored)
        return view

    def fits(self, item):
        view = self.view(item)
        # 保存后下次启动的 restored 可能从一位数变为两位数。
        if self.store is not None:
            view["restored"] = view["seq"]
        return len(encode(view)) <= VIEW_LIMIT + 1

    def dispatch(self, data, watch):
        member = data["id"]
        exe = self.programs[member]
        deadline = time.monotonic() + 180

        def check():
            try:
                watch()
            except Exception as exc:
                raise WatchInterrupted() from exc
            if time.monotonic() >= deadline:
                raise Expired()

        watch()
        offline()
        text = prompt(data, self.messages)
        # 每次临时目录均独立。协议返回后只保留已经核验过的可见问答。
        with tempfile.TemporaryDirectory(dir=self.root, prefix="turn-") as tmp:
            try:
                cwd, env = environment(Path(tmp), member, ":".join(map(str, self.dirs)), self.models)
                if self.dirs != search_dirs() or inspect_program(exe.entry) != exe:
                    return FAILED
                check()
                with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
                    value = invoke(member, str(exe.entry), data["op"], text, cwd, env, deadline, check)
                check()
                return outcome(value, data["op"], self.root, self.hidden(member))
            except WatchInterrupted as exc:
                raise exc.__cause__ from None
            except (Exception, Expired):
                return FAILED

    def advance(self, raw, watch):
        highest = None if self.restored is None else max((m["topic"] for m in self.messages), default=0)
        data = request(raw, len(self.messages) + 1, self.programs, highest)
        # 视图上限是 JSON 长度，网关的读缓冲另留了 1 字节 LF。
        failed = dict(data, state="failed", reply="")
        require(self.fits(failed))
        state, reply = self.dispatch(data, watch)
        watch()
        item = dict(data, state=state, reply=reply)
        if not self.fits(item):
            item = failed
        if self.store is not None:
            self.store.save(encode(topic_record([*self.messages, item])))
        self.messages.append(item)
        return self.view()


class Pipe:
    """pcpair 是唯一的请求源。发送或执行过程中若提前收到第二条请求，立即停止。"""

    def __init__(self, proc, interrupted):
        self.proc = proc
        self.interrupted = interrupted
        self.deadline = time.monotonic() + 40 * 60
        self.next_network_check = 0
        self.rx, self.tx = proc.stdout.fileno(), proc.stdin.fileno()
        os.set_blocking(self.rx, False)
        os.set_blocking(self.tx, False)

    def check(self, deadline=None, receiving=False):
        self.interrupted()
        now = time.monotonic()
        require(now < self.deadline and (deadline is None or now < deadline))
        require(self.proc.poll() is None)
        if now >= self.next_network_check:
            offline()
            self.next_network_check = now + 1
        try:
            data = os.read(self.rx, REQUEST_LIMIT + 1)
        except BlockingIOError:
            return b""
        except OSError:
            raise Stop() from None
        require(receiving and data)
        return data

    def receive(self):
        data, deadline = b"", None
        while True:
            piece = self.check(deadline, receiving=True)
            if not piece:
                time.sleep(0.05)
                continue
            if deadline is None:
                deadline = time.monotonic() + 2
            data += piece
            require(len(data) <= REQUEST_LIMIT)
            if b"\n" in data:
                require(data.index(b"\n") == len(data) - 1)
                self.check(deadline)
                return data

    def send(self, view):
        raw = encode(view)
        require(len(raw) <= VIEW_LIMIT + 1)
        deadline = time.monotonic() + 5
        while raw:
            self.check(deadline)
            try:
                count = os.write(self.tx, raw)
            except BlockingIOError:
                time.sleep(0.05)
                continue
            require(count > 0)
            raw = raw[count:]

    def announce(self, directory):
        from run_paired import private
        path = directory / "pc-pair.json"
        deadline = time.monotonic() + 20
        while True:
            self.check(deadline)
            private(directory, 0o700, stat.S_ISDIR)
            try:
                st = private(path, 0o600, stat.S_ISREG)
            except FileNotFoundError:
                st = None
            if st is not None:
                require(0 < st.st_size <= 8192 and st.st_nlink in (1, 2))
                if st.st_nlink == 1:
                    self.check(deadline)
                    print("PAIR_PATH", path, flush=True)
                    return
            time.sleep(0.05)


@contextmanager
def gateway(directory, bundle, interrupted):
    from run_paired import check_gateway, private, sl
    private(directory, 0o700, stat.S_ISDIR)
    require(not any(directory.iterdir()))
    checked = check_gateway(bundle)
    offline()
    interrupted()
    proc = subprocess.Popen(
        [str(checked.path), str(directory)], cwd=str(directory), env={"LANG": "C.UTF-8"},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        bufsize=0, start_new_session=True,
    )
    try:
        yield Pipe(proc, interrupted)
    finally:
        try:
            proc.stdin.close()
        finally:
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                sl.Lab._stop_owned_process(proc, timeout=2)
            finally:
                proc.stdout.close()
        require(proc.poll() == 0)


def serve(pipe, directory, session):
    pipe.send(session.view())
    pipe.announce(directory)
    while True:
        raw = pipe.receive()
        pipe.send(session.advance(raw, pipe.check))


def start(paired, with_models, mode=None):
    try:
        with paired.protect_cleanup() as interrupted:
            offline()
            bundle = paired.check_gateway()
            models = load_models() if with_models else {}
            dirs = search_dirs()
            interrupted()
            with tempfile.TemporaryDirectory(dir=TEMP_ROOT, prefix="pc-members-") as tmp:
                root = Path(tmp)
                paired.private(root, 0o700, stat.S_ISDIR)
                directory = root / "pair"
                directory.mkdir(mode=0o700)
                with (saved_topics() if mode == "--save-topics" else nullcontext()) as store:
                    session = Session(root, dirs, models, topics=mode is not None, store=store)
                    with gateway(directory, bundle, interrupted) as pipe:
                        serve(pipe, directory, session)
    except paired.sl.LabInterrupted as exc:
        return 128 + exc.signum
    return 0


def run(with_models, mode=None):
    # -I 下仅加回随包脚本目录。复用旧版校验与信号处理，不运行旧服务或旧流程。
    sys.path.insert(0, str(ROOT))
    try:
        import run_paired as paired
        return start(paired, with_models, mode)
    finally:
        sys.path.pop(0)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    flags = set(args)
    modes = flags - {"--offline-models"}
    if (len(flags) != len(args) or len(modes) > 1 or not modes <= {"--topics", "--save-topics"}
            or sys.platform != "linux"
            or os.getuid() == 0 or os.getuid() != os.geteuid() or os.getgid() != os.getegid()):
        return 2
    old = os.umask(0o077)
    try:
        models = "--offline-models" in flags
        return run(models, modes.pop()) if modes else run(models)
    except KeyboardInterrupt:
        return 130
    except (Exception, Stop, Expired):
        return 1
    finally:
        os.umask(old)


if __name__ == "__main__":
    raise SystemExit(main())
