"""
Purpose: write the CalculiX input deck (.inp, Abaqus style) for one linear-static run from a fixed template.
Owns: write_deck(path, mesh, material, supports, loads), consistent_face_loads() and consistent_volume_loads().
Notes: a force on a face is spread as a uniform traction. For a flat 6-node triangle the consistent nodal loads put
  nothing on the corners and a third of the triangle's share on each midside node, so the total is exact on any mesh.
  A distributed load is spread as a uniform body force through the whole part, which for a straight bar is a uniform load
  per inch along its length. Its nodal loads are the integrals of the C3D10 shape functions over each element (4-point
  Gauss rule, the same one CalculiX uses), scaled so they sum to the given total exactly.
"""
from __future__ import annotations

from collections import defaultdict
from pathlib import Path
from string import Template

import numpy as np

from .materials import MaterialAtTemperature
from .mesh import MeshResult, face_key

_HEADER = Template(
    """*HEADING
Stress Analyst FEA (SAF-529) ${name}: linear static, C3D10, in-lbf-psi
*NODE, NSET=NALL
${nodes}
*ELEMENT, TYPE=C3D10, ELSET=EALL
${elements}
*MATERIAL, NAME=${material_label}
*ELASTIC
${e_psi}, ${nu}
*SOLID SECTION, ELSET=EALL, MATERIAL=${material_label}
${support_sets}
*BOUNDARY
${boundary}
*STEP
*STATIC
*CLOAD
${cloads}
*NODE FILE
U, RF
*EL FILE
S
*END STEP
"""
)


def _fmt(value: float) -> str:
    return f"{value:.12g}"


def _nset(name: str, ids: np.ndarray) -> str:
    rows = [", ".join(str(int(i)) for i in ids[k : k + 16]) for k in range(0, ids.size, 16)]
    return f"*NSET, NSET={name}\n" + "\n".join(rows)


def consistent_face_loads(mesh: MeshResult, face: dict, total_lbf: list[float]) -> dict[int, np.ndarray]:
    face_set = mesh.faces[face_key(face)]
    index = {int(n): i for i, n in enumerate(mesh.node_ids)}
    total = np.asarray(total_lbf, dtype=float)
    loads: dict[int, np.ndarray] = defaultdict(lambda: np.zeros(3))
    for tri in face_set.tri6:
        corners = mesh.coords[[index[int(v)] for v in tri[:3]]]
        area = 0.5 * np.linalg.norm(np.cross(corners[1] - corners[0], corners[2] - corners[0]))
        share = total * (area / face_set.area_in2) / 3.0
        for mid in tri[3:]:
            loads[int(mid)] += share
    return loads


# 4-point Gauss rule on the unit tetrahedron (weights sum to its volume, 1/6).
_GAUSS_A, _GAUSS_B = 0.5854101966249685, 0.1381966011250105
_GAUSS_POINTS = np.array([
    [_GAUSS_B, _GAUSS_B, _GAUSS_B], [_GAUSS_A, _GAUSS_B, _GAUSS_B], [_GAUSS_B, _GAUSS_A, _GAUSS_B], [_GAUSS_B, _GAUSS_B, _GAUSS_A],
])
_GAUSS_WEIGHT = 1.0 / 24.0
# C3D10 edge nodes 4..9 sit on corner pairs (0,1), (1,2), (2,0), (0,3), (1,3), (2,3).
_EDGES = [(0, 1), (1, 2), (2, 0), (0, 3), (1, 3), (2, 3)]


def _tet10_shape(point: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Shape functions (10,) and their derivatives (10, 3) at a point (r, s, t) of the unit tetrahedron."""
    r, s_, t = point
    bary = np.array([1 - r - s_ - t, r, s_, t])
    dbary = np.array([[-1.0, -1.0, -1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    n = np.zeros(10)
    dn = np.zeros((10, 3))
    for i in range(4):
        n[i] = bary[i] * (2 * bary[i] - 1)
        dn[i] = (4 * bary[i] - 1) * dbary[i]
    for k, (i, j) in enumerate(_EDGES, start=4):
        n[k] = 4 * bary[i] * bary[j]
        dn[k] = 4 * (bary[i] * dbary[j] + bary[j] * dbary[i])
    return n, dn


def consistent_volume_loads(mesh: MeshResult, total_lbf: list[float]) -> dict[int, np.ndarray]:
    index = {int(n): i for i, n in enumerate(mesh.node_ids)}
    rows = np.vectorize(lambda n: index[int(n)])(mesh.elements)
    xyz = mesh.coords[rows]                                          # (elements, 10, 3)
    weights = np.zeros(rows.shape)                                   # integral of each shape function over its element
    for point in _GAUSS_POINTS:
        n, dn = _tet10_shape(point)
        jacobian = np.einsum("eka,kb->eab", xyz, dn)                 # d(x, y, z) / d(r, s, t)
        weights += np.abs(np.linalg.det(jacobian))[:, None] * n[None, :] * _GAUSS_WEIGHT
    per_node = np.zeros(mesh.node_count)
    np.add.at(per_node, rows.ravel(), weights.ravel())
    total = np.asarray(total_lbf, dtype=float)
    share = per_node / per_node.sum()
    return {int(mesh.node_ids[i]): total * share[i] for i in np.nonzero(share)[0]}


def write_deck(
    path: Path, name: str, mesh: MeshResult, material: MaterialAtTemperature, supports: list[dict], loads: list[dict]
) -> dict[int, np.ndarray]:
    """Writes the deck and returns the nodal loads it applies (node id -> [fx, fy, fz] lbf)."""
    nodes = "\n".join(f"{int(n)}, {_fmt(x)}, {_fmt(y)}, {_fmt(z)}" for n, (x, y, z) in zip(mesh.node_ids, mesh.coords))
    elements = "\n".join(f"{k + 1}, " + ", ".join(str(int(v)) for v in row) for k, row in enumerate(mesh.elements))

    support_sets, boundary = [], []
    for k, support in enumerate(supports, start=1):
        support_sets.append(_nset(f"FIX{k}", mesh.faces[face_key(support["face"])].node_ids))
        boundary.append(f"FIX{k}, 1, 3")

    summed: dict[int, np.ndarray] = defaultdict(lambda: np.zeros(3))
    for load in loads:
        nodal = (
            consistent_volume_loads(mesh, load["total_lbf"])
            if load["type"] == "distributed"
            else consistent_face_loads(mesh, load["face"], load["total_lbf"])
        )
        for node, vec in nodal.items():
            summed[node] += vec
    cloads = []
    for node in sorted(summed):
        for dof, value in enumerate(summed[node], start=1):
            if value != 0.0:
                cloads.append(f"{node}, {dof}, {_fmt(value)}")

    path.write_text(
        _HEADER.substitute(
            name=name.replace("\n", " ")[:80],
            nodes=nodes,
            elements=elements,
            material_label="MAT",
            e_psi=_fmt(material.e_psi),
            nu=_fmt(material.nu),
            support_sets="\n".join(support_sets),
            boundary="\n".join(boundary),
            cloads="\n".join(cloads),
        ),
        encoding="ascii",
    )
    return dict(summed)
