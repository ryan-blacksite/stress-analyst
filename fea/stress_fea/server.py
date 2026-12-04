"""
Purpose: a small HTTP service for the pipeline: the local solver on the user's PC (the Stress Analyst page calls it from the
  browser), or a container the Stress Analyst server calls.
Owns: POST /run_fea (body: job spec JSON) -> {"results", "report_markdown", "field"}; GET /health; the browser origin check; and,
  when FEA_WEB_DIR is set (the Windows program), the Stress Analyst page itself plus a pass-through of /api/* to the live
  site, so the page runs from http://127.0.0.1:18765 and reaches the solver on its own origin.
Notes: accepts only a job spec, never code. One run at a time. Set FEA_SERVICE_TOKEN to require "Authorization: Bearer <token>".
  A request that carries an Origin header (any browser page) is served only when that origin is the Stress Analyst site
  (FEA_ALLOWED_ORIGINS, a regex, defaults to the live Vercel site and localhost), so another website open in the
  same browser can't start runs on the user's PC. When the page is served, the Host header must be loopback too, so a
  website that points its own name at 127.0.0.1 can't load it.
  Why serve the page locally: Chrome and Edge make a public https page ask permission before it may call 127.0.0.1, and
  once that is blocked the page can never see the solver. Served from 127.0.0.1 itself, there is nothing to allow.
"""
from __future__ import annotations

import hmac
import http.client
import json
import mimetypes
import os
import re
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import LOCAL_SERVICE_NAME, PIPELINE_VERSION
from .materials import MaterialDataError
from .mesh import GeometryError
from .pipeline import PipelineError, run_fea
from .solver import SolverError
from .spec import SpecError
from .templates import TemplateError

MAX_BODY = 40 * 1024 * 1024
_LOCK = threading.Lock()
EXPECTED_ERRORS = (SpecError, MaterialDataError, TemplateError, GeometryError, PipelineError, SolverError)
# Only the live site and local development: anyone can register another *.vercel.app name.
DEFAULT_ALLOWED_ORIGINS = r"https://stress-analyst\.vercel\.app|http://(localhost|127\.0\.0\.1)(:\d+)?"


# The live site the local page's /api/* calls go to (the chat runs there, with its model key).
DEFAULT_API_ORIGIN = "https://stress-analyst.vercel.app"
LOOPBACK_HOST = re.compile(r"(127\.0\.0\.1|localhost)(:\d+)?", re.IGNORECASE)
PROXY_TIMEOUT_S = 15 * 60
# Headers the pass-through forwards to the live site; anything else (cookies, Origin, Host) stays on this PC.
PROXY_REQUEST_HEADERS = ("Content-Type", "Authorization", "Accept")
PROXY_RESPONSE_HEADERS = ("Content-Type", "Cache-Control")
# Fixed types for the page's files: on Windows, mimetypes reads the registry, which can call .js "text/plain", and the
# browser then refuses to run the app's module scripts.
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
    ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
    ".map": "application/json", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
}


def origin_allowed(origin: str) -> bool:
    pattern = os.environ.get("FEA_ALLOWED_ORIGINS") or DEFAULT_ALLOWED_ORIGINS
    return re.fullmatch(pattern, origin) is not None


def web_dir() -> Path | None:
    raw = os.environ.get("FEA_WEB_DIR")
    if not raw:
        return None
    path = Path(raw)
    return path if (path / "index.html").is_file() else None


def static_file(root: Path, url_path: str) -> Path:
    """The file for a page request, or index.html (the app routes in the browser). Never leaves root."""
    rel = urllib.parse.unquote(url_path.split("?", 1)[0]).lstrip("/")
    root = root.resolve()
    if rel:
        candidate = (root / rel).resolve()
        if candidate.is_relative_to(root) and candidate.is_file():
            return candidate
    return root / "index.html"


class Handler(BaseHTTPRequestHandler):
    server_version = f"stress-fea/{PIPELINE_VERSION}"

    def _cors(self) -> None:
        origin = self.headers.get("Origin")
        if origin and origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin")
        return origin is None or origin_allowed(origin)

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self) -> None:  # noqa: N802
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed"})
            return
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-FEA-Token")
        # Chrome asks a public page's permission to reach a loopback address with this preflight header.
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _authorized(self) -> bool:
        token = os.environ.get("FEA_SERVICE_TOKEN")
        if not token:
            return True
        # X-FEA-Token for hosts whose proxy owns Authorization; Authorization elsewhere.
        if hmac.compare_digest(self.headers.get("X-FEA-Token", ""), token):
            return True
        return hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {token}")

    def _host_ok(self) -> bool:
        return LOOPBACK_HOST.fullmatch(self.headers.get("Host") or "") is not None

    def _serve_static(self, root: Path) -> None:
        path = static_file(root, self.path)
        data = path.read_bytes()
        self.send_response(200)
        content_type = STATIC_TYPES.get(path.suffix.lower()) or mimetypes.guess_type(path.name)[0]
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        # index.html names the hashed asset files, so it must never be cached; the assets themselves can be.
        self.send_header("Cache-Control", "no-cache" if path.name == "index.html" else "public, max-age=31536000, immutable")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _proxy_api(self, body: bytes | None) -> None:
        """Pass /api/* to the live site and stream its answer back (the chat answers as a stream)."""
        target = urllib.parse.urlsplit(os.environ.get("FEA_API_ORIGIN") or DEFAULT_API_ORIGIN)
        conn_cls = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
        headers = {name: self.headers[name] for name in PROXY_REQUEST_HEADERS if self.headers.get(name)}
        try:
            conn = conn_cls(target.netloc, timeout=PROXY_TIMEOUT_S)
            conn.request(self.command, self.path, body=body, headers=headers)
            upstream = conn.getresponse()
        except OSError as exc:
            self._send(502, {"error": f"Could not reach {target.netloc} ({exc}). Is this PC online?"})
            return
        try:
            self.send_response(upstream.status)
            for name in PROXY_RESPONSE_HEADERS:
                if upstream.getheader(name):
                    self.send_header(name, upstream.getheader(name))
            self.send_header("Connection", "close")
            self.end_headers()
            while chunk := upstream.read1(64 * 1024):
                self.wfile.write(chunk)
                self.wfile.flush()
        except OSError:
            pass  # The page went away mid-answer.
        finally:
            conn.close()
            self.close_connection = True

    def do_GET(self) -> None:  # noqa: N802
        root = web_dir()
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed"})
        elif root is not None and self.path != "/health" and not self._host_ok():
            self._send(403, {"error": "open the page at http://127.0.0.1"})
        elif self.path == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "service": LOCAL_SERVICE_NAME,
                    "version": PIPELINE_VERSION,
                    "pipeline": PIPELINE_VERSION,
                },
            )
        elif root is not None and self.path.startswith("/api/"):
            self._proxy_api(None)
        elif root is not None:
            self._serve_static(root)
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed"})
            return
        if web_dir() is not None and self.path.startswith("/api/"):
            if not self._host_ok():
                self._send(403, {"error": "open the page at http://127.0.0.1"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length < 0 or length > MAX_BODY:
                self._send(413, {"error": "request too large"})
                return
            self._proxy_api(self.rfile.read(length) if length else b"")
            return
        if self.path != "/run_fea":
            self._send(404, {"error": "not found"})
            return
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        if self.headers.get("Origin") and not (self.headers.get("Content-Type") or "").startswith("application/json"):
            # A browser can only send JSON after a CORS preflight, which the origin check above already gates.
            self._send(415, {"error": "send the job spec as application/json"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self._send(413 if length > MAX_BODY else 400, {"error": "send a job spec JSON body up to 40 MB"})
            return
        try:
            spec = json.loads(self.rfile.read(length))
        except json.JSONDecodeError:
            self._send(400, {"error": "body is not JSON"})
            return
        inputs = os.environ.get("FEA_INPUTS_DIR")
        with _LOCK:
            try:
                out = run_fea(spec, Path(os.environ.get("FEA_RUNS_DIR", "runs")), Path(inputs) if inputs else None)
            except EXPECTED_ERRORS as exc:
                self._send(422, {"error": str(exc)})
                return
        self._send(200, {"results": out["results"], "report_markdown": out["report_markdown"], "field": out["field"]})

    def log_message(self, fmt: str, *args) -> None:
        print(f"[stress-fea] {self.address_string()} {fmt % args}", flush=True)


def make_server(host: str, port: int) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"[stress-fea] listening on {host}:{port}", flush=True)
    return httpd


def serve(host: str, port: int) -> None:
    make_server(host, port).serve_forever()
