"""
从 CEP 面板里截一张图（CDP Page.captureScreenshot）。

用法：python scripts/cdp-shot.py <输出png> [target标题子串] [端口]
截图前会把视口滚动到顶部，保证拿到的是第一屏。
"""
import base64
import importlib.util
import json
import os
import sys

# 复用同一套最小 WS 实现（文件名带连字符，import 语句用不了，按路径加载）
_spec = importlib.util.spec_from_file_location(
    "cdp_eval", os.path.join(os.path.dirname(os.path.abspath(__file__)), "cdp-eval.py")
)
C = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(C)


def main():
    out = sys.argv[1]
    want = sys.argv[2] if len(sys.argv) > 2 else ""
    port = int(sys.argv[3]) if len(sys.argv) > 3 else 8866
    C.PORT = port

    targets = C.list_targets(port)
    if want:
        targets = [
            t
            for t in targets
            if want in (t.get("title") or "") or want in (t.get("url") or "")
        ]
    # 截图只能对顶层 target 做（对 iframe 发 captureScreenshot 会被拒：
    # "Command can only be executed on top-level targets"），
    # 顶层页面正好把 iframe 也一起截进来了。
    pages = [t for t in targets if t.get("type") == "page"]
    target = (pages or targets or [None])[0]
    if not target:
        print("没有匹配的 target")
        return 1
    print("target:", target.get("title"), target.get("url"))

    sock = C.socket.create_connection((C.HOST, port), timeout=30)
    sock.settimeout(30)
    path = target["webSocketDebuggerUrl"].split(":%d" % port, 1)[1]
    state = {"buf": C.handshake(sock, path)}

    def call(mid, method, params=None):
        C.send_text(sock, json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            opcode, payload, rest = C.recv_frame(sock, state["buf"])
            state["buf"] = rest
            if opcode == 0x1:
                msg = json.loads(payload.decode("utf-8"))
                if msg.get("id") == mid:
                    return msg

    call(1, "Runtime.evaluate", {"expression": "window.scrollTo(0,0)"})
    import time

    time.sleep(0.6)
    r = call(2, "Page.captureScreenshot", {"format": "png"})
    data = r.get("result", {}).get("data")
    if not data:
        print("截图失败：", json.dumps(r, ensure_ascii=False)[:300])
        return 1
    with open(out, "wb") as f:
        f.write(base64.b64decode(data))
    print("已保存", out)
    sock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
