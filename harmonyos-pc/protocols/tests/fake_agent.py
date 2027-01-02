# SPDX-License-Identifier: MIT
"""仅用 stdin/stdout 的隔离替身，不读取项目、账号或服务。"""

import json
import os
import sys
import time


def wire(**frame):
    data = json.dumps({"jsonrpc": "2.0", **frame}, ensure_ascii=False)
    return data.encode() + b"\n"


def write(data):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def send(**frame):
    write(wire(**frame))


def wire_fixture():
    case = os.environ["FAKE_CASE"]
    init = json.loads(sys.stdin.buffer.readline())
    assert init["method"] == "initialize"
    send(id=init["id"], result={"protocol_version": "8.0" if case == "wire-wrong-version" else "1.10",
                                "server": {"name": "Kimi Code CLI", "version": "1.52.0"}})
    if os.environ["FAKE_OP"] == "probe" or case == "wire-wrong-version":
        return
    msg = json.loads(sys.stdin.buffer.readline())
    assert msg["method"] == "prompt" and msg["id"] != init["id"]
    def event(kind, **payload):
        return wire(method="event", params={"type": kind, "payload": payload})
    out = event("TurnBegin", user_input="另一轮" if case == "wire-different" else msg["params"]["user_input"])
    if case == "wire-duplicate":
        out += out
    out += event("StepBegin", n=1)
    if case == "wire-two-steps":
        out += event("StepBegin", n=2)
    if case == "wire-request":
        out += wire(method="request", id="tool-id", params={"type": "ApprovalRequest", "payload": {}})
    if case in ("wire-tool", "wire-approval"):
        out += event("ToolCall" if case == "wire-tool" else "ApprovalRequest")
    if case == "wire-thinking":
        out += event("ContentPart", type="think", think="不可见")
    else:
        out += event("ContentPart", type="text", text="隔离")
        out += event("ContentPart", type="text", text="答" * 1024 if case == "wire-oversize" else "答案")
    out += event("StatusUpdate", context_tokens=2)
    if case != "wire-incomplete":
        out += event("TurnEnd")
    reply = {"error": {"code": -32603, "message": "error"}} if case == "wire-error" else {
        "result": {"status": "cancelled" if case == "wire-cancelled" else "finished"}}
    out += wire(id="another" if case == "wire-wrong-id" else msg["id"], **reply)
    if case == "wire-extra":
        out += event("ContentPart", type="text", text="后续")
    write(out)


if "--wire" in sys.argv:
    wire_fixture()
    raise SystemExit()


def request(method):
    msg = json.loads(sys.stdin.buffer.readline())
    assert set(msg) == {"jsonrpc", "id", "method", "params"}
    assert msg["jsonrpc"] == "2.0" and msg["method"] == method
    assert type(msg["id"]) is int
    return msg["id"], msg["params"]


def notification(kind, text="", session=None, **extra):
    content = {"type": "text", "text": text}
    return wire(method="session/update", params={"sessionId": sid if session is None else session,
                "update": {"sessionUpdate": kind, "content": content, **extra}})


def update(*args, **kwargs):
    write(notification(*args, **kwargs))


case = os.environ["FAKE_CASE"]
rid, params = request("initialize")
assert params["protocolVersion"] == 1 and params["clientCapabilities"] == {}
assert set(params) == {"protocolVersion", "clientCapabilities", "clientInfo"}
if case == "stall_read":
    write(b"{")
    time.sleep(8)
    sys.exit()
if case == "long_line":
    send(id=rid, result={"protocolVersion": 1, "_meta": {"data": "x" * 3000}})
    sys.exit()
if case == "version":
    write(b"1.2.3\n")
    sys.exit()
if case == "invalid_utf8":
    write(b"\xff\n")
    sys.exit()
if case == "invalid_result":
    send(id=rid, result={"protocolVersion": True})
    sys.exit()
if case == "wrong_version":
    send(id=rid, result={"protocolVersion": 2})
    sys.exit()
if case == "wrong_rpc":
    send(id=rid, jsonrpc="1.0", result={"protocolVersion": 1})
    sys.exit()
if case == "wrong_type":
    send(id=str(rid), result={"protocolVersion": 1})
    sys.exit()
if case == "mixed":
    send(id=rid, result={"protocolVersion": 1}, error={"code": 401, "message": "unauthorized"})
    sys.exit()
if case == "malformed":
    write(wire(id=rid, result={"protocolVersion": 1})[:-1])
    sys.exit()
if case in ("json_dup", "non_finite", "overflow"):
    value = {"json_dup": b'{"protocolVersion":0,"protocolVersion":1}',
             "non_finite": b'{"protocolVersion":1,"x":NaN}',
             "overflow": b'{"protocolVersion":1,"x":1e999}'}[case]
    write(wire(id=rid, result=None).replace(b"null", value))
    sys.exit()
if case in ("init_auth", "init_blocked", "init_failed"):
    message = {"init_auth": "Authentication required", "init_blocked": "Permission denied",
               "init_failed": "Unexpected error"}[case]
    send(id=rid, error={"code": -32000, "message": message, "data": {"detail": "不应显示"}})
    sys.exit()
if case == "qwen":
    assert sys.argv[1:] == ["--acp"]
    assert os.environ["OPENAI_API_KEY"] == "offline-placeholder"
    assert os.environ["OPENAI_BASE_URL"] == "http://127.0.0.1:18001/v1"
    assert os.environ["OPENAI_MODEL"] == "offline"
if case == "stdio_noise":
    sys.stderr.buffer.write(b"diagnostic " * 8000)
    sys.stderr.buffer.flush()
send(id=rid, result={"protocolVersion": 1, "agentCapabilities": {}, "authMethods": []})
if os.environ["FAKE_OP"] == "probe":
    sys.exit()
rid, params = request("session/new")
assert params == {"cwd": os.getcwd(), "mcpServers": []}
if case == "auth":
    send(id=rid, error={"code": -32000, "message": "Not signed in. Run grok login."})
    sys.exit()
sid = "isolated-" + str(os.getpid())
opened = {"sessionId": sid, "modes": {"currentModeId": "normal",
          "availableModes": [{"id": "bypass"}, {"id": "normal"}]}}
if case == "bypass":
    opened["modes"]["currentModeId"] = "bypass"
if case == "unrestricted":
    opened["configOptions"] = [{"id": "permission", "currentValue": "unrestricted"}]
if case in ("empty_sid", "not_string"):
    opened["sessionId"] = "  " if case == "empty_sid" else 10
if case == "early":
    update("agent_message_chunk", "未发送问题")
update("available_commands_update", session="elsewhere" if case == "wrong_meta" else sid)
extra = notification("agent_message_chunk", "未发送问题") if case == "early_coalesced" else b""
write(wire(id=rid, result=opened) + extra)
if case == "stall_write":
    time.sleep(8)
    sys.exit()
rid, params = request("session/prompt")
prompt = '第一行\n--flag "猫"\t$(echo 不执行) 🐷'
if case == "history":
    prompt = "历史" * 2048 + prompt
assert params == {"sessionId": sid, "prompt": [{"type": "text", "text": prompt}]}
update("agent_thought_chunk", "不应显示")
update("user_message_chunk", "也不应显示")
if case == "total_limit":
    for _ in range(7):
        update("usage_update", "x" * 1500)
notices = {
    "login_notice": "Please sign in to continue.",
    "payment_notice": "Add a payment method to continue",
    "quota_notice": "Upgrade your plan to continue",
    "api_notice": "部分文字\n⚠ NOT_FOUND (code 404): diagnostic",
    "executor_notice": "Agent executor error: error",
    "quoted_notice": "页面提示 “Please sign in to continue.”",
    "auth_warning": "⚠️ HTTP 401: Unauthorized",
    "blocked_warning": "⚠ HTTP 403: Forbidden",
    "cwd": os.getcwd(),
    "placeholder": "offline-placeholder",
    "whitespace": " \n\t　",
    "escape": "\x1b[31m",
    "del": "\x7f",
    "max_text": "🐷" * 512,
    "over_text": "🐷" * 512 + "a",
}
if case in notices:
    value = notices[case]
    update("agent_message_chunk", value[:8])
    update("agent_message_chunk", value[8:])
    send(id=rid, result={"stopReason": "end_turn", "sessionId": sid})
    sys.exit()
notice = b""
if case.startswith("qwen_last_"):
    case = case.removeprefix("qwen_last_")
    notice = wire(method="qwen/notify/session/last-user-prompt", params={
        "v": 1, "sessionId": sid,
        "timestamp": None if case == "null" else "2026-12-31T12:00:00.123Z",
    }, **({"id": 42} if case == "request" else {}))
    if case.startswith("recency_"):
        case = case.removeprefix("recency_")
        recency = wire(method="qwen/notify/session/recency", params={
            "v": 1, "sessionId": sid, "timestamp": "2026-12-31T12:00:00.124Z",
        }, **({"id": 42} if case == "request" else {}))
        if case == "late":
            write(notification("agent_message_chunk", "本轮回复") + notice +
                  wire(id=rid, result={"stopReason": "end_turn"}) + recency)
            sys.exit()
        notice += recency
    if case in ("final", "late"):
        done = wire(id=rid, result={"sessionId": sid, "stopReason": "end_turn"})
        write(notification("agent_message_chunk", "本轮回复") +
              (notice + done if case == "final" else done + notice))
        sys.exit()
if case == "no_agent":
    write(notice + wire(id=rid, result={"stopReason": "end_turn", "text": "不能拿完成回执充当回复"}))
    sys.exit()
if case == "media":
    send(method="session/update", params={"sessionId": sid, "update": {
         "sessionUpdate": "agent_message_chunk", "content": {"type": "image", "data": ""}}})
if case == "split":
    data = notification("agent_message_chunk", "猫🐷")
    pos = data.index("🐷".encode()) + 1
    write(data[:pos])
    time.sleep(0.04)
    write(data[pos:] + wire(id=rid, result={"stopReason": "end_turn"}))
    sys.exit()
write(notification("agent_message_chunk", "你好，") + notice)
if case == "request":
    sys.stdin.buffer.readline()
if case == "error_after_text":
    send(id=rid, error={"code": 403, "message": "restricted", "data": "不应显示"})
    sys.exit()
if case == "eof_after_text":
    sys.exit()
if case == "other":
    update("agent_message_chunk", "外部", "different")
if case in ("permission", "permission_wait"):
    send(id="p", method="session/request_permission",
         params={"sessionId": sid, "options": [{"optionId": "yes", "kind": "allow_once"}]})
    if case == "permission_wait":
        sys.stdin.buffer.readline()
    else:
        sys.exit()
if "/" in case:
    send(id=42, method=case, params={})
    sys.stdin.buffer.readline()
if case == "unknown":
    send(id=42, method="extra/run", params={})
if case == "unknown_notification":
    send(method="extra/event", params={})
if case == "unknown_update":
    update("unknown_update")
if case == "tool":
    update("tool_call")
if case == "tool_update":
    update("tool_call_update")
if case == "mode_change":
    update("current_mode_update", currentModeId="bypassPermissions")
if case == "missing_sid":
    send(method="session/update", params={"update": {"sessionUpdate": "agent_message_chunk",
         "content": {"type": "text", "text": "无会话"}}})
if case == "nested_sid":
    update("agent_message_chunk", "嵌套错误", sessionId="different")
update("agent_message_chunk", "猫猫🐷\n完成")
done = {"stopReason": "end_turn"}
if case == "foreign_result":
    done["sessionId"] = "different"
if case == "wrong_id":
    rid += 1
if case == "cancel":
    done["stopReason"] = "cancelled"
if case == "not_done":
    done["stopReason"] = "max_tokens"
if case == "no_stop":
    done.clear()
write(wire(id=rid, result=done) * (2 if case == "duplicate" else 1))
