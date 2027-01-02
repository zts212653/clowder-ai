# SPDX-License-Identifier: MIT
"""仅使用合成请求、替身和 127.0.0.1 临时端口。无需 CLI、账号或配对器。"""
from contextlib import redirect_stderr, redirect_stdout
from hashlib import sha256
import http.client
import io
import json
from pathlib import Path
from queue import Queue
import socket
import threading
import unittest
from unittest.mock import patch

import offline_models as demo


TEXT = "试验 QA7920 🐾\n第二行"
SHORT = sha256(TEXT.encode()).hexdigest()[:12]
RANDOM_PORTS = {m: (0, model) for m, (_, model) in demo.MODELS.items()}


def codex_stub(ids, text):
    return b"data: " + demo.encode(dict(id=ids.next_ids("resp"), delta=text)) + b"\n\n"


def request(member="pi", stream=False, content=TEXT):
    field = "input" if member == "codex" else "messages"
    rows = [dict(role="user", content="旧问题"), dict(role="assistant", content="旧答复"),
            dict(role="user", content=content)]
    return demo.encode({"model": demo.MODELS[member][1], "stream": stream,
                        field: rows[-1:] if member == "deepseek" else rows})


class Contract(unittest.TestCase):
    def test_example(self):
        raw = Path(__file__).with_name("offline-models.example.json").read_bytes()
        self.assertLessEqual(len(raw), 4096)
        self.assertEqual(json.loads(raw, object_pairs_hook=demo.unique),
                         {m: dict(port=p, model=n) for m, (p, n) in demo.MODELS.items()})

    def test_last_text_block_without_driver_history(self):
        prompt = ('以下是本成员近期对话记录，仅作背景。\n[{"user":"旧\\n文字","assistant":"历史"}]\n'
                  '本轮用户消息\n' + TEXT)
        for member in ("claude", "codex", "opencode"):
            blocks = [dict(type="text", text="背景"),
                      dict(type="input_text" if member == "codex" else "text", text=prompt)]
            body = request(member, True, blocks)
            self.assertEqual(demo.current_text(json.loads(body), member), TEXT)
            payload = demo.render(member, body, codex_stub)[1]
            self.assertIn(SHORT.encode(), payload)
            self.assertNotIn(b"QA7920", payload)
            self.assertNotIn("旧".encode(), payload)

    def test_malformed_and_wrong_model(self):
        for body in (b"null", b"\xff", b"[]", b'{"model":"mock-model"}', request("qwen"),
                     request(stream=1), request(content=" "), request(content=[]),
                     request(content=[{"type": "image"}]), request(content="\x00").replace(b"\\u0000", b"\\ud800"),
                     request().replace(b'"stream":false', b'"stream":true,"stream":false'),
                     request().replace(b'"stream":false', b'"field":NaN')):
            with self.assertRaises(ValueError):
                demo.render("pi", body, codex_stub)
        with self.assertRaises(ValueError):
            demo.render("codex", request("codex", False), codex_stub)

    def test_manual_examples(self):
        for text, expected in [("猫咖QA-1234", "2031f11ae46a"), ("猫咖QA-1235", "fc6390013d6f")]:
            _, result = demo.render("pi", request(content=text), codex_stub)
            reply = json.loads(result)["choices"][0]["message"]["content"]
            self.assertIn("9 个字符，UTF-8 共 13 字节", reply)
            self.assertIn(expected, reply)
            self.assertNotIn(text, reply)

    def test_offline_policy(self):
        with (patch.object(demo, "sys", platform="linux"), patch.object(demo, "os") as os,
              patch.object(demo, "Path") as path, patch.object(demo.socket, "if_nameindex") as cards):
            flags = path.return_value.read_text
            flags.return_value = "0x49\n"
            cards.return_value = [(1, "lo")]
            os.getuid.return_value = os.geteuid.return_value = 1000
            os.getgid.return_value = os.getegid.return_value = 1000
            demo.offline()
            for field, bad in ((os.getuid, 0), (os.geteuid, 0), (os.getegid, 0), (os.getgid, 5),
                               (cards, []), (cards, [(1, "lo"), (2, "eth0")]),
                               (flags, "0x8"), (flags, "0x1"), (flags, "invalid")):
                good, field.return_value = field.return_value, bad
                with self.assertRaises(RuntimeError):
                    demo.offline()
                field.return_value = good
            flags.side_effect = OSError()
            with self.assertRaises(RuntimeError):
                demo.offline()

    def test_partial_bind_closes_earlier_listeners(self):
        first = socket.create_server((demo.HOST, 0))
        with (patch.object(demo.socket, "create_server", side_effect=[first, OSError()]),
              patch.dict(demo.MODELS, RANDOM_PORTS), self.assertRaises(OSError)):
            demo.serve(codex_stub, lambda: None, self.fail)
        self.assertEqual(first.fileno(), -1)


class Loopback(unittest.TestCase):
    def setUp(self):
        self.stop = threading.Event()
        self.sockets = []
        self.errors = []
        ready = Queue()
        create = socket.create_server

        def bind(addr, **kw):
            if addr != ("127.0.0.1", 0):
                raise AssertionError("测试仅允许临时回环端口")
            sock = create(addr, **kw)
            self.sockets.append(sock)
            return sock

        def check():
            if self.stop.is_set():
                raise SystemExit(0)

        def worker():
            try:
                with patch.object(demo.socket, "create_server", bind):
                    demo.serve(codex_stub, check, ready.put)
            except SystemExit:
                pass
            except Exception as exc:
                self.errors.append(exc)

        self.enterContext(patch.dict(demo.MODELS, RANDOM_PORTS))
        self.thread = threading.Thread(target=worker, daemon=True)
        self.thread.start()
        self.addCleanup(self.finish)
        self.ports = ready.get(timeout=3)

    def finish(self):
        self.stop.set()
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())
        self.assertEqual(self.errors, [])
        self.assertEqual(len(self.sockets), len(self.ports))
        self.assertTrue(all(s.fileno() == -1 for s in self.sockets))

    def connect(self, member="pi"):
        return socket.create_connection(("127.0.0.1", self.ports[member]), timeout=3)

    def post(self, member="pi", target="/v1/chat/completions", body=None,
             method="POST", extra="", mime="application/json", host=None, length=None):
        if body is None:
            body = request(member)
        host = host or f"127.0.0.1:{self.ports[member]}"
        size = len(body) if length is None else length
        header = (f"{method} {target} HTTP/1.1\r\nHost: {host}\r\nContent-Type: {mime}\r\n"
                  f"Content-Length: {size}\r\n{extra}\r\n")
        return self.exchange(member, header.encode() + body)

    def exchange(self, member, data):
        with self.connect(member) as conn:
            if data:
                conn.sendall(data)
            with http.client.HTTPResponse(conn) as res:
                res.begin()
                self.assertEqual(res.getheader("Connection"), "close")
                self.assertEqual(res.getheader("Cache-Control"), "no-store")
                return res.status, res.getheader("Content-Type"), res.read()

    def test_chat_and_messages_members(self):
        for member in ("codex", "opencode", "pi", "claude", "qwen", "kimi", "deepseek"):
            self.assertIn(member, self.ports)
            for stream in ([True] if member == "codex" else [True, False]):
                for target in demo.ROUTES.get(member, demo.CHAT):
                    code, mime, result = self.post(member, target.decode(), request(member, stream),
                                                   extra="Authorization: Bearer offline-placeholder\r\n")
                    self.assertEqual(code, 200)
                    self.assertIn("text/event-stream" if stream else "application/json", mime)
                    if stream:
                        chunks = [x[6:] for x in result.splitlines() if x.startswith(b"data: ")]
                        if member == "codex":
                            reply = json.loads(chunks[0])["delta"]
                        elif member == "claude":
                            events = [json.loads(c) for c in chunks]
                            self.assertEqual(events[-1]["type"], "message_stop")
                            reply = events[2]["delta"]["text"]
                        else:
                            self.assertEqual(chunks[-1], b"[DONE]")
                            self.assertEqual(json.loads(chunks[1])["choices"][0]["finish_reason"], "stop")
                            reply = json.loads(chunks[0])["choices"][0]["delta"]["content"]
                    elif member == "claude":
                        reply = json.loads(result)["content"][0]["text"]
                    else:
                        reply = json.loads(result)["choices"][0]["message"]["content"]
                    self.assertIn(f"离线模拟 · {member}", reply)
                    self.assertIn(f"{len(TEXT)} 个字符", reply)
                    self.assertIn(f"{len(TEXT.encode())} 字节", reply)
                    self.assertIn(SHORT, reply)
                    self.assertNotIn(b"QA7920", result)

    def test_gemini_sse_last_user_text_only(self):
        self.assertIn("gemini", self.ports)
        route = "/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse"
        body = demo.encode({"contents": [{"role": "user", "parts": [{"text": "旧消息"}]},
                                        {"role": "model", "parts": [{"text": "旧答案"}]},
                                        {"role": "user", "parts": [{"text": "环境"}, {"text": TEXT}]}]})
        header = "x-goog-api-key: offline-placeholder\r\n"
        code, mime, payload = self.post("gemini", route, body, extra=header)
        self.assertEqual(code, 200)
        self.assertIn("text/event-stream", mime)
        candidate = json.loads(payload.removeprefix(b"data: "))["candidates"][0]
        self.assertEqual(candidate["finishReason"], "STOP")
        self.assertEqual(candidate["content"]["role"], "model")
        self.assertIn(SHORT, candidate["content"]["parts"][0]["text"])
        self.assertNotIn(b"QA7920", payload)
        self.assertEqual(self.post("gemini", route + "&x=1", body, extra=header)[0], 404)
        self.assertEqual(self.post("gemini", route, body, extra="x-goog-api-key: test\r\n")[0], 403)
        self.assertEqual(self.post("gemini", route, request(), extra=header)[0], 400)
        self.assertEqual(self.post("gemini", route, b'{"contents":[]}', extra=header)[0], 400)
        self.assertEqual(self.post("gemini", route, b'{"contents":[],"model":"another"}', extra=header)[0], 400)

    def test_history_receipt_only_reports_previous_user_digest(self):
        prompt = ('以下是本成员近期对话记录，仅作背景。\n[{"user":"猫咖QA-1234","assistant":"上一条回答"}]\n'
                  '本轮用户消息\n' + TEXT)
        code, _, body = self.post("pi", body=request(content=prompt))
        self.assertEqual(code, 200)
        reply = json.loads(body)["choices"][0]["message"]["content"]
        self.assertIn(SHORT, reply)
        self.assertIn("2031f11ae46a", reply)
        self.assertNotIn("上一条回答", reply)
        self.assertNotIn("猫咖QA", reply)

    def test_dsh_synthetic_context_after_user(self):
        self.assertIn("deepseek", self.ports)
        for text in ([{"type": "text", "text": TEXT}, {"type": "text", "text": "运行时环境信息"}], TEXT):
            rows = [{"role": "system", "content": "system"}, {"role": "user", "content": text}]
            if isinstance(text, str):
                rows.append({"role": "user", "content": "运行时环境信息"})
            body = demo.encode({"model": "mock-model", "messages": rows})
            self.assertIn(SHORT.encode(), self.post("deepseek", body=body)[2])

    def test_strict_http_and_no_logging(self):
        log = io.StringIO()
        bad = [
            (405, dict(method="GET")), (404, dict(target="/v1/responses")),
            (404, dict(target="/v1/chat/completions/")), (404, dict(target="/v1/chat/completions?QA7920")),
            (404, dict(member="claude", target="/v1/messages?beta=true&x")),
            (400, dict(host="example.invalid")), (415, dict(mime="text/plain")),
            (400, dict(extra="Transfer-Encoding: chunked\r\n")), (400, dict(extra="Content-Length: 1\r\n")),
            (403, dict(extra="Authorization: Bearer QA7920\r\n")), (403, dict(extra="Cookie: QA7920\r\n")),
            (403, dict(extra="X-Api-Key: QA7920\r\n")), (400, dict(body=b"bad QA7920")),
            (413, dict(body=b"", length=demo.MAX_BODY + 1)), (400, dict(length="1e4")),
        ]
        with redirect_stdout(log), redirect_stderr(log):
            for expected, kwargs in bad:
                code, _, body = self.post(**kwargs)
                self.assertEqual((code, body), (expected, b""))
            # 达到上限仍无结束符就会被拒。避免额外未读数据使 TCP 复位掩盖状态码。
            header = b"POST /v1/chat/completions HTTP/1.1\r\nX-Test: ".ljust(demo.MAX_HEADERS, b"a")
            self.assertEqual(self.exchange("pi", header)[0], 431)
            self.assertEqual(self.post()[0], 200)
        self.assertEqual(log.getvalue(), "")

    def test_rate_limit_is_per_port(self):
        with patch.object(demo, "MAX_REQUESTS", 2):
            self.assertEqual([self.post()[0] for _ in range(2)], [200, 200])
            # 限流在接收请求之前生效，直接读第三条连接上的拒绝响应。
            self.assertEqual(self.exchange("pi", b"")[0], 429)
            self.assertEqual(self.post("qwen")[0], 200)
            with patch.object(demo, "WINDOW", 0):
                self.assertEqual(self.post()[0], 200)

    def test_body_at_limit(self):
        body = request()
        padded = body + b" " * (demo.MAX_BODY - len(body))
        self.assertEqual(self.post(body=padded)[0], 200)
        self.assertEqual(self.post(body=b"", length=len(padded) + 1)[0], 413)

    def test_stop_during_partial_body(self):
        read = demo.read_request
        started = threading.Event()

        def on_read(*args):
            started.set()
            return read(*args)

        with patch.object(demo, "read_request", on_read), self.connect() as conn:
            conn.sendall((f"POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{self.ports['pi']}\r\n"
                          "Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{").encode())
            self.assertTrue(started.wait(timeout=1))
            self.stop.set()
            self.thread.join(timeout=2)
            self.assertFalse(self.thread.is_alive())


if __name__ == "__main__":
    unittest.main()
