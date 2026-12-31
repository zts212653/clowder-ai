# SPDX-License-Identifier: MIT
"""仅限断网 Linux 实验环境。每次 invoke 独占一个非交互子进程。"""
import base64
from contextlib import contextmanager, nullcontext, suppress
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import sys
import threading
import time
from urllib.parse import urlencode


_FAILED = ("failed", "")
_VERIFIED = ("verified", "")
_LINE = 512 * 1024
_TOTAL = 8 * 1024 * 1024
_ENV = {
    "PATH", "LANG", "LC_ALL", "TERM", "HOME", "TMPDIR", "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
    "GIT_TERMINAL_PROMPT", "NPM_CONFIG_OFFLINE",
}
_CONFIG = {"claude": "CLAUDE_CONFIG_DIR", "pi": "PI_CODING_AGENT_DIR", "codex": "CODEX_HOME"}
_CLAUDE_LOCAL = {"ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"}
_ARGS = {
    "claude": ("-p", "--input-format", "stream-json", "--output-format", "stream-json",
               "--verbose", "--tools", "", "--permission-mode", "dontAsk",
               "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"),
    "pi": ("--mode", "rpc", "--no-session", "--no-tools", "--no-extensions",
           "--no-skills", "--no-prompt-templates"),
    "codex": ("app-server", "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
              "-c", "features.multi_agent=false", "-c", 'web_search="disabled"'),
    "codearts": ("serve", "--port", "0", "--hostname", "127.0.0.1"),
}


class _Stop(Exception):
    def __init__(self, state="failed"):
        self.state = state


def _require(ok, state="failed"):
    if not ok:
        raise _Stop(state)


def _error(detail):
    # 仅检查错误分支，不从诊断、回显或模型正文中提取答案。
    msg = str(detail).lower()[:8192]
    if re.search(r"permission|denied|forbidden|not trusted|untrusted|folder trust|"
                 r"trust (?:this |the )?(?:folder|directory|workspace)|权限|信任|\b403\b", msg):
        raise _Stop("blocked")
    if re.search(r"auth(?:entication|orization)?[_ -]?(?:error|required|failed)|"
                 r"unauthorized|unauthenticated|not logged in|not signed in|log[ -]?in|sign[ -]?in|"
                 r"api[ _-]?key|credentials|no model|no provider|登录|认证|\b401\b", msg):
        raise _Stop("auth")
    raise _Stop()


def _valid(text, limit):
    return (isinstance(text, str) and 0 < len(text) <= limit and text.strip()
            and not re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text)
            and len(text.encode("utf-8")) <= limit)


def _id(value):
    _require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", value))
    return value


def _object(value):
    _require(isinstance(value, dict))
    return value


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result)
        result[key] = value
    return result


def _decode(data):
    return _object(json.loads(data.decode("utf-8"), object_pairs_hook=_pairs,
                              parse_constant=lambda _: _require(False)))


def _encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class _Wire:
    """单个 I/O 线程读写管道。主线程负责 check、绝对期限和回收。"""
    def __init__(self, proc, deadline):
        self.proc = proc
        self.deadline = deadline
        self.remaining = _TOTAL
        self.closed = threading.Event()

    def time_left(self):
        seconds = self.deadline - time.monotonic()
        _require(not self.closed.is_set() and seconds > 0)
        return seconds

    def line(self, stream=None):
        self.time_left()
        data = (stream or self.proc.stdout).readline(_LINE + 1)
        self.remaining -= len(data)
        _require(self.remaining >= 0 and len(data) <= _LINE and data.endswith(b"\n"))
        return data[:-1].removesuffix(b"\r")

    def receive(self):
        return _decode(self.line())

    def send(self, obj):
        self.time_left()
        self.proc.stdin.write(_encode(obj) + b"\n")
        self.proc.stdin.flush()


@contextmanager
def _elf_entry(executable):
    # 外层脚本可能覆盖隔离变量或关闭 TLS 校验。只执行检查过的同一个原生文件。
    _require(sys.platform == "linux", "blocked")
    with open(executable, "rb", buffering=0) as binary:
        fd = binary.fileno()
        mode = os.fstat(fd).st_mode
        _require(stat.S_ISREG(mode) and not mode & (stat.S_ISUID | stat.S_ISGID), "blocked")
        head = binary.read(64)
        _require(len(head) == 64 and head.startswith(b"\x7fELF\x02\x01\x01")
                 and int.from_bytes(head[16:18], "little") in (2, 3)
                 and int.from_bytes(head[18:20], "little") in (62, 183)
                 and int.from_bytes(head[52:54], "little") == 64, "blocked")
        yield {"executable": f"/proc/self/fd/{fd}", "pass_fds": (fd,)}


def _spawn(member, executable, cwd, env):
    is_http = member == "codearts"
    with _elf_entry(executable) if is_http else nullcontext({}) as pinned:
        return subprocess.Popen(
            [executable, *_ARGS[member]], cwd=cwd, env=env, shell=False, close_fds=True,
            stdin=subprocess.DEVNULL if is_http else subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT if is_http else subprocess.DEVNULL,
            start_new_session=os.name == "posix",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), **pinned,
        )


def _claude_env(child, env):
    child.update(CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", DISABLE_AUTOUPDATER="1")
    if _CLAUDE_LOCAL.isdisjoint(env):
        return True
    url = env.get("ANTHROPIC_BASE_URL")
    model = env.get("ANTHROPIC_MODEL")
    match = isinstance(url, str) and re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})", url)
    if (not match or not 1024 <= int(match[1]) <= 65535 or int(match[1]) in (3030, 31443)
            or env.get("ANTHROPIC_AUTH_TOKEN") != "offline-placeholder" or not isinstance(model, str)
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", model)):
        return False
    child.update({key: env[key] for key in _CLAUDE_LOCAL})
    return True


def _close(wire, worker):
    wire.closed.set()
    proc = wire.proc
    # 在回收组长之前终止本次新建的进程组，不按名称查杀，不复用旧 PID。
    with suppress(OSError):
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:  # Windows 仅跑无子孙进程的测试替身
            proc.kill()
    with suppress(OSError, subprocess.TimeoutExpired):
        proc.wait(timeout=2)
    if worker.ident is not None:
        worker.join(timeout=2)
    if not worker.is_alive():
        for pipe in (proc.stdin, proc.stdout):
            if pipe is not None:
                with suppress(OSError):
                    pipe.close()


def invoke(member: str, executable: str, op: str, text: str, cwd: str,
           env: dict[str, str], deadline: float, check) -> tuple[str, str]:
    """驱动已核对程序、专用工作目录和 HOME。check 的异常原样传回。"""
    check()
    try:
        if (member not in _ARGS or not os.path.isabs(executable) or not os.path.isabs(cwd)
                or not os.path.isabs(env["HOME"]) or not env["PATH"]
                or not math.isfinite(deadline) or deadline <= time.monotonic()
                or op not in ("probe", "chat")
                or not (text == "" if op == "probe" else _valid(text, 16384))):
            return _FAILED
        child = {k: v for k, v in env.items() if k in _ENV or k == _CONFIG.get(member)}
        password = ""
        if member == "codearts":
            password = _server_env(child)
        elif member == "claude":
            if not _claude_env(child, env):
                return ("blocked", "")
        elif member == "pi":
            child["PI_SKIP_VERSION_CHECK"] = "1"
        proc = _spawn(member, executable, cwd, child)
    except _Stop as exc:
        return (exc.state, "")
    except (OSError, TypeError, KeyError, ValueError, OverflowError):
        return _FAILED

    wire = _Wire(proc, deadline)
    result = _FAILED

    def exchange():
        nonlocal result
        try:
            if member == "codearts":
                answer = _codearts(wire, text, cwd, password)
            elif member == "codex":
                answer = _codex(wire, text, cwd)
            elif member == "pi":
                answer = _pi(wire, text)
            else:
                answer = _claude(wire, text)
            if op == "probe" and answer is None:
                result = _VERIFIED
            elif op == "chat" and _valid(answer, 2048):
                _require(not any(s and s in answer for s in (cwd, child["HOME"], password,
                                                             "offline-placeholder", "pc-pair.json")))
                result = ("replied", answer)
        except _Stop as exc:
            result = (exc.state, "")
        except Exception:
            # 丢弃异常正文，含畸形 JSON、HTTP 诊断、路径及不可编码文本。
            result = _FAILED

    worker = threading.Thread(target=exchange, daemon=True, name="member-native")
    try:
        check()
        worker.start()
        while worker.is_alive():
            check()
            left = deadline - time.monotonic()
            if left <= 0:
                return _FAILED
            worker.join(min(0.05, left))
        check()
        return result if time.monotonic() < deadline else _FAILED
    finally:
        _close(wire, worker)


def _text_blocks(blocks):
    _require(isinstance(blocks, list))
    out = []
    for block in blocks:
        kind = _object(block)["type"]
        if kind == "text":
            _require(isinstance(block["text"], str))
            out.append(block["text"])
        elif kind not in ("thinking", "redacted_thinking"):
            raise _Stop("blocked")
    return "".join(out)


def _claude(wire, text):
    req = "fleet-" + secrets.token_hex(8)
    wire.send({"type": "control_request", "request_id": req, "request": {"subtype": "initialize"}})
    ready = False
    session = None
    output = []
    while True:
        event = wire.receive()
        kind = event["type"]
        if kind == "control_request":
            wire.send({"type": "control_response", "response": {"request_id": _id(event["request_id"]),
                       "subtype": "error", "error": "Permission denied"}})
            raise _Stop("blocked")
        _require(not event.get("parent_tool_use_id") and not event.get("permission_denials"), "blocked")
        if kind == "error" or event.get("is_error") or event.get("error") or event.get("errors") or (
                event.get("is_api_error_message") or event.get("isApiErrorMessage") or event.get("api_error")):
            _error([event.get(k) for k in ("error", "api_error", "errors", "message", "result")])
        if kind == "control_response":
            res = _object(event["response"])
            _require(not ready and res["request_id"] == req)
            if res["subtype"] != "success" or res.get("error"):
                _error(res)
            _object(res["response"])
            if not text:
                return None
            ready = True
            wire.send({"type": "user", "message": {"role": "user", "content": text}})
            continue
        if kind == "rate_limit_event":
            continue
        _require(ready)
        if "session_id" in event:
            sid = _id(event["session_id"])
            _require(session in (None, sid))
            session = sid
        if kind == "system" and event["subtype"] == "init":
            _require(not event.get("tools") and not event.get("mcp_servers"), "blocked")
        elif kind == "assistant":
            msg = _object(event["message"])
            _require(msg["role"] == "assistant" and not msg.get("error"))
            if str(msg.get("model")).strip().lower() == "<synthetic>":
                _error(msg.get("content"))
            _require(msg.get("stop_reason") != "tool_use", "blocked")
            _require(msg.get("stop_reason") in (None, "end_turn", "stop_sequence"))
            content = _text_blocks(msg["content"])
            if content:
                output.append(content)
        elif kind == "result":
            if event["subtype"] != "success" or event.get("is_error") is not False:
                _error(event.get("result"))
            _require(event.get("stop_reason") in (None, "end_turn", "stop_sequence"))
            _require(output and event["result"] in ("".join(output), "\n".join(output)))
            return event["result"]
        else:
            raise _Stop("blocked" if kind.startswith(("tool", "user", "permission")) else "failed")


def _pi_response(event, ident, command):
    _require(event["type"] == "response" and event["id"] == ident and event["command"] == command)
    if event.get("success") is not True or event.get("error"):
        _error(event.get("error"))


def _pi_answer(msg):
    _require(msg["role"] == "assistant")
    if msg.get("errorMessage") or msg.get("stopReason") == "error":
        _error(msg.get("errorMessage"))
    _require(msg.get("stopReason") != "toolUse", "blocked")
    _require(msg["stopReason"] == "stop")
    return _text_blocks(msg["content"])


def _pi(wire, text):
    wire.send({"id": "state", "type": "get_state"})
    event = wire.receive()
    _require(not event["type"].startswith(("tool", "extension_ui", "permission")), "blocked")
    _pi_response(event, "state", "get_state")
    state = _object(event["data"])
    _require(not state.get("isStreaming") and not state.get("isCompacting"))
    _require(_valid(state.get("sessionId"), 512) or state.get("isStreaming") is False
             or _valid(_object(state.get("model"))["id"], 512))
    if not text:
        return None
    wire.send({"id": "chat", "type": "prompt", "message": text})
    ack = ended = False
    answer = None
    while not (ack and ended):
        event = wire.receive()
        kind = event["type"]
        if kind.startswith(("tool", "extension_ui", "permission")) or event.get("toolResults"):
            raise _Stop("blocked")
        if kind == "response":
            _require(not ack)
            _pi_response(event, "chat", "prompt")
            ack = True
            continue
        if (kind in ("error", "auto_retry_start") or event.get("error") or event.get("aborted")
                or event.get("errorMessage") or event.get("finalError") or event.get("success") is False):
            _error(event)
        if kind == "message_update":
            update = _object(event["assistantMessageEvent"])
            _require(not update["type"].startswith("tool"), "blocked")
            if update["type"] == "error":
                _error(update)
            _require(answer is None)
        elif kind in ("message_start", "message_end", "turn_end"):
            msg = _object(event["message"])
            if msg["role"] == "system":
                # Pi 1.12.0 会在用户消息前投递系统上下文。只忽略文本，不参与回复或终态。
                _require(kind in ("message_start", "message_end") and answer is None, "blocked")
                _require(not any(msg.get(k) for k in ("error", "errorMessage", "stopReason", "toolCallId",
                                                       "toolCalls", "toolResults", "permission")), "blocked")
                content = msg.get("content", "")
                _require(isinstance(content, str) or (isinstance(content, list) and
                         all(_object(b).get("type") == "text" and isinstance(b.get("text"), str)
                             for b in content)), "blocked")
                continue
            _require(msg["role"] in ("user", "assistant"), "blocked")
            _require(answer is None or kind == "turn_end")
            if msg["role"] == "assistant" and kind != "message_start":
                full = _pi_answer(msg)
                _require(answer is None or answer == full)
                if kind == "message_end":
                    answer = full
        elif kind in ("agent_end", "agent_settled"):
            _require(not event.get("willRetry") and answer is not None)
            if event.get("messages"):
                _require(isinstance(event["messages"], list) and _pi_answer(event["messages"][-1]) == answer)
            ended = True
        else:
            _require(kind in ("agent_start", "turn_start"))
    return answer


def _rpc_frame(wire):
    frame = wire.receive()
    _require(frame.get("jsonrpc", "2.0") == "2.0")
    if "method" in frame:
        if "id" in frame:
            # 无任何可调用工具。拒绝服务器反向请求，随即结束该专用进程。
            wire.send({"id": frame["id"], "error": {"code": -32601, "message": "Permission denied"}})
            raise _Stop("blocked")
        _require("result" not in frame and "error" not in frame)
        if frame["method"] == "error":
            _error(frame.get("params"))
        if frame["method"] == "remoteControl/status/changed":
            # 只允许禁用状态的单向通知。任何带 id 的反向请求已在上方拒绝。
            params = frame.get("params")
            _require(isinstance(params, dict) and params.get("status") == "disabled"
                     and not params.get("enabled") and not params.get("connected"), "blocked")
        if re.search("approval|permission|tool|commandExecution|fileChange", frame["method"], re.I):
            raise _Stop("blocked")
    return frame


_NOTICE = {
    "thread/status/changed", "thread/name/updated", "thread/tokenUsage/updated",
    "thread/settings/updated", "account/rateLimits/updated", "account/updated",
    "model/rerouted", "configWarning", "deprecationNotice", "warning",
    "mcpServer/startupStatus/updated", "skills/changed", "app/list/updated", "remoteControl/status/changed",
}


def _rpc(wire, idx, method, params, pending=None):
    wire.send({"id": idx, "method": method, "params": params})
    while True:
        frame = _rpc_frame(wire)
        if "method" not in frame:
            _require(type(frame["id"]) is int and frame["id"] == idx)
            if "error" in frame:
                _error(frame["error"])
            return _object(frame["result"])
        if frame["method"] in _NOTICE:
            continue
        if method == "thread/start" and frame["method"] == "thread/started":
            continue
        # 有些版本在 turn/start 回执前先投递同一轮的通知。待 ID 可核对再消费。
        _require(pending is not None and len(pending) < 128)
        pending.append(frame)


def _codex_item(item):
    kind = _object(item)["type"]
    _require(kind in ("agentMessage", "reasoning", "userMessage", "plan"), "blocked")
    if kind != "agentMessage" or item.get("phase") == "commentary":
        return None
    _require(item.get("phase") in (None, "final_answer"))
    _require(not item.get("error"))
    return _id(item["id"]), item.get("text")


def _codex(wire, text, cwd):
    hello = _rpc(wire, 1, "initialize", {"clientInfo": {"name": "clowder", "version": "0.0.8"}})
    _require(_valid(hello["userAgent"], 4096))
    wire.send({"method": "initialized"})
    if not text:
        return None
    thread = _rpc(wire, 2, "thread/start", {
        "cwd": cwd, "approvalPolicy": "on-request", "sandbox": "read-only", "ephemeral": True,
    })
    _require(thread.get("approvalPolicy") == "on-request"
             and thread["sandbox"].get("type") == "readOnly"
             and thread["sandbox"].get("networkAccess", False) is False, "blocked")
    tid = _id(thread["thread"]["id"])
    pending = []
    start = _rpc(wire, 3, "turn/start", {
        "threadId": tid, "approvalPolicy": "on-request",
        "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
        "input": [{"type": "text", "text": text}],
    }, pending)
    turn = _id(start["turn"]["id"])
    _require(start["turn"].get("status", "inProgress") == "inProgress")
    final = None
    unfinished = set()
    while True:
        frame = pending.pop(0) if pending else _rpc_frame(wire)
        method = frame["method"]
        if method in _NOTICE:
            continue
        p = _object(frame["params"])
        if method == "thread/started":
            _require(p["thread"]["id"] == tid)
            continue
        _require(p["threadId"] == tid)
        if method in ("turn/started", "turn/completed"):
            done = _object(p["turn"])
            _require(done["id"] == turn and p.get("turnId", turn) == turn)
            if done.get("error"):
                _error(done["error"])
            if method == "turn/started":
                _require(done["status"] == "inProgress")
                continue
            _require(done["status"] == "completed" and isinstance(done.get("items", []), list))
            for item in done.get("items", []):
                answer = _codex_item(item)
                if item["type"] == "agentMessage":
                    unfinished.discard(_id(item["id"]))
                if answer is not None:
                    _require(final is None or final == answer)
                    final = answer
            _require(final is not None and not unfinished)
            return final[1]
        _require(p["turnId"] == turn)
        if method in ("item/started", "item/completed"):
            answer = _codex_item(p["item"])
            if p["item"]["type"] == "agentMessage":
                key = _id(p["item"]["id"])
                if method == "item/started":
                    unfinished.add(key)
                else:
                    unfinished.discard(key)
            if method == "item/completed" and answer is not None:
                _require(final is None)
                final = answer
        elif method == "item/agentMessage/delta":
            unfinished.add(_id(p["itemId"]))
        else:
            _require(method in ("item/reasoning/textDelta",
                                "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded",
                                "turn/plan/updated"))


_LOOPBACK = "127.0.0.1"
_DENY = [{"permission": "*", "pattern": "*", "action": "deny"}]


def _server_env(child):
    password = secrets.token_hex(24)
    config = Path(child["HOME"]) / ".codeartsdoer"
    child.update(
        CODEARTS_SERVER_PASSWORD=password, SCENARIO="codeartsdoer", PLUGIN_ENV="hc",
        KERNEL_CONFIG_DIR=str(config), KERNEL_DATA_DIR=str(config / "cli-data"),
        KERNEL_STATE_DIR=str(config / "state"), OPENCODE_CHANNEL="latest",
        OPENCODE_CONFIG=str(config / "codearts_cli.json"), OPENCODE_ALWAYS_NOTIFY_UPDATE="false",
        OPENCODE_CONFIG_FILE="codearts_cli.json,codearts_cli.jsonc",
        OPENCODE_PERMISSION='{"*":"deny"}',
        OPENCODE_CONFIG_CONTENT='{"permission":{"*":"deny"},"autoupdate":false}',
        CODEAGENT_USE_MESSAGE_FEEDBACK="false", OPENCODE_DISABLE_MODELS_FETCH="1",
        OPENCODE_DISABLE_AUTOUPDATE="true", OPENCODE_DISABLE_DEFAULT_PLUGINS="true",
        CODEARTS_DISABLE_AUTO_UPDATE="true", OMO_SEND_ANONYMOUS_TELEMETRY="0",
    )
    return password


def _owns_listener(pid, port):
    """只认可本次 Linux 子进程持有的 IPv4 回环监听套接字。"""
    if sys.platform != "linux":
        return False
    root = Path("/proc") / str(pid)
    endpoint = f"0100007F:{port:04X}"
    sockets = set()
    with (root / "net" / "tcp").open("r", encoding="ascii") as table:
        for row in table:
            cols = row.split()
            if len(cols) > 9 and cols[1] == endpoint and cols[3] == "0A":
                sockets.add("socket:[" + cols[9] + "]")
    if len(sockets) != 1:
        return False
    for entry in (root / "fd").iterdir():
        with suppress(FileNotFoundError):
            if os.readlink(entry) in sockets:
                return True
    return False


def _port(wire):
    for _ in range(128):
        line = re.sub(rb"\x1b\[[0-9;]*m", b"", wire.line()).strip()
        # 26.12.8.5 的非交互启动拒绝可能先于监听地址，行尾含工作目录，不回传。
        if "文件夹未被信任".encode("utf-8") in line:
            raise _Stop("blocked")
        if re.search(rb"untrusted|not trusted|folder trust|trust (this |the )?(workspace|directory|folder)|"
                     rb"permission denied|login required|authentication required|not logged in", line, re.I):
            _error(line)
        if b"://" in line:
            match = re.search(rb"(?:^|\s)http://127\.0\.0\.1:([1-9][0-9]{0,4})/?$", line)
            _require(match and line.count(b"://") == 1, "blocked")
            port = int(match[1])
            _require(1024 <= port <= 65535 and port not in (3030, 31443), "blocked")
            return port
    raise _Stop()


class _Loopback:
    def __init__(self, wire, port, cwd, password):
        self.wire = wire
        self.port = port
        self.query = "?" + urlencode({"directory": cwd})
        self.basic = base64.b64encode(("codearts:" + password).encode("ascii")).decode("ascii")

    @contextmanager
    def request(self, path, body=None, *, challenge=False, stream=False):
        # 不跟随重定向，不使用环境代理。先证明监听者是本轮进程，再发送凭据。
        pid = self.wire.proc.pid
        _require(_owns_listener(pid, self.port), "blocked")
        conn = http.client.HTTPConnection(_LOOPBACK, self.port, timeout=self.wire.time_left())
        try:
            conn.connect()
            _require(conn.sock.getpeername() == (_LOOPBACK, self.port)
                     and _owns_listener(pid, self.port), "blocked")
            self.wire.time_left()
            headers = {"Accept": "text/event-stream" if stream else "application/json",
                       "Connection": "close"}
            if not challenge:
                headers["Authorization"] = "Basic " + self.basic
                path += self.query
            if body is not None:
                headers["Content-Type"] = "application/json"
            conn.request("GET" if body is None else "POST", path,
                         None if body is None else _encode(body), headers)
            with conn.getresponse() as response:
                if challenge:
                    _require(response.status == 401, "blocked")
                else:
                    if response.status in (401, 403):
                        _error(response.status)
                    _require(response.status in (200, 201, 202, 204))
                    _require(not response.getheader("Content-Encoding"))
                    if stream:
                        _require(response.status == 200 and
                                 response.headers.get_content_type() == "text/event-stream")
                yield response
        finally:
            conn.close()

    def post(self, path, body):
        with self.request(path, body) as response:
            if response.status == 204:
                return None
            _require(response.headers.get_content_type() == "application/json")
            length = response.length
            raw = response.read(_LINE + 1)
            _require(len(raw) <= _LINE and (length is None or len(raw) == length))
            return _decode(raw)


def _sse(wire, stream):
    data = []
    size = 0
    while True:
        line = wire.line(stream)
        if not line:
            if data:
                yield _decode(b"\n".join(data))
                data, size = [], 0
        elif line.startswith(b"data:"):
            size += len(line)
            _require(size <= _LINE)
            data.append(line[5:].removeprefix(b" "))
        else:
            _require(line.startswith((b":", b"id:", b"retry:", b"event:")))


def _events(wire, stream, sid, user):
    assistant = None
    finished = False
    parts = {}
    pending = set()
    kinds = {}
    for event in _sse(wire, stream):
        kind = event["type"]
        p = _object(event["properties"])
        if kind in ("server.connected", "server.heartbeat"):
            continue
        if kind.startswith(("permission.", "question.", "tool.")):
            raise _Stop("blocked")
        obj = p.get("info") if kind == "message.updated" else p.get("part")
        ids = [v["sessionID"] for v in (p, obj) if isinstance(v, dict) and "sessionID" in v]
        if kind in ("session.created", "session.updated", "session.diff"):
            # 会话元数据不作为响应。
            continue
        _require(ids and all(i == sid for i in ids))
        if kind == "session.error":
            _error(p["error"])
        if kind in ("session.status", "session.idle"):
            status = "idle" if kind == "session.idle" else p["status"]["type"]
            _require(status in ("busy", "idle"))
            if status == "idle" and finished:
                _require(not pending)
                return "".join(parts.values())
            # 有的版本先发 idle 再发 session.error。无完整助手终态时继续读。
            continue
        if kind == "message.updated":
            info = _object(obj)
            if info.get("error"):
                _error(info["error"])
            if info["role"] == "user":
                _require(info["id"] == user)
                continue
            _require(info["role"] == "assistant" and info["parentID"] == user)
            mid = _id(info["id"])
            _require(mid != user and assistant in (None, mid))
            assistant = mid
            if info.get("finish") == "tool-calls":
                raise _Stop("blocked")
            _require(info.get("finish") in (None, "stop"))
            finished = info.get("finish") == "stop"
            continue
        _require(kind in ("message.part.updated", "message.part.delta"))
        part = p if kind == "message.part.delta" else _object(obj)
        if part.get("type") == "tool":
            raise _Stop("blocked")
        if part["messageID"] == user:
            continue
        _require(assistant is not None and part["messageID"] == assistant and not finished)
        if kind == "message.part.delta":
            # 已出现增量的文本片段必须再见到完整快照，避免把旧快照当成终稿。
            key = _id(part["partID"])
            _require(part.get("field", "text") == "text" and isinstance(part["delta"], str))
            if kinds.get(key) != "reasoning":
                pending.add(key)
                _require(len(pending) <= 128)
            continue
        key = _id(part["id"])
        _require(kinds.setdefault(key, part["type"]) == part["type"] and len(kinds) <= 256)
        if part["type"] in ("reasoning", "step-start", "step-finish"):
            if part["type"] == "step-finish":
                _require(part.get("reason") != "tool-calls", "blocked")
                _require(part.get("reason") in (None, "stop"))
            continue
        _require(part["type"] == "text" and not key.endswith("_codeagent")
                 and not part.get("metadata", {}).get("isUserInput")
                 and not part.get("synthetic") and not part.get("ignored"))
        _require(isinstance(part["text"], str))
        pending.discard(key)
        parts[key] = part["text"]
        _require(len(parts) <= 128 and sum(map(len, parts.values())) <= 2048)
    raise _Stop()


def _codearts(wire, text, cwd, password):
    server = _Loopback(wire, _port(wire), cwd, password)
    with server.request("/session", challenge=True):
        pass
    session = server.post("/session", {"title": "Clowder", "permission": _DENY})
    sid = _id(session["id"])
    if not text:
        return None
    _require(session.get("permission") == _DENY, "blocked")
    user = "msg_" + secrets.token_hex(13)
    with server.request("/event", stream=True) as stream:
        ack = server.post(f"/session/{sid}/prompt_async", {
            "messageID": user, "parts": [{"type": "text", "text": text}], "tools": {"*": False},
        })
        _require(ack is None or ack == {"ok": True})
        answer = _events(wire, stream, sid, user)
        _require(server.basic not in answer)
        return answer
