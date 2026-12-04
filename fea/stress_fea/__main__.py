"""
CLI for the SAF-529 FEA pipeline.
  python -m stress_fea run SPEC.json [--runs-dir DIR] [--inputs-dir DIR]   run one job spec and print the report
  python -m stress_fea serve [--port 8080]                                  HTTP service for the run_fea tool
  python -m stress_fea local                                                the local solver the Stress Analyst page calls
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .pipeline import run_fea


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="stress_fea")
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run")
    run.add_argument("spec")
    run.add_argument("--runs-dir", default=os.environ.get("FEA_RUNS_DIR", "runs"))
    run.add_argument("--inputs-dir", default=os.environ.get("FEA_INPUTS_DIR"))
    serve = sub.add_parser("serve")
    serve.add_argument("--host", default=os.environ.get("FEA_HOST", "127.0.0.1"))
    serve.add_argument("--port", type=int, default=int(os.environ.get("FEA_PORT", "8080")))
    sub.add_parser("local")
    args = parser.parse_args(argv)

    if args.command == "local":
        from .local_app import main as local_main
        return local_main()

    if args.command == "run":
        spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
        out = run_fea(spec, Path(args.runs_dir), Path(args.inputs_dir) if args.inputs_dir else None)
        print(out["report_markdown"])
        print(f"Run folder: {out['run_dir']}", file=sys.stderr)
        return 0 if out["results"]["valid"] else 2

    from .server import serve as start
    start(args.host, args.port)
    return 0


if __name__ == "__main__":
    sys.exit(main())
