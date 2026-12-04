"""
Purpose: read nodal results (DISP, STRESS, FORC) out of a CalculiX .frd file.
Owns: read_frd(path) -> {"DISP": {node: (ux, uy, uz)}, "STRESS": {node: (sxx, syy, szz, sxy, syz, szx)}, "FORC": {...}}.
Notes: stresses in the .frd are extrapolated to nodes and averaged across elements by CalculiX.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np


def read_frd(path: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """Returns {block name: (node ids, values)} for every nodal result block in the last step."""
    blocks: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    name = None
    ids: list[int] = []
    rows: list[list[float]] = []
    with open(path, encoding="ascii", errors="replace") as handle:
        for line in handle:
            if line.startswith(" -4"):
                name = line[5:13].strip()
                ids, rows = [], []
            elif name and line.startswith(" -1"):
                ids.append(int(line[3:13]))
                body = line[13:].rstrip("\n")
                rows.append([float(body[k : k + 12]) for k in range(0, len(body) - len(body) % 12, 12)])
            elif name and line.startswith(" -3"):
                width = min(len(r) for r in rows) if rows else 0
                blocks[name] = (np.asarray(ids, dtype=np.int64), np.asarray([r[:width] for r in rows], dtype=float))
                name = None
    return blocks


def von_mises(stress: np.ndarray) -> np.ndarray:
    sxx, syy, szz, sxy, syz, szx = (stress[:, k] for k in range(6))
    return np.sqrt(0.5 * ((sxx - syy) ** 2 + (syy - szz) ** 2 + (szz - sxx) ** 2) + 3.0 * (sxy**2 + syz**2 + szx**2))
