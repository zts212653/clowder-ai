# SPDX-License-Identifier: MIT
"""仅由 test_member_native 在临时目录起动，按合成协议与父进程交换数据。"""
import json
import os
import sys
import time


case = sys.argv[1]
args = sys.argv[2:]
question = '问候 🐷\n--选项\t"<文本>"'
answer = "答复：好呀 🐾"
if case == "long":
    question = "问" * 4000
if case == "history":
    question = ('以下是本成员近期对话记录，仅作背景。\n[{"user":"前问","assistant":"前答"}]\n'
                '本轮用户消息\n' + question)
    if args[0] == "--mode":
        assert os.path.isfile(os.path.join(os.environ["PI_CODING_AGENT_DIR"], "models.json"))
    if args[0] == "app-server":
        assert os.path.isfile(os.path.join(os.environ["CODEX_HOME"], "config.toml"))
if case == "oversize":
    answer = "答" * 683
if case == "boundary":
    answer = "🐾" * 512
if case == "empty":
    answer = "  \t"
if case == "path":
    answer = os.getcwd()
if case == "control":
    answer = "x\x1b[31m"
if case == "placeholder":
    answer = "offline-placeholder"
assert not {"HTTP_PROXY", "http_proxy", "TEST_SECRET", "OPENAI_API_KEY", "CLOWDER_BIN"} & os.environ.keys()
assert not any(question in arg for arg in args)
if case == "local" or (case == "history" and args[0] == "-p"):
    assert os.environ["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:55001"
    assert os.environ["ANTHROPIC_AUTH_TOKEN"] == "offline-placeholder"
    assert os.environ["ANTHROPIC_MODEL"] == "pc.offline-v1_2"
else:
    assert not any(key.startswith("ANTHROPIC_") for key in os.environ)


def send(data):
    sys.stdout.buffer.write(json.dumps(data).encode() + b"\n")
    sys.stdout.buffer.flush()


def read():
    return json.loads(sys.stdin.buffer.readline())


def claude():
    assert args[args.index("--tools") + 1] == ""
    assert args[args.index("--permission-mode") + 1] == "dontAsk"
    assert "--disable-slash-commands" in args and "--strict-mcp-config" in args
    frame = read()
    assert frame["type"] == "control_request" and frame["request"]["subtype"] == "initialize"
    key = "wrong" if case == "wrong" else frame["request_id"]
    res = {"subtype": "success", "request_id": key, "response": {"models": [{"value": "example"}]}}
    if case == "auth":
        res = {"request_id": key, "subtype": "error", "error": "not logged in"}
    send({"type": "control_response", "response": res})
    assert read() == {"type": "user", "message": {"role": "user", "content": question}}
    send({"type": "system", "subtype": "init", "session_id": "a", "tools": []})
    if case == "permission":
        send({"type": "control_request", "request_id": "req", "request": {"subtype": "can_use_tool"}})
    content = [{"type": "text", "text": answer}]
    if case == "tool":
        content.append({"type": "tool_use"})
    if case == "lateauth":
        send({"type": "result", "subtype": "error", "is_error": True,
              "permission_denials": [], "result": "Not signed in"})
        return
    if case != "orphan":
        send({"type": "assistant", "message": {"role": "assistant", "content": content}})
    if case != "partial":
        send({"type": "result", "is_error": False, "subtype": "success",
              "session_id": "b" if case == "foreign" else "a",
              "result": "异文" if case == "mismatch" else answer})


def pi():
    assert args[:2] == ["--mode", "rpc"]
    assert {"--no-session", "--no-tools", "--no-extensions", "--no-skills"} <= set(args)
    state = read()
    assert state["type"] == "get_state"
    send({"type": "response", "command": "get_state", "success": case != "auth",
          "id": "wrong" if case == "wrong" else state["id"], "data": {"sessionId": "new"},
          "error": "no API key" if case == "auth" else ""})
    req = read()
    assert req["type"] == "prompt" and req["message"] == question and len(req) == 3
    ack = {"type": "response", "command": "prompt", "id": req["id"], "success": True}
    if case != "late":
        send(ack)
    if case == "permission":
        send({"type": "extension_ui_request", "method": "confirm"})
    if case == "tool":
        send({"type": "tool_execution_start"})
    send({"type": "agent_start"})
    send({"type": "turn_start"})
    if case.startswith("system"):
        system = {"role": "system", "content": "系统提示"}
        send({"type": "message_start", "message": system})
        if case == "system_tool":
            system["content"] = [{"type": "toolCall", "name": "read"}]
        if case == "system_permission":
            send({"type": "extension_ui_request", "method": "confirm"})
        send({"type": "message_end", "message": system})
        if case == "system_turn":
            send({"type": "turn_end", "message": system})
        if case == "system_only":
            send({"type": "agent_end", "messages": [system]})
            return
    send({"type": "message_start", "message": {"role": "user", "content": question}})
    send({"type": "message_end", "message": {"role": "user", "content": question}})
    send({"type": "message_start", "message": {"role": "assistant", "content": []}})
    send({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": answer[:1]}})
    msg = {"role": "assistant", "content": [{"type": "thinking", "thinking": "内部"},
           {"type": "text", "text": answer}], "stopReason": "length" if case == "length" else "stop"}
    send({"type": "message_end", "message": msg})
    if case != "partial":
        send({"type": "turn_end", "message": msg, "toolResults": []})
        if case == "mismatch":
            msg["content"] = [{"type": "text", "text": "异文"}]
        send({"type": "agent_end", "willRetry": case == "retry", "messages": [msg]})
    if case == "late":
        send(ack)


def codex():
    assert "features.shell_tool=false" in args and "features.unified_exec=false" in args
    req = read()
    assert req["method"] == "initialize"
    if case == "auth":
        send({"id": req["id"], "error": {"message": "authentication required"}})
        return
    send({"id": -1 if case == "wrong" else req["id"], "result": {"userAgent": "mock/1"}})
    assert read()["method"] == "initialized"
    req = read()
    assert req["method"] == "thread/start"
    opts = req["params"]
    assert opts["approvalPolicy"] == "on-request" and opts["sandbox"] == "read-only" and opts["ephemeral"]
    if case.startswith("remote_"):
        send({"method": "configWarning", "params": {}, "emittedAtMs": 10})
        notice = {"method": "remoteControl/status/changed", "emittedAtMs": 11,
                  "params": {"status": case.removeprefix("remote_")}}
        if case == "remote_request":
            notice.update(id=33, params={"status": "disabled"})
        if case == "remote_missing":
            notice["params"] = {}
        send(notice)
    policy = {"type": "readOnly", "networkAccess": case == "network"}
    send({"id": req["id"], "result": {"thread": {"id": "t"}, "sandbox": policy, "approvalPolicy": "on-request"}})
    turn = read()
    assert turn["method"] == "turn/start" and turn["params"]["threadId"] == "t"
    assert turn["params"]["input"] == [{"type": "text", "text": question}]
    assert turn["params"]["sandboxPolicy"] == {"type": "readOnly", "networkAccess": False}
    assert turn["params"]["approvalPolicy"] == "on-request"
    active = {"id": "u", "status": "inProgress"}
    send({"method": "turn/started", "params": {"threadId": "t", "turn": active}})
    send({"id": turn["id"], "result": {"turn": active}})
    if case == "permission":
        send({"method": "item/commandExecution/requestApproval", "id": 90, "params": {}})
    item = {"type": "commandExecution" if case == "tool" else "agentMessage", "id": "r", "text": answer}
    send({"method": "item/started", "params": {"threadId": "t", "turnId": "u", "item": {**item, "text": ""}}})
    send({"method": "item/agentMessage/delta", "params": {
          "threadId": "t", "turnId": "u", "itemId": "r", "delta": answer[:1]}})
    send({"method": "item/completed", "params": {"threadId": "bad" if case == "foreign" else "t",
          "turnId": "u", "item": item}})
    if case == "unfinished":
        send({"method": "item/agentMessage/delta", "params": {
              "threadId": "t", "turnId": "u", "itemId": "other", "delta": "半句"}})
    if case == "mismatch":
        item["text"] = "异文"
    if case != "partial":
        send({"method": "turn/completed", "params": {"threadId": "t",
              "turn": {"id": "other" if case == "wrongturn" else "u", "status": "completed",
                       "error": None, "items": [item]}}})


def codearts():
    import base64
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from pathlib import Path
    import threading
    from urllib.parse import urlsplit, parse_qs

    assert args == ["serve", "--port", "0", "--hostname", "127.0.0.1"]
    cfg = Path(os.environ["HOME"]) / ".codeartsdoer"
    assert Path(os.environ["KERNEL_CONFIG_DIR"]) == cfg
    assert Path(os.environ["KERNEL_DATA_DIR"]) == cfg / "cli-data"
    assert Path(os.environ["KERNEL_STATE_DIR"]) == cfg / "state"
    assert Path(os.environ["OPENCODE_CONFIG"]) == cfg / "codearts_cli.json"
    assert os.environ["OPENCODE_CHANNEL"] == "latest"
    assert "NODE_TLS_REJECT_UNAUTHORIZED" not in os.environ
    assert json.loads(os.environ["OPENCODE_PERMISSION"]) == {"*": "deny"}
    password = os.environ["CODEARTS_SERVER_PASSWORD"]
    assert len(password) >= 32
    authorization = "Basic " + base64.b64encode(("codearts:" + password).encode()).decode()
    if case == "trust":
        print("Folder not trusted", file=sys.stderr, flush=True)
        return
    if case == "trust_zh":
        sys.stderr.buffer.write(("文件夹未被信任: " + os.getcwd() + "\n").encode("utf-8"))
        return
    if case == "nonlocal":
        print("http://example.invalid:54321/", flush=True)
        return
    if case == "badurl":
        print("http://127.0.0.1:54321/other", flush=True)
        return
    prompt = threading.Event()
    active = threading.Event()
    user = ""
    session = "session-test"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass

        def reply(self, status, data=None):
            raw = b"" if data is None else json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            if status == 401:
                self.send_header("WWW-Authenticate", 'Basic realm="test"')
            if status == 307:
                self.send_header("Location", "/must-not-follow")
            self.end_headers()
            self.wfile.write(raw)

        def valid(self):
            check = self.headers.get("Authorization") == authorization
            query = parse_qs(urlsplit(self.path).query)
            if not check or query != {"directory": [os.getcwd()]}:
                self.reply(403)
                return False
            return True

        def do_POST(self):
            nonlocal user
            if not self.valid():
                return
            path = urlsplit(self.path).path
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if path == "/session":
                assert body["permission"] == [{"permission": "*", "pattern": "*", "action": "deny"}]
                if case == "redirect":
                    self.reply(307)
                elif case == "auth":
                    self.reply(401, {"error": "discard"})
                else:
                    self.reply(200, {"id": "../escape" if case == "badid" else session,
                                     "permission": [] if case == "weak" else body["permission"]})
            elif path == f"/session/{session}/prompt_async":
                assert active.is_set() and not prompt.is_set()
                assert body["parts"] == [{"type": "text", "text": question}]
                assert body["tools"] == {"*": False}
                user = body["messageID"]
                assert user.startswith("msg_")
                self.reply(204)
                prompt.set()
            else:
                Path("unexpected").touch()
                self.reply(403)

        def do_GET(self):
            if self.path == "/session" and not self.headers.get("Authorization"):
                return self.reply(200 if case == "noauth" else 401)
            if not self.valid():
                return
            if urlsplit(self.path).path != "/event":
                Path("unexpected").touch()
                return self.reply(403)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            active.set()
            self.end_headers()
            self.wfile.write(b": opened\r\n\r\n")
            if not prompt.wait(3):
                return

            def post(kind, **fields):
                record = {"type": kind, "properties": {"sessionID": session, **fields}}
                raw = json.dumps(record, ensure_ascii=False).encode()
                self.wfile.write(b"data: " + raw + b"\r\n\r\n")

            if case == "stall":
                Path("waiting").touch()
                time.sleep(10)
                return
            if case == "eventauth":
                post("session.idle")
                post("session.error", error={"name": "ProviderAuthError"})
                return
            post("session.status", status={"type": "busy"})
            post("message.updated", info={"id": user, "role": "user"})
            post("message.part.updated", part={"id": "echo", "type": "text", "messageID": user, "text": question})
            info = {"id": "asst", "role": "assistant", "parentID": "other" if case == "parent" else user}
            post("message.updated", info=info)
            if case == "permission":
                post("permission.asked", id="mock")
            if case == "tool":
                post("message.part.updated", part={"id": "t", "type": "tool", "messageID": "asst"})
            post("message.part.updated", part={"id": "r", "type": "reasoning", "messageID": "asst", "text": "内部"})
            part = {"id": "text", "type": "text", "messageID": "asst",
                    "sessionID": "other" if case == "foreign" else session}
            if case != "delta":
                post("message.part.updated", part={**part, "text": "前半" if case == "stale" else ""})
            post("message.part.delta", messageID="asst", partID="text", field="text", delta=answer[:1])
            content = password if case == "secret" else authorization if case == "basic" else answer
            if case not in ("delta", "echo", "stale"):
                post("message.part.updated", part={**part, "text": content})
            if case != "partial":
                post("message.updated", info={**info, "finish": "length" if case == "length" else "stop"})
            if case != "noidle":
                post("session.idle")

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        port = server.server_port
        Path("listener").write_text(f"{os.getpid()} {port}", encoding="ascii")
        print(f"listening http://127.0.0.1:{port}", file=sys.stderr, flush=True)
        server.serve_forever()


if case == "hang":
    time.sleep(10)
elif case == "version":
    send({"version": "test"})
elif case == "duplicate":
    print('{"type":"error","type":"response","id":"state","success":true,"command":"get_state","data":{"model":{}}}')
elif case == "badutf":
    sys.stdout.buffer.write(b'{"type":"response","command":"get_state","success":true,"id":"state",'
                            b'"data":{"sessionId":"\xff"}}\n')
elif case == "huge":
    sys.stdout.buffer.write(b"X" * (512 * 1024 + 1) + b"\n")
elif case == "badfloat":
    print('{"type":"response","id":"state","command":"get_state","success":true,'
          '"data":{"sessionId":"x","other":NaN}}')
elif case == "nolastlf":
    print('{"type":"response","id":"state","command":"get_state","success":true,'
          '"data":{"sessionId":"x"}}', end="")
elif args[0] == "-p":
    claude()
elif args[0] == "--mode":
    pi()
elif args[0] == "app-server":
    codex()
elif args[0] == "serve":
    codearts()
