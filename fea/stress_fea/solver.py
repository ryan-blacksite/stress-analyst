"""
Purpose: run CalculiX (ccx) as a subprocess and report its version.
Owns: run_ccx(workdir, jobname) -> path of the .frd results file; ccx_version().
Notes: single-threaded on purpose, so repeat runs give bit-identical results.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path


class SolverError(RuntimeError):
    """CalculiX failed or produced no results."""


def _ccx() -> str:
    path = os.environ.get("CCX_BIN") or shutil.which("ccx")
    if not path:
        raise SolverError("CalculiX (ccx) is not installed in this environment.")
    return path


def _env() -> dict:
    env = dict(os.environ)
    env.update({"OMP_NUM_THREADS": "1", "CCX_NPROC_EQUATION_SOLVER": "1", "CCX_NPROC_RESULTS": "1", "CCX_NPROC_STIFFNESS": "1"})
    return env


@lru_cache(maxsize=1)
def ccx_version() -> str:
    out = subprocess.run([_ccx(), "-v"], capture_output=True, text=True, timeout=30, env=_env())
    match = re.search(r"Version\s+([0-9.]+)", out.stdout + out.stderr)
    return f"CalculiX {match.group(1)}" if match else "CalculiX (version unknown)"


def run_ccx(workdir: Path, jobname: str, timeout_s: int = 1800) -> Path:
    try:
        out = subprocess.run([_ccx(), "-i", jobname], cwd=workdir, capture_output=True, text=True, timeout=timeout_s, env=_env())
    except subprocess.TimeoutExpired as exc:
        raise SolverError(f"CalculiX did not finish within {timeout_s} s.") from exc
    (workdir / f"{jobname}.ccx.log").write_text(out.stdout + out.stderr, encoding="utf-8")
    frd = workdir / f"{jobname}.frd"
    if out.returncode != 0 or "*ERROR" in out.stdout or not frd.exists():
        tail = "\n".join((out.stdout + out.stderr).strip().splitlines()[-8:])
        raise SolverError(f"CalculiX failed (exit {out.returncode}). Last output:\n{tail}")
    return frd
