"""
Purpose: a small HTTP service for the pipeline: the local solver on the user's PC (the Stress Analyst page calls it from the
  browser), or a container the Stress Analyst server calls.
Owns: POST /run_fea (body: job spec JSON) -> {"results", "report_markdown"}; GET /health; the browser origin check.
Notes: accepts only a job spec, never code. One run at a time. Set FEA_SERVICE_TOKEN to require "Authorization: Bearer <token>".
  A request that carries an Origin header (any browser page) is served only when that origin is the Stress Analyst site
  (FEA_ALLOWED_ORIGINS, a regex, defaults to the live Vercel site and localhost), so another website open in the
  same browser can't start runs on the user's PC.
"""
from __future__ import annotations

import hmac
import json
import os
import re
import threading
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


def origin_allowed(origin: str) -> bool:
    pattern = os.environ.get("FEA_ALLOWED_ORIGINS") or DEFAULT_ALLOWED_ORIGINS
    return re.fullmatch(pattern, origin) is not None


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

    def do_GET(self) -> None:  # noqa: N802
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed"})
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
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/run_fea":
            self._send(404, {"error": "not found"})
            return
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed"})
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
        self._send(200, {"results": out["results"], "report_markdown": out["report_markdown"]})

    def log_message(self, fmt: str, *args) -> None:
        print(f"[stress-fea] {self.address_string()} {fmt % args}", flush=True)


def serve(host: str, port: int) -> None:
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"[stress-fea] listening on {host}:{port}", flush=True)
    httpd.serve_forever()
