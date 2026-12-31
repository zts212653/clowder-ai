#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""专用断网 Linux 实验机上的文本模型替身。只监听回环，不启动成员或配对器。"""
from collections import deque
from contextlib import ExitStack
from hashlib import sha256
from http import HTTPStatus
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import signal
import socket
import sys
import time


HOST = "127.0.0.1"
MODELS = {
    "codex": (18003, "mock-model"),
    "opencode": (18004, "reader"),
    "pi": (18005, "mock-model"),
    "claude": (18006, "mock-model"),
    "qwen": (18007, "offline"),
    "gemini": (18008, "gemini-3-flash-preview"),
    "kimi": (18009, "mock-model"),
    "deepseek": (18010, "mock-model"),
}
CHAT = (b"/v1/chat/completions",)
ROUTES = {"codex": (b"/v1/responses",),
          "gemini": (b"/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse",),
          "claude": (b"/v1/messages", b"/v1/messages?beta=true")}
MAX_HEADERS = 16 * 1024
MAX_BODY = 2 * 1024 * 1024
MAX_REQUESTS = 20
WINDOW = 10
POLL = 0.25


def offline():
    try:
        if (sys.platform == "linux" and os.getuid() == os.geteuid() != 0
                and os.getgid() == os.getegid() != 0 and [n for _, n in socket.if_nameindex()] == ["lo"]
                and int(Path("/sys/class/net/lo/flags").read_text(encoding="ascii"), 0) & 9 == 9):
            return
    except (OSError, ValueError):
        pass
    # 隔离检查失败必须终止全部监听，不能被当作单次请求格式或连接错误。
    raise RuntimeError()


def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj


def invalid(_):
    raise ValueError()


def _prompt(req, member):
    rows = req.get({"codex": "input", "gemini": "contents"}.get(member, "messages"))
    if not isinstance(rows, list):
        raise ValueError()
    # DSH 的单轮 ACP 会话把环境说明接在本轮用户消息之后。
    order = iter if member == "deepseek" else reversed
    user = next((x for x in order(rows) if isinstance(x, dict) and x.get("role") == "user"), {})
    text = user.get("parts" if member == "gemini" else "content")
    if member == "gemini" and not isinstance(text, list):
        raise ValueError()
    if isinstance(text, list):
        text = next((p.get("text") for p in order(text) if isinstance(p, dict) and
                     (p.keys() == {"text"} if member == "gemini" else p.get("type") in ("text", "input_text"))), None)
    if not isinstance(text, str):
        raise ValueError()
    recent = []
    # run_members.prompt 将历史编码成单行 JSON，本轮正文可以含换行。
    if text.startswith('以下是本成员近期对话记录，仅作背景。\n[{"user":'):
        parts = text.split("\n", 3)
        if len(parts) == 4 and parts[2] == "本轮用户消息":
            try:
                rows = json.loads(parts[1], object_pairs_hook=unique)
            except (ValueError, RecursionError):
                rows = None
            if (isinstance(rows, list) and 1 <= len(rows) <= 3 and
                    all(isinstance(r, dict) and r.keys() == {"user", "assistant"} and
                        all(isinstance(s, str) for s in r.values()) for r in rows)):
                recent, text = rows, parts[3]
    if not text.strip():
        raise ValueError()
    return text, recent


def current_text(req, member):
    return _prompt(req, member)[0]


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class Ids:
    @staticmethod
    def next_ids(kind):
        return kind + "_" + secrets.token_hex(12)


def claude_message(model, text, stream):
    message = dict(id=Ids.next_ids("msg"), type="message", role="assistant", model=model,
                   stop_reason=None, stop_sequence=None, content=[], usage=dict(input_tokens=1, output_tokens=1))
    if not stream:
        return encode(dict(message, content=[dict(type="text", text=text)], stop_reason="end_turn"))
    events = [
        dict(type="message_start", message=message),
        dict(type="content_block_start", index=0, content_block=dict(type="text", text="")),
        dict(type="content_block_delta", index=0, delta=dict(type="text_delta", text=text)),
        dict(type="content_block_stop", index=0),
        dict(type="message_delta", delta=dict(stop_reason="end_turn", stop_sequence=None), usage=dict(output_tokens=1)),
        dict(type="message_stop"),
    ]
    return b"".join(b"event: " + e["type"].encode() + b"\ndata: " + encode(e) + b"\n\n" for e in events)


def completion(model, text, stream):
    base = dict(id="chatcmpl-" + secrets.token_hex(12), created=int(time.time()), model=model)
    usage = dict(prompt_tokens=1, completion_tokens=1, total_tokens=2)
    message = dict(role="assistant", content=text)
    if not stream:
        return encode(dict(base, object="chat.completion", usage=usage,
                           choices=[dict(index=0, message=message, finish_reason="stop")]))
    base["object"] = "chat.completion.chunk"
    first = dict(base, choices=[dict(index=0, delta=message, finish_reason=None)])
    last = dict(base, choices=[dict(index=0, delta={}, finish_reason="stop")], usage=usage)
    return b"data: " + encode(first) + b"\n\ndata: " + encode(last) + b"\n\ndata: [DONE]\n\n"


def render(member, body, message_sse):
    req = json.loads(body.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid)
    model = MODELS[member][1]
    gemini = member == "gemini"
    if not isinstance(req, dict) or (("model" in req or "stream" in req) if gemini else req.get("model") != model):
        raise ValueError()
    stream = req.get("stream", gemini)
    if type(stream) is not bool or (member == "codex" and not stream):
        raise ValueError()
    text, recent = _prompt(req, member)
    raw = text.encode("utf-8")
    reply = (f"【离线模拟 · {member}】收到 {len(text)} 个字符，UTF-8 共 {len(raw)} 字节。"
             f"SHA-256 前 12 位 {sha256(raw).hexdigest()[:12]}。")
    if recent:
        previous = sha256(recent[-1]["user"].encode("utf-8")).hexdigest()[:12]
        reply += f" 背景 {len(recent)} 轮，上一条摘要 {previous}。"
    if gemini:
        candidate = dict(content=dict(role="model", parts=[dict(text=reply)]), finishReason="STOP", index=0)
        usage = dict(promptTokenCount=1, candidatesTokenCount=1, totalTokenCount=2)
        event = dict(candidates=[candidate], usageMetadata=usage, modelVersion=model)
        payload = b"data: " + encode(event) + b"\n\n"
    elif member == "codex":
        payload = message_sse(Ids(), reply)
    elif member == "claude":
        payload = claude_message(model, reply, stream)
    else:
        payload = completion(model, reply, stream)
    return ("text/event-stream" if stream else "application/json"), payload


class Reject(Exception):
    pass


def read_request(conn, member, check):
    # 每连接仅处理一次。限制整次读取时间，慢速发送也不会阻止运行中复查。
    deadline = time.monotonic() + 5
    buf = bytearray()

    def receive(limit):
        while time.monotonic() < deadline:
            check()
            try:
                block = conn.recv(min(65536, limit))
            except TimeoutError:
                continue
            if not block:
                raise Reject(400)
            buf.extend(block)
            return
        raise Reject(408)

    while b"\r\n\r\n" not in buf:
        if len(buf) >= MAX_HEADERS:
            raise Reject(431)
        receive(MAX_HEADERS - len(buf))
    head, _, remainder = bytes(buf).partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    method, target, version = lines[0].split(b" ")
    if method != b"POST":
        raise Reject(405)
    if target not in ROUTES.get(member, CHAT):
        raise Reject(404)
    if version != b"HTTP/1.1":
        raise Reject(400)
    headers = {}
    for line in lines[1:]:
        key, colon, value = line.partition(b":")
        key = key.lower()
        if (not colon or not re.fullmatch(rb"[a-z0-9_-]+", key) or key in headers
                or re.search(rb"[\x00-\x08\x0a-\x1f\x7f]", value)):
            raise Reject(400)
        headers[key] = value.strip()
    if (headers.get(b"host") != f"{HOST}:{conn.getsockname()[1]}".encode()
            or {b"transfer-encoding", b"content-encoding", b"expect"} & headers.keys()):
        raise Reject(400)
    if (headers.get(b"authorization") not in (None, b"Bearer offline-placeholder")
            or headers.get(b"x-api-key") not in (None, b"offline-placeholder")
            or headers.get(b"x-goog-api-key") not in (None, b"offline-placeholder")
            or {b"cookie", b"proxy-authorization"} & headers.keys()):
        raise Reject(403)
    if headers.get(b"content-type", b"").split(b";")[0].strip().lower() != b"application/json":
        raise Reject(415)
    size = headers.get(b"content-length", b"")
    if not re.fullmatch(rb"[1-9][0-9]{0,9}", size):
        raise Reject(400)
    length = int(size)
    if length > MAX_BODY:
        raise Reject(413)
    buf = bytearray(remainder)
    if len(buf) > length:
        raise Reject(400)
    while len(buf) < length:
        receive(length - len(buf))
    return buf


def handle(conn, member, recent, check, message_sse):
    conn.settimeout(POLL)
    now = time.monotonic()
    while recent and recent[0] <= now - WINDOW:
        recent.popleft()
    code, mime, payload = 200, "text/plain", b""
    try:
        if len(recent) >= MAX_REQUESTS:
            raise Reject(429)
        recent.append(now)
        body = read_request(conn, member, check)
        mime, payload = render(member, body, message_sse)
    except Reject as exc:
        code = exc.args[0]
    except (ValueError, RecursionError):
        code = 400
    check()
    response = (f"HTTP/1.1 {code} {HTTPStatus(code).phrase}\r\nContent-Type: {mime}; charset=utf-8\r\n"
                f"Content-Length: {len(payload)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
    conn.sendall(response.encode("ascii") + payload)


def serve(message_sse, check, ready):
    # 驱动每次只分派一轮。串行服务无需后台线程，任一端口失败即释放全部。
    with ExitStack() as stack:
        poller = stack.enter_context(selectors.DefaultSelector())
        ports = {}
        for member, (port, _) in MODELS.items():
            check()
            sock = stack.enter_context(socket.create_server((HOST, port), backlog=5))
            sock.setblocking(False)
            poller.register(sock, selectors.EVENT_READ, (member, deque()))
            ports[member] = sock.getsockname()[1]
        check()
        ready(ports)
        while True:
            check()
            for key, _ in poller.select(POLL):
                check()
                try:
                    conn, addr = key.fileobj.accept()
                except BlockingIOError:
                    continue
                with conn:
                    if addr[0] == HOST:
                        try:
                            handle(conn, *key.data, check, message_sse)
                        except OSError:
                            pass  # 对端可随时断开


def main():
    if len(sys.argv) != 1 or sys.platform != "linux" or sys.version_info < (3, 11):
        return 2
    stop = False
    deadline = time.monotonic() + 2400

    def signal_stop(*_):
        nonlocal stop
        stop = True

    def check():
        if stop or time.monotonic() >= deadline:
            raise SystemExit(0)
        offline()

    try:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal_stop)
        check()
        path = Path(__file__).resolve().parents[1] / "verify_codex_flow.py"
        spec = importlib.util.spec_from_file_location("verify_codex_flow", path)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        serve(helper._message_sse, check, lambda _: print("OFFLINE_MODELS_READY", flush=True))
    except Exception:
        print("OFFLINE_MODELS_STOPPED", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
