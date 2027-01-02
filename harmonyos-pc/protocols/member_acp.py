# SPDX-License-Identifier: MIT
"""断网工作台的 ACP v1 文本客户端。每轮一个进程，探测只做 initialize。"""

from contextlib import suppress
from datetime import datetime
import json
import math
import os
import re
import secrets
import signal
import subprocess
import time


# 只接收驱动核准的绝对路径，不解析用户输入中的命令、路径或参数。
_ARGS = {
    "antigravity": ("acp",),
    "kimi": ("acp",),
    "opencode": ("acp",),
    "deepseek": ("--profile", "acp"),
    "grok": ("agent", "--no-leader", "stdio"),
    "devin": ("acp",),
    "gemini": ("--acp",),
    "copilot": ("--acp",),
    "cursor": ("acp",),
    "qwen": ("--acp",),
    "codebuddy": ("--acp",),
    "trae": ("acp", "serve"),
}
_BAD_CHAR = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]")
_LINE_LIMIT = 1024 * 1024
_QWEN_LAST_PROMPT = "qwen/notify/session/last-user-prompt"
_QWEN_RECENCY = "qwen/notify/session/recency"
_METADATA = {
    "available_commands_update", "current_mode_update", "config_option_update",
    "session_info_update", "usage_update", "plan",
}
_UNSAFE_MODES = {
    "acceptedits", "allowall", "alwaysapprove", "approveall", "autoapprove", "bypass",
    "bypasspermissions", "dangerfullaccess", "dangerouslyskippermissions", "fullaccess",
    "unrestricted", "yolo",
}
_DIAGNOSTIC = re.compile(
    r"^(?:agent executor error:|failed to construct executor:|"
    r"⚠\ufe0f?\s*(?:[A-Z][A-Z0-9_]* \(code \d{3}\):|HTTP [45]\d\d\b|"
    r"transport error \(|.*quota (?:reached|exceeded)|insufficient_quota|"
    r"rate limit |too many requests|authentication required|you are not logged in|"
    r"error getting token source:|requested entity was not found|stream (?:closed|ended) ))",
    re.IGNORECASE,
)


class _Stop(Exception):
    def __init__(self, state="failed"):
        self.state = state


def _require(ok):
    if not ok:
        raise _Stop()


def _text(value, limit):
    return (isinstance(value, str) and bool(value.strip()) and not _BAD_CHAR.search(value)
            and len(value.encode("utf-8")) <= limit)


def _session_id(value):
    return _text(value, 1024) and "\n" not in value and "\t" not in value


def _object(pairs):
    out = {}
    for key, value in pairs:
        _require(key not in out)
        out[key] = value
    return out


def _finite_number(raw):
    value = float(raw)
    _require(math.isfinite(value))
    return value


def _decode(line):
    try:
        obj = json.loads(line.decode("utf-8"), object_pairs_hook=_object,
                         parse_constant=_finite_number, parse_float=_finite_number)
    except (ValueError, RecursionError):
        raise _Stop() from None
    _require(isinstance(obj, dict) and obj.get("jsonrpc") == "2.0"
             and obj.keys() <= {"jsonrpc", "id", "method", "params", "result", "error", "_meta"})
    return obj


class _Pipe:
    """双向管道均不阻塞。按绝对截止时间轮询，等待写入时也响应撤销。"""

    def __init__(self, proc, deadline, check):
        self.reader = proc.stdout.fileno()
        self.writer = proc.stdin.fileno()
        self.deadline = deadline
        self.check = check
        self.pending = bytearray()
        self.budget = 4 * _LINE_LIMIT
        self.frames = 8192
        try:
            os.set_blocking(self.reader, False)
            os.set_blocking(self.writer, False)
        except OSError:
            raise _Stop() from None

    def live(self):
        self.check()
        _require(time.monotonic() < self.deadline)

    def _wait(self):
        time.sleep(max(0, min(0.02, self.deadline - time.monotonic())))

    def send(self, obj, broken="failed"):
        data = json.dumps({"jsonrpc": "2.0", **obj}, ensure_ascii=False,
                          separators=(",", ":")).encode("utf-8") + b"\n"
        view = memoryview(data)
        while view:
            self.live()
            try:
                n = os.write(self.writer, view)
            except BlockingIOError:
                self._wait()
                continue
            except OSError:
                # 对端可能刚发出权限请求就退出。管道关闭不抹掉已确认的拒绝原因。
                raise _Stop(broken) from None
            _require(n > 0)
            view = view[n:]

    def receive(self):
        self.frames -= 1
        _require(self.frames >= 0)
        start = 0
        while True:
            self.live()
            end = self.pending.find(b"\n", start)
            if end >= 0:
                _require(end <= _LINE_LIMIT)
                line = self.pending[:end]
                del self.pending[:end + 1]
                return _decode(line)
            start = len(self.pending)
            _require(start <= _LINE_LIMIT)
            try:
                chunk = os.read(self.reader, 16384)
            except BlockingIOError:
                self._wait()
                continue
            except OSError:
                raise _Stop() from None
            self.budget -= len(chunk)
            _require(chunk and self.budget >= 0)
            self.pending.extend(chunk)


def _diagnostic(message, code=None):
    message = message.lower()
    if code == 401 or any(s in message for s in (
            "authentication required", "auth required", "not logged in", "not signed in",
            "unauthorized", "unauthenticated", "login required", "please sign in",
            "api key is missing", "missing api key", "未登录", "请先登录", "http 401")):
        raise _Stop("auth")
    if code == 403 or any(s in message for s in (
            "permission denied", "permission not approved", "forbidden", "access denied",
            "permission required", "not permitted", "权限不足", "http 403")):
        raise _Stop("blocked")
    raise _Stop()


def _check_reply(reply, cwd, home):
    _require(_text(reply, 2048))
    _require(not any(item in reply for item in (cwd, home, "pc-pair.json", "offline-placeholder")))
    # 桌面基线中 Cursor 和 Antigravity 会把某些拦截提示伪装成普通文本块。
    notice = reply.strip().lower().removesuffix(".").lstrip("⚠\ufe0f ")
    if notice in ("please sign in to continue", "authentication required",
                  "upgrade your plan to continue", "add a payment method to continue"):
        _diagnostic(notice)
    for line in reply.splitlines():
        if _DIAGNOSTIC.match(line.strip()):
            _diagnostic(line)


def _deny(pipe, msg):
    method = msg["method"]
    req_id = msg.get("id")
    valid_id = (type(req_id) is int and abs(req_id) < 2**53) or _text(req_id, 256)
    permission = method == "session/request_permission"
    state = "blocked" if permission or method.startswith(("fs/", "terminal/")) else "failed"
    if valid_id:
        # 不选择对方提供的任何选项，即使选项名称看似拒绝。
        if permission:
            reply = {"result": {"outcome": {"outcome": "cancelled"}}}
        else:
            reply = {"error": {"code": -32601, "message": "Method not found"}}
        pipe.send({"id": req_id, **reply}, broken=state)
    raise _Stop(state)


def _check_modes(data):
    """只核对当前生效值。可选模式清单中有宽权限项，不代表本会话已开启。"""
    modes, options = data.get("modes"), data.get("configOptions")
    _require(modes is None or isinstance(modes, dict))
    _require(options is None or isinstance(options, list))
    active = [data.get("currentModeId"), (modes or {}).get("currentModeId")]
    for option in options or ():
        _require(isinstance(option, dict))
        if option.get("id") in ("permission", "permissionMode", "permission_mode", "mode"):
            active.append(option.get("currentValue"))
    for value in active:
        if value is not None:
            _require(isinstance(value, str))
            if re.sub("[^a-z0-9]", "", value.lower()) in _UNSAFE_MODES:
                raise _Stop("blocked")


class _Turn:
    def __init__(self, pipe, member=None):
        self.pipe = pipe
        self.member = member
        self.session = None
        self.parts = []
        self.remaining = 2048
        self.request_id = secrets.randbelow(2**31 - 3)

    def _update(self, params, stage):
        _require(stage != "initialize" and isinstance(params, dict))
        sid = params.get("sessionId")
        _require(_session_id(sid))
        update = params.get("update")
        _require(isinstance(update, dict) and update.get("sessionId", sid) == sid)
        kind = update.get("sessionUpdate")
        _require(isinstance(kind, str))
        if kind in ("tool_call", "tool_call_update"):
            raise _Stop("blocked")
        # 有些 CLI 会先发本会话的命令列表。仅记录待核对的 ID，不接收提前的文本。
        if stage == "session/new":
            _require(kind in _METADATA)
            if self.session is None:
                self.session = sid
        _require(sid == self.session)
        if kind in ("current_mode_update", "config_option_update"):
            _check_modes(update)
        if kind in _METADATA or kind in ("agent_thought_chunk", "user_message_chunk"):
            return
        _require(kind == "agent_message_chunk" and stage == "session/prompt")
        content = update.get("content")
        _require(isinstance(content, dict) and content.get("type") == "text"
                 and content.get("sessionId", sid) == sid)
        part = content.get("text")
        _require(isinstance(part, str) and not _BAD_CHAR.search(part))
        self.remaining -= len(part.encode("utf-8"))
        _require(self.remaining >= 0)
        self.parts.append(part)

    def _qwen_session_time(self, msg, stage):
        # Qwen 0.35.1 的两种时间通知均非回复或完成信号。仅上次输入时间可空。
        _require(stage == "session/prompt" and self.session is not None
                 and msg.keys() == {"jsonrpc", "method", "params"})
        params = msg["params"]
        _require(isinstance(params, dict) and params.keys() == {"v", "sessionId", "timestamp"}
                 and type(params["v"]) is int and params["v"] == 1
                 and params["sessionId"] == self.session)
        stamp = params["timestamp"]
        if stamp is not None or msg["method"] != _QWEN_LAST_PROMPT:
            _require(isinstance(stamp, str) and len(stamp) == 24 and stamp.endswith("Z"))
            try:
                parsed = datetime.fromisoformat(stamp[:-1])
            except ValueError:
                raise _Stop() from None
            _require(parsed.isoformat(timespec="milliseconds") + "Z" == stamp)

    def _call(self, method, params):
        self.request_id += 1
        req_id = self.request_id
        self.pipe.send({"id": req_id, "method": method, "params": params})
        result = None
        # 消化同批到达的通知。不能把建会话回包中夹带的文本归到下一次 prompt。
        while result is None or self.pipe.pending:
            msg = self.pipe.receive()
            if "method" in msg:
                _require(isinstance(msg["method"], str) and "result" not in msg
                         and "error" not in msg)
                if "id" in msg:
                    _deny(self.pipe, msg)
                stage = "finished" if result is not None and method == "session/prompt" else method
                if msg["method"] == "session/update":
                    self._update(msg.get("params"), stage)
                elif self.member == "qwen" and msg["method"] in (_QWEN_LAST_PROMPT, _QWEN_RECENCY):
                    self._qwen_session_time(msg, stage)
                else:
                    _deny(self.pipe, msg)
                continue
            _require(result is None and type(msg.get("id")) is int and msg["id"] == req_id
                     and ("result" in msg) != ("error" in msg) and "params" not in msg)
            if "error" in msg:
                error = msg["error"]
                _require(isinstance(error, dict) and type(error.get("code")) is int
                         and isinstance(error.get("message"), str))
                _diagnostic(error["message"], error["code"])
            result = msg["result"]
            _require(isinstance(result, dict) and "error" not in result)
        return result

    def run(self, op, text, cwd, home):
        init = self._call("initialize", {
            "protocolVersion": 1, "clientCapabilities": {},
            "clientInfo": {"name": "clowder", "version": "0.0.8"},
        })
        _require(type(init.get("protocolVersion")) is int and init["protocolVersion"] == 1
                 and isinstance(init.get("agentCapabilities", {}), dict))
        if op == "probe":
            return "verified", ""
        opened = self._call("session/new", {"cwd": cwd, "mcpServers": []})
        sid = opened.get("sessionId")
        _require(_session_id(sid) and self.session in (None, sid))
        _check_modes(opened)
        self.session = sid
        done = self._call("session/prompt", {
            "sessionId": sid, "prompt": [{"type": "text", "text": text}],
        })
        _require(done.get("sessionId", sid) == sid and done.get("stopReason") == "end_turn")
        reply = "".join(self.parts)
        _check_reply(reply, cwd, home)
        return "replied", reply


def _kimi_wire(pipe, op, text, cwd, home):
    """Kimi 1.52.0 原生 Wire，仅给显式启用的离线配置。每个进程只发一轮。"""
    hello = secrets.token_hex(16)
    pipe.send({"id": hello, "method": "initialize", "params": {
        "protocol_version": "1.10", "client": {"name": "clowder", "version": "0.0.8"},
        "capabilities": {},
    }})
    msg = pipe.receive()
    _require(msg.keys() == {"jsonrpc", "id", "result"} and msg["id"] == hello and not pipe.pending)
    info = msg["result"]
    _require(isinstance(info, dict) and info.get("protocol_version") == "1.10"
             and isinstance(info.get("server"), dict) and info["server"].get("name") == "Kimi Code CLI")
    if op == "probe":
        return "verified", ""
    rid = secrets.token_hex(16)
    pipe.send({"id": rid, "method": "prompt", "params": {"user_input": text}})
    state, parts, remaining = "start", [], 2048
    while True:
        msg = pipe.receive()
        if msg.get("method") == "request":
            raise _Stop("blocked")
        if "id" in msg:
            _require(msg.keys() == {"jsonrpc", "id", "result"} and msg["id"] == rid and
                     msg["result"] == {"status": "finished"} and state == "end" and not pipe.pending)
            reply = "".join(parts)
            _check_reply(reply, cwd, home)
            return "replied", reply
        _require(msg.keys() == {"jsonrpc", "method", "params"} and msg["method"] == "event")
        params = msg["params"]
        _require(isinstance(params, dict) and params.keys() == {"type", "payload"})
        kind, payload = params["type"], params["payload"]
        _require(isinstance(kind, str) and isinstance(payload, dict))
        if kind.startswith(("Tool", "Approval", "Question", "Hook", "Subagent")):
            raise _Stop("blocked")
        if kind == "TurnBegin":
            _require(state == "start" and payload == {"user_input": text})
            state = "turn"
        elif kind == "StepBegin":
            _require(state == "turn" and payload == {"n": 1} and type(payload["n"]) is int)
            state = "text"
        elif kind == "ContentPart":
            _require(state == "text" and payload.keys() == {"type", "text"} and payload["type"] == "text")
            part = payload["text"]
            _require(isinstance(part, str) and not _BAD_CHAR.search(part))
            remaining -= len(part.encode("utf-8"))
            _require(remaining >= 0)
            parts.append(part)
        elif kind == "StatusUpdate":
            _require(state == "text" and payload.keys() <= {"context_usage", "context_tokens",
                     "max_context_tokens", "token_usage", "message_id", "plan_mode", "mcp_status"})
        elif kind == "TurnEnd":
            _require(state == "text" and not payload and parts)
            state = "end"
        else:
            raise _Stop()


def _close(proc):
    # 不提前 poll/wait 释放组长 PID，避免清理到同号无关进程。
    ok = True
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except ProcessLookupError:
        pass
    except OSError:
        ok = False
        with suppress(OSError):
            proc.kill()
    for stream in (proc.stdin, proc.stdout):
        with suppress(OSError):
            stream.close()
    try:
        proc.wait(timeout=2)
    except (subprocess.TimeoutExpired, OSError):
        return False
    return ok


def invoke(member: str, executable: str, op: str, text: str, cwd: str, env: dict[str, str],
           deadline: float, check) -> tuple[str, str]:
    """驱动负责隔离和校验可执行文件。check 抛出的异常直接在调用线程上传。"""
    check()
    if (not hasattr(os, "set_blocking") or member not in _ARGS
            or not os.path.isabs(executable) or not os.path.isabs(cwd)
            or not os.path.isabs(env.get("HOME", ""))
            or not math.isfinite(deadline) or deadline <= time.monotonic()
            or not ((op == "probe" and text == "") or (op == "chat" and _text(text, 65536)))):
        return "failed", ""
    child_env = env.copy()
    child_env.pop("DSH_PERMISSION_MODE", None)
    if member == "antigravity":
        child_env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    wire = member == "kimi" and "KIMI_SHARE_DIR" in child_env
    args = _ARGS[member]
    if wire:
        share = os.path.join(child_env["HOME"], ".kimi")
        if child_env["KIMI_SHARE_DIR"] != share or text.lstrip().startswith("/"):
            return "blocked", ""
        args = ("--wire", "--agent-file", os.path.join(share, "agent.yaml"))
    try:
        proc = subprocess.Popen(
            [executable, *args], cwd=cwd, env=child_env, shell=False,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            bufsize=0, start_new_session=os.name == "posix",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except PermissionError:
        return "blocked", ""
    except (OSError, ValueError):
        return "failed", ""
    try:
        pipe = _Pipe(proc, deadline, check)
        if wire:
            result = _kimi_wire(pipe, op, text, cwd, child_env["HOME"])
        else:
            result = _Turn(pipe, member).run(op, text, cwd, child_env["HOME"])
        pipe.live()
    except _Stop as exc:
        result = exc.state, ""
    finally:
        reaped = _close(proc)
    return result if reaped else ("failed", "")
