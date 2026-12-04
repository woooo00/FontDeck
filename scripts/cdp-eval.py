"""
最小 CDP 客户端：连上 CEP 面板的远程调试端口，在指定 target 里执行一段 JS。

为什么不用现成库：这台机器上 python 没装 websocket-client，node 也没装 ws，
为了看一眼面板里的报错去装依赖不值当。标准库够用。

用法：
    python scripts/cdp-eval.py <js文件> [target标题子串] [端口]

target 默认挑 iframe（真正跑 UI 的那个），端口默认 8866。
"""
import base64
import json
import os
import socket
import struct
import sys
import urllib.request

PORT = 8866
HOST = "127.0.0.1"


def list_targets(port):
    with urllib.request.urlopen("http://%s:%d/json/list" % (HOST, port), timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def handshake(sock, path):
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        "GET %s HTTP/1.1\r\n"
        "Host: %s:%d\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n" % (path, HOST, PORT, key)
    )
    sock.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("握手时连接被关闭")
        buf += chunk
    head = buf.split(b"\r\n\r\n")[0].decode("latin1")
    if "101" not in head.split("\r\n")[0]:
        raise RuntimeError("握手失败: " + head)
    return buf.split(b"\r\n\r\n", 1)[1]


def send_text(sock, text):
    data = text.encode("utf-8")
    header = bytearray([0x81])  # FIN + text
    n = len(data)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack(">H", n)
    else:
        header.append(0x80 | 127)
        header += struct.pack(">Q", n)
    mask = os.urandom(4)
    header += mask
    sock.sendall(bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def recv_exact(sock, n, buf):
    while len(buf) < n:
        chunk = sock.recv(65536)
        if not chunk:
            raise RuntimeError("连接被关闭")
        buf += chunk
    return buf[:n], buf[n:]


def recv_frame(sock, buf):
    head, buf = recv_exact(sock, 2, buf)
    fin = head[0] & 0x80
    opcode = head[0] & 0x0F
    masked = head[1] & 0x80
    ln = head[1] & 0x7F
    if ln == 126:
        ext, buf = recv_exact(sock, 2, buf)
        ln = struct.unpack(">H", ext)[0]
    elif ln == 127:
        ext, buf = recv_exact(sock, 8, buf)
        ln = struct.unpack(">Q", ext)[0]
    mask = b""
    if masked:
        mask, buf = recv_exact(sock, 4, buf)
    payload, buf = recv_exact(sock, ln, buf)
    if masked:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return opcode, payload, buf


def main():
    script_path = sys.argv[1]
    want = sys.argv[2] if len(sys.argv) > 2 else ""
    port = int(sys.argv[3]) if len(sys.argv) > 3 else 8866

    global PORT
    PORT = port

    with open(script_path, "r", encoding="utf-8") as f:
        script = f.read()

    targets = list_targets(port)
    if want:
        targets = [t for t in targets if want in (t.get("title") or "") or want in (t.get("url") or "")]
    # 优先 iframe：面板里真正跑业务代码的是它
    iframes = [t for t in targets if t.get("type") == "iframe"]
    target = (iframes or targets or [None])[0]
    if not target:
        print("没有匹配的 target")
        return 1
    print("target:", target.get("title"), target.get("url"))

    sock = socket.create_connection((HOST, port), timeout=30)
    sock.settimeout(30)
    path = target["webSocketDebuggerUrl"].split(":%d" % port, 1)[1]
    buf = handshake(sock, path)

    send_text(sock, json.dumps({
        "id": 1,
        "method": "Runtime.evaluate",
        "params": {
            "expression": script,
            "awaitPromise": True,
            "returnByValue": True,
            "userGesture": True,
        },
    }))

    # 面板里可能有定时器事件，读到 id=1 为止
    while True:
        opcode, payload, buf = recv_frame(sock, buf)
        if opcode == 0x1:
            msg = json.loads(payload.decode("utf-8"))
            if msg.get("id") == 1:
                print(json.dumps(msg, ensure_ascii=False, indent=2))
                break
        elif opcode == 0x8:
            print("连接被对端关闭")
            break
    sock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
