"""
Purpose: the plot data for one FEA run: the part's outer surface with von Mises stress and displacement at every surface
  node, the hotspots and the supports, small enough to send to the page and draw in 3D.
Owns: surface_field(mesh, vm, disp, ...) -> the "field" dict (version 1) the solver returns beside results and report.
Notes: the surface is every tetrahedron face that belongs to one element only. Each quadratic face is split into four
  triangles through its midside nodes, so the contour follows the quadratic results. Triangles wind outward (away from
  the element's fourth corner). Values are rounded to 5 significant figures; the field is for drawing, not for margins,
  and it is kept out of results.json so the audit record stays the same.
"""
from __future__ import annotations

import numpy as np

from .mesh import AXES, MeshResult

# Corner triples of a tetrahedron's faces, each with the corner left out, and the C3D10 edge node on each corner pair.
_FACES = [((0, 1, 2), 3), ((0, 1, 3), 2), ((1, 2, 3), 0), ((0, 2, 3), 1)]
_EDGE_NODE = {frozenset(pair): k for k, pair in enumerate([(0, 1), (1, 2), (2, 0), (0, 3), (1, 3), (2, 3)], start=4)}


def _sig(values: np.ndarray, digits: int = 5) -> list:
    return np.vectorize(lambda v: float(f"{float(v):.{digits}g}"), otypes=[float])(values).tolist() if values.size else []


def _surface_triangles(mesh: MeshResult) -> np.ndarray:
    """Rows of node *positions* (indices into mesh.coords), three per triangle, four triangles per outer tet face."""
    index = {int(n): i for i, n in enumerate(mesh.node_ids)}
    rows = np.vectorize(lambda n: index[int(n)])(mesh.elements)       # (elements, 10)
    faces, opposite, mids = [], [], []
    for (a, b, c), d in _FACES:
        faces.append(rows[:, [a, b, c]])
        opposite.append(rows[:, d])
        mids.append(rows[:, [_EDGE_NODE[frozenset((a, b))], _EDGE_NODE[frozenset((b, c))], _EDGE_NODE[frozenset((c, a))]]])
    faces, opposite, mids = np.concatenate(faces), np.concatenate(opposite), np.concatenate(mids)
    keys = np.sort(faces, axis=1)
    _, inverse, counts = np.unique(keys, axis=0, return_inverse=True, return_counts=True)
    outer = counts[inverse.ravel()] == 1
    faces, opposite, mids = faces[outer], opposite[outer], mids[outer]

    p = mesh.coords
    normal = np.cross(p[faces[:, 1]] - p[faces[:, 0]], p[faces[:, 2]] - p[faces[:, 0]])
    inward = np.einsum("ij,ij->i", normal, p[opposite] - p[faces[:, 0]]) > 0
    faces[inward] = faces[inward][:, [0, 2, 1]]
    mids[inward] = mids[inward][:, [2, 1, 0]]          # edges (a,b),(b,c),(c,a) become (a,c),(c,b),(b,a)

    a, b, c = faces.T
    ab, bc, ca = mids.T
    return np.concatenate([
        np.stack([a, ab, ca], axis=1),
        np.stack([ab, b, bc], axis=1),
        np.stack([ca, bc, c], axis=1),
        np.stack([ab, bc, ca], axis=1),
    ])


def surface_field(
    mesh: MeshResult, vm: np.ndarray, disp: np.ndarray, eval_index: int, peak_index: int, supports: list[dict], governing: dict
) -> dict:
    """governing is results["governing_stress"]: the stress the margins use, which on a straight cantilever can be the
    nominal bending stress at the fixed root rather than a mesh peak."""
    triangles = _surface_triangles(mesh)
    used = np.unique(triangles)
    renumber = np.full(mesh.node_count, -1, dtype=np.int64)
    renumber[used] = np.arange(used.size)
    hotspot_rows = {eval_index, peak_index}
    for row in hotspot_rows - set(used.tolist()):        # a hotspot inside the part still gets drawn at its own spot
        renumber[row] = used.size
        used = np.append(used, row)

    def hotspot(row: int, label: str) -> dict:
        return {"node": int(renumber[row]), "xyz": _sig(mesh.coords[row]), "von_mises_psi": _sig(np.asarray([vm[row]]))[0], "label": label}

    planes = []
    for support in supports:
        axis = AXES[support["face"]["axis"]]
        position = mesh.bbox[axis] if support["face"]["side"] == "min" else mesh.bbox[axis + 3]
        planes.append({"axis": support["face"]["axis"], "side": support["face"]["side"], "position": float(f"{position:.6g}")})

    return {
        "version": 1,
        "units": {"length": "in", "stress": "psi", "displacement": "in"},
        "nodes": _sig(mesh.coords[used]),
        "triangles": renumber[triangles].tolist(),
        "von_mises_psi": _sig(vm[used]),
        "displacement_in": _sig(disp[used]),
        "peak": hotspot(eval_index, "Peak von Mises outside the support zone"),
        "peak_overall": hotspot(peak_index, "Peak at the fixed support (singular, not used)"),
        "governing": {
            "xyz": _sig(np.asarray(governing["location_in"], dtype=float)),
            "von_mises_psi": _sig(np.asarray([governing["psi"]]))[0],
            "label": f"Stress used for margins: {governing['source']}",
        },
        "supports": planes,
        "max_displacement_in": float(f"{float(np.max(np.linalg.norm(disp, axis=1))):.5g}"),
    }
