"""Mock jpilot-mac-sync daemon for the plugin harness: speaks protocol 1 on a Unix socket.

python3 mock_daemon.py <socket> <requests.jsonl>
Answers jpilot-stage with one change of each kind (plus one for MemoDB, which the
plugin must refuse), accepts jpilot-staged and jpilot-commit, and appends every
request it receives to requests.jsonl.
"""
import base64
import json
import os
import socket
import sys

sock_path, log_path = sys.argv[1], sys.argv[2]
data = base64.b64encode(b"\x01\x02\x03\x04\x05").decode()
CHANGES = [
    {"key": "new-1", "op": "new", "db": "DatebookDB", "category": 2, "private": False, "data": data},
    {"key": "mod-1", "op": "modify", "db": "AddressDB", "uniqueId": 42, "category": 1, "private": True, "data": data},
    {"key": "del-1", "op": "delete", "db": "ToDoDB", "uniqueId": 42},
    {"key": "gone-1", "op": "delete", "db": "ToDoDB", "uniqueId": 777},
    {"key": "memo-1", "op": "new", "db": "MemoDB", "data": data},
]

if os.path.exists(sock_path):
    os.remove(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(4)
while True:
    conn, _ = srv.accept()
    buf = b""
    while b"\n" not in buf:
        chunk = conn.recv(65536)
        if not chunk:
            break
        buf += chunk
    req = json.loads(buf)
    with open(log_path, "a") as f:
        f.write(json.dumps(req) + "\n")
    cmd = req.get("cmd")
    if cmd == "jpilot-stage":
        reply = {"result": {"changes": CHANGES}}
    elif cmd == "jpilot-staged":
        reply = {"result": {"recorded": len(req.get("applied", []))}}
    elif cmd == "jpilot-commit":
        reply = {"result": {"summary": "2 Clie change(s) sent to the Mac."}}
    elif cmd == "status":
        reply = {"result": {"ok": True}}
    elif cmd == "quit":
        conn.sendall(json.dumps({"result": "bye"}).encode())
        conn.close()
        break
    else:
        reply = {"error": f'Unknown command "{cmd}".'}
    conn.sendall(json.dumps(reply).encode())
    conn.close()
srv.close()
os.remove(sock_path)
