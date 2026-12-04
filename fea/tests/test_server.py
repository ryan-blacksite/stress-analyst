"""
Purpose: the local solver's HTTP door: the Stress Analyst site may use it from the browser, other websites may not.
Owns: origin allowlist, CORS preflight (including Chrome's private-network header) and the JSON-only rule for browser posts.
"""
from __future__ import annotations

import http.client
import json
import threading
import unittest
from http.server import ThreadingHTTPServer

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


if __name__ == "__main__":
    unittest.main()
