"""
Purpose: a small HTTP service so the Stress Analyst server's run_fea tool can reach the pipeline inside its container.
Owns: POST /run_fea (body: job spec JSON) -> {"results", "report_markdown"}; GET /health.
Notes: accepts only a job spec, never code. One run at a time. Set FEA_SERVICE_TOKEN to require "Authorization: Bearer <token>".
"""
from __future__ import annotations

import hmac
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import PIPELINE_VERSION
from .materials import MaterialDataError
from .mesh import GeometryError
from .pipeline import PipelineError, run_fea
from .solver import SolverError
from .spec import SpecError
from .templates import TemplateError

MAX_BODY = 40 * 1024 * 1024
_LOCK = threading.Lock()
EXPECTED_ERRORS = (SpecError, MaterialDataError, TemplateError, GeometryError, PipelineError, SolverError)


class Handler(BaseHTTPRequestHandler):
    server_version = f"stress-fea/{PIPELINE_VERSION}"

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self) -> bool:
        token = os.environ.get("FEA_SERVICE_TOKEN")
        if not token:
            return True
        # X-FEA-Token for hosts whose proxy owns Authorization (Hugging Face Spaces); Authorization elsewhere.
        if hmac.compare_digest(self.headers.get("X-FEA-Token", ""), token):
            return True
        return hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {token}")

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._send(200, {"ok": True, "pipeline": PIPELINE_VERSION})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/run_fea":
            self._send(404, {"error": "not found"})
            return
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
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
