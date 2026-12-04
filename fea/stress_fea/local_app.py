"""
Purpose: the Stress Analyst local solver, the program a user double-clicks on their own PC so FEA runs there for free.
Owns: main(), which finds the bundled CalculiX, picks a runs folder in the user's profile, checks the port, serves the
  pipeline and the Stress Analyst page on http://127.0.0.1:18765, and opens that page in the default browser.
Notes: binds to loopback only, so nothing outside the PC can reach it, and the server's origin check keeps other websites
  out. In the Windows build (PyInstaller, fea/windows/), ccx.exe and its DLLs sit in a "ccx" folder and the built page in
  a "web" folder next to the code. Set FEA_NO_BROWSER=1 to skip opening the browser (CI).
"""
from __future__ import annotations

import json
import os
import socket
import sys
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

LOCAL_HOST = "127.0.0.1"
LOCAL_PORT = 18765
SITE_URL = "https://stress-analyst.vercel.app"


def _bundle_dir() -> Path | None:
    base = getattr(sys, "_MEIPASS", None)
    return Path(base) if base else None


def _runs_dir() -> Path:
    root = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(root) / "StressAnalystSolver" / "runs"


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((LOCAL_HOST, port)) == 0


def _health_on_port(port: int) -> dict | None:
    try:
        with urllib.request.urlopen(f"http://{LOCAL_HOST}:{port}/health", timeout=1) as res:
            if res.status != 200:
                return None
            body = json.loads(res.read())
            return body if isinstance(body, dict) else None
    except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError):
        return None


def _serves_page(port: int) -> bool:
    """True when the solver on this port serves the Stress Analyst page (older versions answered /health only)."""
    try:
        with urllib.request.urlopen(f"http://{LOCAL_HOST}:{port}/", timeout=2) as res:
            return res.status == 200 and b'id="root"' in res.read(64 * 1024)
    except (OSError, urllib.error.URLError, ValueError):
        return False


def _port_status(port: int, service_name: str) -> str:
    """Return 'free', 'solver', or 'other'."""
    if not _port_in_use(port):
        return "free"
    health = _health_on_port(port)
    if health and health.get("service") == service_name:
        return "solver"
    return "other"


def _open_page(url: str) -> None:
    if os.environ.get("FEA_NO_BROWSER"):
        return
    try:
        webbrowser.open(url)
    except webbrowser.Error:
        pass


def _pause() -> None:
    # A double-clicked console window closes the moment the program ends; keep a message readable.
    if _bundle_dir() is not None and sys.stdin and sys.stdin.isatty():
        try:
            input("Press Enter to close this window.")
        except EOFError:
            pass


def main() -> int:
    bundle = _bundle_dir()
    if bundle is not None:
        ccx = bundle / "ccx" / ("ccx.exe" if os.name == "nt" else "ccx")
        if ccx.exists():
            os.environ.setdefault("CCX_BIN", str(ccx))
        if (bundle / "web" / "index.html").exists():
            os.environ.setdefault("FEA_WEB_DIR", str(bundle / "web"))
    os.environ.setdefault("FEA_RUNS_DIR", str(_runs_dir()))
    os.environ.setdefault("OMP_NUM_THREADS", "1")
    port = int(os.environ.get("FEA_PORT", LOCAL_PORT))

    from . import LOCAL_SERVICE_NAME, PIPELINE_VERSION
    from .server import make_server, web_dir
    from .solver import SolverError, ccx_version

    match _port_status(port, LOCAL_SERVICE_NAME):
        case "solver" if not _serves_page(port):
            print(
                "An older Stress Analyst solver is still running. Close its window (or restart the PC), "
                "then open this one again."
            )
            _pause()
            return 1
        case "solver":
            page = f"http://{LOCAL_HOST}:{port}/"
            print(f"Stress Analyst is already running. Opening {page} in your browser. You can close this window.")
            _open_page(page)
            return 0
        case "other":
            print(
                f"Port {port} is already in use by another program, not the Stress Analyst local solver.\n"
                f"Close that program or set FEA_PORT to a different port, then try again."
            )
            _pause()
            return 1
        case "free":
            pass

    try:
        solver = ccx_version()
    except (OSError, SolverError) as exc:
        print(f"The solver could not start: {exc}")
        _pause()
        return 1

    Path(os.environ["FEA_RUNS_DIR"]).mkdir(parents=True, exist_ok=True)
    try:
        httpd = make_server(LOCAL_HOST, port)
    except OSError as exc:
        print(f"The solver could not listen on port {port}: {exc}")
        _pause()
        return 1
    page = f"http://{LOCAL_HOST}:{port}/" if web_dir() else SITE_URL
    print("Stress Analyst is running on this PC.")
    print(f"  Pipeline {PIPELINE_VERSION}, {solver}")
    print(f"  Results are saved in {os.environ['FEA_RUNS_DIR']}")
    print(f"  Use Stress Analyst at {page} (opening it in your browser now). Leave this window open while you use it.")
    print("  Close this window to stop it.", flush=True)
    _open_page(page)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
