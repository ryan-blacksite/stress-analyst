"""
Purpose: the local solver's HTTP door: the Stress Analyst site may use it from the browser, other websites may not.
Owns: origin allowlist, CORS preflight (including Chrome's private-network header) and the JSON-only rule for browser posts.
"""
from __future__ import annotations

import http.client
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from stress_fea import LOCAL_SERVICE_NAME, PIPELINE_VERSION
from stress_fea.server import Handler, origin_allowed

SITE = "https://stress-analyst.vercel.app"


class ServerOriginTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def request(self, method: str, path: str, headers: dict | None = None, body: bytes | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request(method, path, body=body, headers=headers or {})
        res = conn.getresponse()
        data = res.read()
        conn.close()
        return res, data

    def test_allowlist(self) -> None:
        self.assertTrue(origin_allowed(SITE))
        self.assertTrue(origin_allowed("http://localhost:5173"))
        self.assertFalse(origin_allowed("https://stress-analyst-evil.vercel.app"))
        self.assertFalse(origin_allowed("https://stress-analyst.vercel.app.evil.com"))
        self.assertFalse(origin_allowed("https://example.com"))

    def test_site_can_check_health_and_read_the_answer(self) -> None:
        res, data = self.request("GET", "/health", {"Origin": SITE})
        self.assertEqual(res.status, 200)
        self.assertEqual(res.getheader("Access-Control-Allow-Origin"), SITE)
        health = json.loads(data)
        self.assertTrue(health["ok"])
        self.assertEqual(health["service"], LOCAL_SERVICE_NAME)
        self.assertEqual(health["version"], PIPELINE_VERSION)

    def test_other_websites_are_refused(self) -> None:
        res, _ = self.request("GET", "/health", {"Origin": "https://example.com"})
        self.assertEqual(res.status, 403)
        self.assertIsNone(res.getheader("Access-Control-Allow-Origin"))
        res, _ = self.request("POST", "/run_fea", {"Origin": "https://example.com", "Content-Type": "application/json"}, b"{}")
        self.assertEqual(res.status, 403)

    def test_preflight_allows_the_site_and_loopback_access(self) -> None:
        res, _ = self.request("OPTIONS", "/run_fea", {
            "Origin": SITE,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Private-Network": "true",
        })
        self.assertEqual(res.status, 204)
        self.assertEqual(res.getheader("Access-Control-Allow-Origin"), SITE)
        self.assertEqual(res.getheader("Access-Control-Allow-Private-Network"), "true")
        self.assertIn("Content-Type", res.getheader("Access-Control-Allow-Headers"))

    def test_browser_posts_must_be_json(self) -> None:
        res, _ = self.request("POST", "/run_fea", {"Origin": SITE, "Content-Type": "text/plain"}, b"{}")
        self.assertEqual(res.status, 415)

    def test_bad_spec_is_a_clear_error(self) -> None:
        res, data = self.request("POST", "/run_fea", {"Origin": SITE, "Content-Type": "application/json"}, b'{"spec_version":"1"}')
        self.assertEqual(res.status, 422)
        self.assertIn("error", json.loads(data))


class _FakeSite(BaseHTTPRequestHandler):
    """Stands in for the live site: echoes what the pass-through forwarded, as a short stream."""

    def do_POST(self) -> None:  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        seen = {"path": self.path, "body": body.decode(), "auth": self.headers.get("Authorization"),
                "origin": self.headers.get("Origin"), "cookie": self.headers.get("Cookie")}
        self.send_response(401 if not seen["auth"] else 200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b"data: " + json.dumps(seen).encode() + b"\n\n")

    def log_message(self, fmt: str, *args) -> None:
        pass


class LocalPageTests(unittest.TestCase):
    """The Windows program serves the page itself and passes /api/* to the live site."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.web = tempfile.TemporaryDirectory()
        root = Path(cls.web.name)
        (root / "assets").mkdir()
        (root / "index.html").write_text('<div id="root"></div><script src="/assets/app.js"></script>')
        (root / "assets" / "app.js").write_text("console.log(1)")
        cls.site = ThreadingHTTPServer(("127.0.0.1", 0), _FakeSite)
        threading.Thread(target=cls.site.serve_forever, daemon=True).start()
        cls.env = patch.dict(os.environ, {
            "FEA_WEB_DIR": str(root),
            "FEA_API_ORIGIN": f"http://127.0.0.1:{cls.site.server_address[1]}",
        })
        cls.env.start()
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.httpd.server_address[1]
        cls.origin = f"http://127.0.0.1:{cls.port}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.site.shutdown()
        cls.site.server_close()
        cls.env.stop()
        cls.web.cleanup()

    def request(self, method: str, path: str, headers: dict | None = None, body: bytes | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request(method, path, body=body, headers=headers or {})
        res = conn.getresponse()
        data = res.read()
        conn.close()
        return res, data

    def test_serves_the_page_and_its_scripts(self) -> None:
        res, data = self.request("GET", "/")
        self.assertEqual(res.status, 200)
        self.assertIn(b'id="root"', data)
        self.assertIn("text/html", res.getheader("Content-Type"))
        res, data = self.request("GET", "/assets/app.js")
        self.assertEqual(res.status, 200)
        self.assertIn("javascript", res.getheader("Content-Type"))

    def test_app_routes_fall_back_to_the_page(self) -> None:
        res, data = self.request("GET", "/analysis/abc?x=1")
        self.assertEqual(res.status, 200)
        self.assertIn(b'id="root"', data)

    def test_never_serves_files_outside_the_page(self) -> None:
        res, data = self.request("GET", "/../../../etc/passwd")
        self.assertIn(b'id="root"', data)
        res, data = self.request("GET", "/%2e%2e/%2e%2e/etc/passwd")
        self.assertIn(b'id="root"', data)

    def test_other_host_names_are_refused(self) -> None:
        res, _ = self.request("GET", "/", {"Host": "evil.example"})
        self.assertEqual(res.status, 403)
        res, _ = self.request("POST", "/api/stress-analyst/chat", {"Host": "evil.example"}, b"{}")
        self.assertEqual(res.status, 403)

    def test_health_still_answers(self) -> None:
        res, data = self.request("GET", "/health")
        self.assertEqual(res.status, 200)
        self.assertEqual(json.loads(data)["service"], LOCAL_SERVICE_NAME)

    def test_chat_passes_through_with_the_access_code_only(self) -> None:
        res, data = self.request("POST", "/api/stress-analyst/chat", {
            "Origin": self.origin, "Content-Type": "application/json",
            "Authorization": "Bearer code", "Cookie": "a=b",
        }, b'{"messages":[]}')
        self.assertEqual(res.status, 200)
        self.assertEqual(res.getheader("Content-Type"), "text/event-stream")
        seen = json.loads(data.decode().removeprefix("data: "))
        self.assertEqual(seen["path"], "/api/stress-analyst/chat")
        self.assertEqual(seen["body"], '{"messages":[]}')
        self.assertEqual(seen["auth"], "Bearer code")
        self.assertIsNone(seen["origin"])
        self.assertIsNone(seen["cookie"])

    def test_live_site_status_comes_back_unchanged(self) -> None:
        res, _ = self.request("POST", "/api/stress-analyst/chat", {"Origin": self.origin, "Content-Type": "application/json"}, b"{}")
        self.assertEqual(res.status, 401)

    def test_other_websites_cannot_use_the_pass_through(self) -> None:
        res, _ = self.request("POST", "/api/stress-analyst/chat", {"Origin": "https://example.com", "Content-Type": "application/json"}, b"{}")
        self.assertEqual(res.status, 403)


if __name__ == "__main__":
    unittest.main()
