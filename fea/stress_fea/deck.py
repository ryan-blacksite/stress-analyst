"""
Purpose: write the CalculiX input deck (.inp, Abaqus style) for one linear-static run from a fixed template.
Owns: write_deck(path, mesh, material, supports, loads) and consistent_face_loads().
Notes: a force on a face is spread as a uniform traction. For a flat 6-node triangle the consistent nodal loads put
  nothing on the corners and a third of the triangle's share on each midside node, so the total is exact on any mesh.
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


def write_deck(path: Path, name: str, mesh: MeshResult, material: MaterialAtTemperature, supports: list[dict], loads: list[dict]) -> None:
    nodes = "\n".join(f"{int(n)}, {_fmt(x)}, {_fmt(y)}, {_fmt(z)}" for n, (x, y, z) in zip(mesh.node_ids, mesh.coords))
    elements = "\n".join(f"{k + 1}, " + ", ".join(str(int(v)) for v in row) for k, row in enumerate(mesh.elements))

    support_sets, boundary = [], []
    for k, support in enumerate(supports, start=1):
        support_sets.append(_nset(f"FIX{k}", mesh.faces[face_key(support["face"])].node_ids))
        boundary.append(f"FIX{k}, 1, 3")

    summed: dict[int, np.ndarray] = defaultdict(lambda: np.zeros(3))
    for load in loads:
        for node, vec in consistent_face_loads(mesh, load["face"], load["total_lbf"]).items():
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
