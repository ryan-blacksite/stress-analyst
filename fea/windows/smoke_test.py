"""
Purpose: prove a built StressAnalystSolver.exe works the way a user meets it: it starts, serves the Stress Analyst page and
  its scripts at http://127.0.0.1:18765, passes the page's chat call through to the live site, answers /health, and runs
  the cantilever benchmark from the page's own origin to a valid result, then replays whole FEA chat turns against it
  (scripts/e2e-fea-turn.ts: a bad spec fixed, a rejected run retried, and Ryan's round bar with a distributed load). Run
  by CI after the build; exits non-zero on any failure.
Notes: the chat check sends no access code, so the live site must answer 401 (it is reachable and guarded); a 503 means
  the site has no access code set.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from stress_fea import LOCAL_SERVICE_NAME  # noqa: E402

URL = "http://127.0.0.1:18765"
SITE = "https://stress-analyst.vercel.app"


def get(path: str) -> tuple[int, dict, bytes]:
    try:
        with urllib.request.urlopen(f"{URL}{path}", timeout=30) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


def check_page() -> None:
    status, headers, html = get("/")
    if status != 200 or b'<div id="root"' not in html:
        raise SystemExit(f"The page did not load: {status} {html[:200]!r}")
    scripts = re.findall(rb'src="(/assets/[^"]+\.js)"', html)
    if not scripts:
        raise SystemExit("The page names no script.")
    for script in scripts:
        status, headers, body = get(script.decode())
        if status != 200 or "javascript" not in headers.get("Content-Type", "") or len(body) < 1000:
            raise SystemExit(f"Script {script!r} did not load: {status} {headers.get('Content-Type')}")
    status, _, html = get("/some/app/route")
    if status != 200 or b'<div id="root"' not in html:
        raise SystemExit("App routes do not fall back to the page.")
    print(f"page: ok ({len(scripts)} script(s))")


CHROME_PATHS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]


def check_in_real_browser() -> None:
    """Open the workspace in headless Chrome and check the app ran and found the solver (its top-bar badge)."""
    browser = next((p for p in CHROME_PATHS if Path(p).exists()), None)
    if browser is None:
        if os.environ.get("CI"):
            raise SystemExit("No Chrome or Edge on this runner to open the page with.")
        print("browser: skipped (no Chrome or Edge here)")
        return
    profile = Path(os.environ.get("RUNNER_TEMP", ".")) / "chrome-profile"
    out = subprocess.run(
        [browser, "--headless=new", "--disable-gpu", "--no-first-run", f"--user-data-dir={profile}",
         "--virtual-time-budget=15000", "--dump-dom", f"{URL}/#/workspace"],
        capture_output=True, text=True, timeout=120,
    )
    dom = out.stdout
    if "Local solver running" not in dom:
        raise SystemExit(f"In {Path(browser).name}, the page did not show the solver as running. DOM start: {dom[:600]!r}")
    print(f"browser: {Path(browser).name} loaded the app and it found the solver")


def check_chat_pass_through() -> None:
    req = urllib.request.Request(f"{URL}/api/stress-analyst/chat", data=b'{"messages":[]}', method="POST",
                                 headers={"Content-Type": "application/json", "Origin": URL})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            status, body = res.status, res.read()
    except urllib.error.HTTPError as err:
        status, body = err.code, err.read()
    print("chat pass-through:", status, body[:200])
    if status != 401:
        raise SystemExit(f"Expected the live site's 401 (no access code sent) through the pass-through, got {status}.")


def check_chat_turns() -> None:
    """The analyst's FEA chat turns, scripted model, real program: needs Node 22 (CI sets it up before this runs)."""
    repo = ROOT.parent
    out = subprocess.run(["node", "--experimental-strip-types", str(repo / "scripts" / "e2e-fea-turn.ts"), URL],
                         cwd=repo, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    print((out.stdout[-4000:] + out.stderr[-2000:]).encode("ascii", "replace").decode())
    if out.returncode != 0:
        raise SystemExit("The FEA chat turns failed against the built program.")


def main(exe: str) -> int:
    spec = (Path(__file__).resolve().parent.parent / "examples" / "cantilever_benchmark.json").read_bytes()
    proc = subprocess.Popen([exe], stdin=subprocess.DEVNULL, env={**os.environ, "FEA_NO_BROWSER": "1"})
    try:
        for _ in range(120):
            try:
                with urllib.request.urlopen(urllib.request.Request(f"{URL}/health", headers={"Origin": SITE}), timeout=2) as res:
                    health = json.loads(res.read())
                    if health.get("service") != LOCAL_SERVICE_NAME:
                        raise SystemExit(f"/health has wrong service identity: {health!r}")
                    print("health:", health, "allow-origin:", res.headers.get("Access-Control-Allow-Origin"))
                    break
            except OSError:
                if proc.poll() is not None:
                    raise SystemExit(f"The solver exited with code {proc.returncode} before answering.")
                time.sleep(1)
        else:
            raise SystemExit("The solver never answered /health.")

        check_page()
        check_in_real_browser()
        check_chat_pass_through()

        # The page the program serves calls the solver on its own origin.
        req = urllib.request.Request(f"{URL}/run_fea", data=spec, method="POST",
                                     headers={"Content-Type": "application/json", "Origin": URL})
        with urllib.request.urlopen(req, timeout=900) as res:
            reply = json.loads(res.read())
        results = reply["results"]
        print("verdict:", results.get("verdict"))
        if not results.get("valid"):
            raise SystemExit("The cantilever benchmark did not come back valid.")
        check_chat_turns()
        return 0
    finally:
        proc.terminate()
        proc.wait(timeout=30)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
