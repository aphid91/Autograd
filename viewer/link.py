"""Where the browser's editor sends its boards: a small server on this
machine alone (web/viewerlink.js is the other end).

    GET  /hello    what this is, for the editor to check it can read it
    POST /board    a board bundle

Any page the browser opens could try this address, so only the editor's own
may use it: the request must name a known origin, and must have been sent to
this machine by address (a page can point its own name at it, but not change
what it was called by).
"""

import json
import queue
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .bundle import VERSION

PORT = 27483
ORIGINS = re.compile(r"https://aphid91\.github\.io|http://(localhost|127\.0\.0\.1)(:\d+)?")
HOSTS = re.compile(r"(localhost|127\.0\.0\.1)(:\d+)?")
MAX_BYTES = 256 << 20


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 20

    def log_message(self, *_):
        pass

    def allowed(self):
        return (ORIGINS.fullmatch(self.headers.get("Origin", "")) is not None
                and HOSTS.fullmatch(self.headers.get("Host", "")) is not None)

    def reply(self, status, body=None):
        data = json.dumps(body or {}).encode()
        self.send_response(status)
        if self.allowed():
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Chrome asks before a web page may reach this machine.
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        if status >= 400:
            # The body may not have been read: nothing more on this line.
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.reply(200 if self.allowed() else 403)

    def do_GET(self):
        if not self.allowed():
            return self.reply(403)
        if self.path != "/hello":
            return self.reply(404)
        self.reply(200, {"app": "gates-viewer", "bundle": VERSION})

    def do_POST(self):
        if not self.allowed():
            return self.reply(403)
        if self.path != "/board":
            return self.reply(404)
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.reply(411)
        if not 0 < size <= MAX_BYTES:
            return self.reply(413)
        data = self.rfile.read(size)
        if len(data) != size or data[:4] != b"GSIM":
            return self.reply(400, {"error": "not a board"})
        self.server.boards.put(data)
        self.reply(200, {"ok": True})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False           # on Windows, two viewers would share the port

    def handle_error(self, request, address):
        # A browser hanging up is not news.
        if not isinstance(sys.exc_info()[1], OSError):
            super().handle_error(request, address)


class Link:
    """The server, on a thread of its own. latest() hands over the newest
    board since the last call, on the caller's thread."""

    def __init__(self, port=PORT):
        self.server = Server(("127.0.0.1", port), Handler)
        self.server.boards = queue.SimpleQueue()
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def latest(self):
        data = None
        while not self.server.boards.empty():
            data = self.server.boards.get()
        return data

    def close(self):
        self.server.shutdown()
        self.server.server_close()
