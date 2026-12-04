"""
Purpose: turn a STEP file into a quadratic tetrahedral (C3D10) mesh with scripted, repeatable controls.
Owns: mesh_step(step_path, size_in) -> MeshResult with node coordinates, CalculiX-ordered elements, the faces picked by
  bounding-box selectors and mesh quality figures.
Notes: gmsh runs single-threaded with fixed algorithms, so the same STEP file and size give the same mesh every run.
  STEP coordinates are converted to inches on import, whatever unit the file was written in.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import gmsh
import numpy as np

from ._quiet import quiet_stdout

# gmsh orders a 10-node tet's edge nodes (0-1, 1-2, 2-0, 3-0, 3-2, 3-1); CalculiX C3D10 wants (0-1, 1-2, 2-0, 0-3, 1-3, 2-3).
GMSH_TO_CCX_TET10 = [0, 1, 2, 3, 4, 5, 6, 7, 9, 8]
AXES = {"x": 0, "y": 1, "z": 2}


class GeometryError(ValueError):
    """The STEP file can't be meshed as one solid, or a face selector matches nothing."""


@dataclass
class FaceSet:
    node_ids: np.ndarray            # every mesh node on the selected faces
    tri6: np.ndarray                # quadratic surface triangles on those faces (gmsh order: corners then 0-1, 1-2, 2-0)
    area_in2: float


@dataclass
class MeshResult:
    node_ids: np.ndarray
    coords: np.ndarray              # inches, row i belongs to node_ids[i]
    elements: np.ndarray            # (n, 10) node ids, CalculiX C3D10 order
    bbox: tuple[float, float, float, float, float, float]
    faces: dict[str, FaceSet] = field(default_factory=dict)
    quality: dict = field(default_factory=dict)

    @property
    def node_count(self) -> int:
        return int(self.node_ids.size)

    @property
    def element_count(self) -> int:
        return int(self.elements.shape[0])


def face_key(face: dict) -> str:
    return f"{face['axis']}{face['side']}"


def _set_options(size_in: float) -> None:
    opt = gmsh.option
    opt.setNumber("General.Terminal", 0)
    opt.setNumber("General.NumThreads", 1)
    opt.setNumber("Mesh.MaxNumThreads1D", 1)
    opt.setNumber("Mesh.MaxNumThreads2D", 1)
    opt.setNumber("Mesh.MaxNumThreads3D", 1)
    opt.setNumber("Mesh.RandomSeed", 1)
    opt.setNumber("Mesh.Algorithm", 6)        # Frontal-Delaunay surfaces
    opt.setNumber("Mesh.Algorithm3D", 1)      # Delaunay volumes
    opt.setNumber("Mesh.MeshSizeMax", size_in)
    opt.setNumber("Mesh.MeshSizeMin", size_in / 20)
    opt.setNumber("Mesh.MeshSizeFromCurvature", 12)
    opt.setNumber("Mesh.MeshSizeExtendFromBoundary", 1)
    opt.setNumber("Mesh.ElementOrder", 2)
    opt.setNumber("Mesh.HighOrderOptimize", 0)
    opt.setNumber("Mesh.Optimize", 1)
    opt.setNumber("Mesh.OptimizeNetgen", 0)
    opt.setString("Geometry.OCCTargetUnit", "INCH")


def _surfaces_on(face: dict, bbox: tuple, tol: float) -> list[int]:
    axis = AXES[face["axis"]]
    target = bbox[axis] if face["side"] == "min" else bbox[axis + 3]
    picked = []
    for _, tag in gmsh.model.getEntities(2):
        sb = gmsh.model.getBoundingBox(2, tag)
        if abs(sb[axis + 3] - sb[axis]) < tol and abs(sb[axis] - target) < tol:
            picked.append(tag)
    return picked


def _tri_area(points: np.ndarray) -> float:
    return float(0.5 * np.linalg.norm(np.cross(points[1] - points[0], points[2] - points[0])))


def mesh_step(step_path: Path, size_in: float, faces: list[dict]) -> MeshResult:
    gmsh.initialize(interruptible=False)
    try:
        _set_options(size_in)
        gmsh.model.add("part")
        with quiet_stdout():
            gmsh.model.occ.importShapes(str(step_path))
        gmsh.model.occ.synchronize()
        volumes = gmsh.model.getEntities(3)
        if len(volumes) != 1:
            raise GeometryError(f"The STEP file holds {len(volumes)} solids; phase 1 needs exactly one.")
        bbox = tuple(float(v) for v in gmsh.model.getBoundingBox(-1, -1))
        diag = float(np.linalg.norm(np.subtract(bbox[3:], bbox[:3])))
        tol = 1e-5 * diag + 1e-6

        selected: dict[str, list[int]] = {}
        for face in faces:
            key = face_key(face)
            if key not in selected:
                tags = _surfaces_on(face, bbox, tol)
                if not tags:
                    raise GeometryError(f"No flat face of the part lies on its {face['axis']} {face['side']} side.")
                selected[key] = tags

        gmsh.model.mesh.generate(3)

        node_tags, coord_flat, _ = gmsh.model.mesh.getNodes()
        order = np.argsort(node_tags)
        node_ids = node_tags[order].astype(np.int64)
        coords = coord_flat.reshape(-1, 3)[order]

        types, element_tags, element_nodes = gmsh.model.mesh.getElements(3, volumes[0][1])
        if list(types) != [11]:
            raise GeometryError(f"Expected only 10-node tetrahedra, got gmsh element types {list(types)}.")
        tets = element_nodes[0].reshape(-1, 10).astype(np.int64)[:, GMSH_TO_CCX_TET10]
        used = np.unique(tets)
        keep = np.isin(node_ids, used)
        node_ids, coords = node_ids[keep], coords[keep]

        qualities = gmsh.model.mesh.getElementQualities(element_tags[0], "minSICN")
        quality = {
            "min_sicn": round(float(np.min(qualities)), 4),
            "mean_sicn": round(float(np.mean(qualities)), 4),
            "elements_below_0_1": int(np.sum(qualities < 0.1)),
        }

        index = {int(n): i for i, n in enumerate(node_ids)}
        face_sets: dict[str, FaceSet] = {}
        for key, tags in selected.items():
            ids, tris = [], []
            for tag in tags:
                n, _, _ = gmsh.model.mesh.getNodes(2, tag, includeBoundary=True)
                ids.append(n.astype(np.int64))
                t_types, _, t_nodes = gmsh.model.mesh.getElements(2, tag)
                for t_type, nodes in zip(t_types, t_nodes):
                    if t_type != 9:
                        raise GeometryError(f"Expected 6-node triangles on the selected faces, got gmsh type {t_type}.")
                    tris.append(nodes.reshape(-1, 6).astype(np.int64))
            tri6 = np.vstack(tris)
            area = sum(_tri_area(coords[[index[int(v)] for v in tri[:3]]]) for tri in tri6)
            face_sets[key] = FaceSet(node_ids=np.unique(np.concatenate(ids)), tri6=tri6, area_in2=area)

        return MeshResult(node_ids=node_ids, coords=coords, elements=tets, bbox=bbox, faces=face_sets, quality=quality)
    finally:
        gmsh.finalize()


def gmsh_version() -> str:
    return gmsh.__version__
