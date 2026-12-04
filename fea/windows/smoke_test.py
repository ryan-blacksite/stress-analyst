"""
Purpose: prove a built StressAnalystSolver.exe works: it starts, answers /health, and runs the cantilever benchmark to a
  valid result. Run by CI after the build; exits non-zero on any failure.
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

URL = "http://127.0.0.1:8765"
SITE = "https://stress-analyst.vercel.app"


def main(exe: str) -> int:
    spec = (Path(__file__).resolve().parent.parent / "examples" / "cantilever_benchmark.json").read_bytes()
    proc = subprocess.Popen([exe], stdin=subprocess.DEVNULL)
    try:
        for _ in range(120):
            try:
                with urllib.request.urlopen(urllib.request.Request(f"{URL}/health", headers={"Origin": SITE}), timeout=2) as res:
                    print("health:", res.read().decode(), "allow-origin:", res.headers.get("Access-Control-Allow-Origin"))
                    break
            except OSError:
                if proc.poll() is not None:
                    raise SystemExit(f"The solver exited with code {proc.returncode} before answering.")
                time.sleep(1)
        else:
            raise SystemExit("The solver never answered /health.")

        req = urllib.request.Request(f"{URL}/run_fea", data=spec, method="POST",
                                     headers={"Content-Type": "application/json", "Origin": SITE})
        with urllib.request.urlopen(req, timeout=900) as res:
            reply = json.loads(res.read())
        results = reply["results"]
        print("verdict:", results.get("verdict"))
        if not results.get("valid"):
            raise SystemExit("The cantilever benchmark did not come back valid.")
        return 0
    finally:
        proc.terminate()
        proc.wait(timeout=30)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
