"""Exercise back gestures on a paired Chinese-language emulator with a seeded test chat."""
import argparse
import json
import os
import re
import subprocess
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hdc", default="hdc")
    parser.add_argument("--target", required=True)
    parser.add_argument("--query", default="第一行")
    parser.add_argument("--topic", default="移动体验回归")
    args = parser.parse_args()
    if not re.fullmatch(r"127\.0\.0\.1:\d+", args.target) or not re.fullmatch(r"\w+", args.query):
        parser.error("Use a loopback emulator and a single word query")

    def run(*argv):
        cmd = [args.hdc, "-t", args.target, *argv]
        return subprocess.check_output(cmd, timeout=15, encoding="utf-8").strip()

    if run("shell", "param get const.product.model") != "emulator":
        raise SystemExit("Emulator only")
    remote = f"/data/local/tmp/clowder-search-{os.getpid()}.json"

    def walk(n):
        yield n["attributes"]
        for child in n["children"]:
            yield from walk(child)

    def screen():
        run("shell", "uitest dumpLayout -p " + remote)
        return list(walk(json.loads(run("shell", "cat " + remote))))

    def wait(label, condition):
        deadline = time.monotonic() + 7
        while time.monotonic() < deadline:
            current = screen()
            if condition(current):
                print("PASS", label, flush=True)
                return current
            time.sleep(.25)
        raise AssertionError(label)

    def has(rows, title):
        return any(n.get("text") == title for n in rows)

    def bounds(n):
        return list(map(int, re.findall(r"-?\d+", n["bounds"])))

    def gesture(cmd):
        run("shell", "uitest uiInput " + cmd)
        time.sleep(.45)

    def tap(rows, kind, title=""):
        node = next(n for n in rows if n["type"] == kind and title in n.get("text", ""))
        a, b, c, d = bounds(node)
        gesture(f"click {(a+c)//2} {(b+d)//2}")

    def results(rows):
        return has(rows, "匹配聊天内容") and any(
            n["type"] == "button" and args.topic in n.get("text", "") and args.query in n["text"]
            for n in rows
        )

    try:
        rows = wait("chat list", lambda r: has(r, "全部") and any(
            n["type"] == "Web" and n.get("text") == "https://clowder.localhost/" for n in r))
        _, _, width, height = bounds(rows[0])

        # Wait for the IME to resize the web view even on a cold boot.
        def web_bottom(r):
            return next((bounds(n)[3] for n in r if n["type"] == "Web"), height)

        full_bottom = web_bottom(rows)

        def search(where, matches):
            wait(where + " keyboard visible", lambda r: web_bottom(r) < full_bottom)
            gesture("text " + args.query)
            wait(where + " search matches", matches)

        def back(label, condition):
            gesture(f"swipe 3 {height*2//5} {width//2} {height*2//5} 2300")
            return wait(label, condition)

        tap(rows, "textField")
        search("list", results)
        rows = back("keyboard first", lambda r: web_bottom(r) == full_bottom and results(r))
        tap(rows, "button", args.topic)
        rows = wait("open result", lambda r: has(r, "返回对话列表"))
        tap(rows, "button", "搜索本话题消息")
        search("chat", lambda r: has(r, "取消") and has(r, args.query))
        back("keep search after keyboard closes", lambda r: web_bottom(r) == full_bottom and has(r, "取消"))
        back("dismiss search without leaving chat", lambda r: has(r, "返回对话列表") and not has(r, "取消"))
        back("return to matching messages", results)
        back("clear query without exiting", lambda r: has(r, "全部") and not has(r, "清空搜索"))
    finally:
        run("shell", "rm -f " + remote)


if __name__ == "__main__":
    main()
