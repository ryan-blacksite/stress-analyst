"""
Purpose: the deterministic SAF-529 analysis pipeline. job spec -> validate -> STEP -> mesh -> material -> deck -> CalculiX ->
  convergence loop -> results -> hand-calc cross-check -> margins of safety -> report. No LLM anywhere in here.
Owns: run_fea(raw_spec, runs_dir, inputs_dir, report_date) -> {"results": dict, "report_markdown": str, "run_dir": str,
  "field": dict}, where field is the surface plot data (field.py).
Notes: same spec, same pipeline, same solver -> same results.json byte for byte. Each run keeps its spec, mesh stats, solver
  version and results in runs/<run_id>/ for audit; audit.json alone carries wall-clock times, and only the report carries
  the date it was run (today on the machine that ran it, unless report_date is given).
  On a straight cantilever (cantilever_beam, round_bar) the fixed root is where the bending moment is largest, but it is
  also where the idealized fixed support makes the FEA stress singular, so peaks there can't be used. Margins therefore use
  the larger of the peak outside the support zone and the nominal bending stress at the root: the FEA bending stress at the
  hand-check station, scaled by statics to the root (M_root / M_station). That keeps margins from landing on a section
  inboard of the real critical one.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import platform
import shutil
import time
from datetime import date
from pathlib import Path

import meshio
import numpy as np

from . import PIPELINE_VERSION
from .deck import write_deck
from .field import surface_field
from .frd import read_frd, von_mises
from .handcalc import AXES, beam_bending_check, root_moment, station_moment, tip_deflection_check
from .materials import lookup_material
from .mesh import MeshResult, face_key, gmsh_version, mesh_step
from .report import render_report
from .solver import ccx_version, run_ccx
from .spec import canonical_json, load_spec
from .templates import build_template_step, hand_check_for, template_defaults

MAX_STEP_BYTES = 25 * 1024 * 1024
JOB = "job"
MIN_LEVELS = 3  # never call it converged off a single comparison


class PipelineError(RuntimeError):
    """The run stopped; the message says why in plain words."""


def _sig(value: float, digits: int = 6) -> float:
    return float(f"{float(value):.{digits}g}")


def _round_tree(value):
    if isinstance(value, dict):
        return {k: _round_tree(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_round_tree(v) for v in value]
    if isinstance(value, (float, np.floating)):
        return _sig(value)
    if isinstance(value, np.integer):
        return int(value)
    return value


def _classify(margin: float) -> str:
    if margin < 0:
        return "FAIL"
    if margin < 0.08:
        return "MARGINAL"
    return "PASS"


def _step_file_source(geometry: dict, inputs_dir: Path | None) -> Path:
    if inputs_dir is None:
        raise PipelineError("This run has no inputs folder, so step_file can't be read; send step_base64 instead.")
    source = (inputs_dir / geometry["step_file"]).resolve()
    if source.parent != inputs_dir.resolve() or not source.is_file():
        raise PipelineError(f"STEP file {geometry['step_file']} is not in the inputs folder.")
    return source


def _geometry_digest(geometry: dict, inputs_dir: Path | None) -> str:
    """A step_file is named in the spec but its contents are not, so the run ID hashes the file itself; a revised part
    under the same name gets a new run instead of overwriting the old one."""
    if geometry["source"] != "template" and "step_file" in geometry:
        return hashlib.sha256(_step_file_source(geometry, inputs_dir).read_bytes()).hexdigest()
    return ""


def _resolve_step(spec: dict, run_dir: Path, inputs_dir: Path | None) -> Path:
    geometry = spec["geometry"]
    target = run_dir / "geometry.step"
    if geometry["source"] == "template":
        build_template_step(geometry["template"], geometry["params"], target)
    elif "step_file" in geometry:
        shutil.copyfile(_step_file_source(geometry, inputs_dir), target)
    else:
        try:
            data = base64.b64decode(geometry["step_base64"], validate=True)
        except (binascii.Error, ValueError) as exc:
            raise PipelineError("step_base64 is not valid base64.") from exc
        if len(data) > MAX_STEP_BYTES:
            raise PipelineError("The STEP file is over 25 MB.")
        if b"ISO-10303-21" not in data[:200]:
            raise PipelineError("step_base64 does not decode to a STEP (ISO-10303-21) file.")
        target.write_bytes(data)
    return target


def _support_planes(mesh: MeshResult, supports: list[dict]) -> list[tuple[int, float]]:
    planes = []
    for support in supports:
        axis = AXES[support["face"]["axis"]]
        planes.append((axis, mesh.bbox[axis] if support["face"]["side"] == "min" else mesh.bbox[axis + 3]))
    return planes


def _solve_level(level: int, size: float, spec: dict, step: Path, run_dir: Path, material, supports, faces) -> dict:
    level_dir = run_dir / f"level_{level}"
    level_dir.mkdir(exist_ok=True)
    started = time.monotonic()
    mesh = mesh_step(step, size, faces)
    if mesh.node_count > spec["mesh"]["max_nodes"]:
        return {"mesh": mesh, "too_big": True}
    nodal_loads = write_deck(level_dir / f"{JOB}.inp", spec["name"], mesh, material, supports, spec["loads"])
    frd_path = run_ccx(level_dir, JOB)
    blocks = read_frd(frd_path)
    missing = [name for name in ("DISP", "STRESS", "FORC") if name not in blocks]
    if missing:
        raise PipelineError(f"CalculiX results are missing {', '.join(missing)}.")

    index = {int(n): i for i, n in enumerate(mesh.node_ids)}
    order = lambda ids: np.asarray([index[int(n)] for n in ids])  # noqa: E731
    disp = np.zeros((mesh.node_count, 3))
    stress = np.zeros((mesh.node_count, 6))
    forces = np.zeros((mesh.node_count, 3))
    disp[order(blocks["DISP"][0])] = blocks["DISP"][1][:, :3]
    stress[order(blocks["STRESS"][0])] = blocks["STRESS"][1][:, :6]
    forces[order(blocks["FORC"][0])] = blocks["FORC"][1][:, :3]
    vm = von_mises(stress)

    exclude = spec["evaluation"]["exclude_near_supports_in"]
    keep = np.ones(mesh.node_count, dtype=bool)
    for axis, plane in _support_planes(mesh, supports):
        keep &= np.abs(mesh.coords[:, axis] - plane) >= exclude
    if not keep.any():
        raise PipelineError("The support exclusion distance covers the whole part; lower evaluation.exclude_near_supports_in.")
    eval_index = int(np.argmax(np.where(keep, vm, -1.0)))
    peak_index = int(np.argmax(vm))
    support_nodes = np.unique(np.concatenate([mesh.faces[face_key(s["face"])].node_ids for s in supports]))
    # CalculiX reports reactions net of any load applied on a held node (a body load reaches the support faces too), so
    # those loads are added back: the supports carry them directly.
    held_loads = [nodal_loads[int(n)] for n in support_nodes if int(n) in nodal_loads]
    reaction = forces[order(support_nodes)].sum(axis=0) - (np.sum(held_loads, axis=0) if held_loads else 0.0)

    return {
        "mesh": mesh,
        "too_big": False,
        "level_dir": level_dir,
        "frd": frd_path,
        "disp": disp,
        "stress": stress,
        "vm": vm,
        "eval_index": eval_index,
        "peak_index": peak_index,
        "summary": {
            "level": level,
            "target_size_in": size,
            "nodes": mesh.node_count,
            "elements": mesh.element_count,
            "quality": mesh.quality,
            "peak_von_mises_evaluated_psi": float(vm[eval_index]),
            "peak_location_in": [float(c) for c in mesh.coords[eval_index]],
            "peak_von_mises_including_support_zone_psi": float(vm[peak_index]),
            "max_displacement_in": float(np.max(np.linalg.norm(disp, axis=1))),
            "reaction_lbf": [float(r) for r in reaction],
            "solve_seconds": time.monotonic() - started,
        },
    }


def run_fea(raw_spec: dict, runs_dir: Path, inputs_dir: Path | None = None, report_date: str | None = None) -> dict:
    spec = load_spec(raw_spec)
    geometry = spec["geometry"]
    template = geometry.get("template") if geometry["source"] == "template" else None
    defaults = template_defaults(template, geometry["params"]) if template else None

    for number, load in enumerate(spec["loads"], start=1):
        if not any(load["total_lbf"]):
            raise PipelineError(f"Load {number} has zero force; give it a force or leave it out.")

    assumptions: list[str] = []
    supports = defaults["supports"] if spec["supports"] == "template_default" else spec["supports"]
    for support in supports:
        if support.get("assumed"):
            assumptions.append(
                f"Supports were not given. The part is assumed fixed (all three translations held) on its "
                f"{support['face']['axis']} {support['face']['side']} face, from the {template or 'fixed'} support template."
            )
    if spec["supports"] == "template_default":
        spec["supports"] = supports

    material = lookup_material(spec["material"], spec["temperature_f"])
    if defaults:
        spec["mesh"].setdefault("initial_size_in", defaults["initial_size_in"])
        spec["evaluation"].setdefault("exclude_near_supports_in", defaults["exclude_near_supports_in"])
        if "hand_check" not in spec:
            check, reason = hand_check_for(template, geometry["params"], spec["loads"], supports)
            if check:
                spec["hand_check"] = check
            else:
                assumptions.append(f"No hand check was run: {reason}.")

    versions = {"pipeline": PIPELINE_VERSION, "gmsh": gmsh_version(), "solver": ccx_version()}
    identity = canonical_json(spec) + canonical_json(versions) + _geometry_digest(geometry, inputs_dir)
    run_id = hashlib.sha256(identity.encode()).hexdigest()[:16]
    run_dir = Path(runs_dir) / run_id
    if run_dir.exists():
        shutil.rmtree(run_dir)
    run_dir.mkdir(parents=True)
    started_at = time.time()

    step = _resolve_step(spec, run_dir, inputs_dir)
    faces = [s["face"] for s in supports] + [load["face"] for load in spec["loads"] if "face" in load]
    if "hand_check" in spec and "tip_deflection" in spec["hand_check"]:
        faces.append({"axis": spec["hand_check"]["beam_axis"], "side": "max"})

    if "initial_size_in" not in spec["mesh"] or "exclude_near_supports_in" not in spec["evaluation"]:
        probe = mesh_step(step, 1e9, faces)
        smallest = float(min(np.subtract(probe.bbox[3:], probe.bbox[:3])))
        spec["mesh"].setdefault("initial_size_in", smallest / 2)
        spec["evaluation"].setdefault("exclude_near_supports_in", smallest)
        assumptions.append(f"Mesh start size and support exclusion were not given, so they were set from the part's smallest overall dimension ({smallest:.4g} in).")
    assumptions.append(
        f"Fixed supports make stress singular along their edges, so peaks within "
        f"{spec['evaluation']['exclude_near_supports_in']:.4g} in of a support face are reported but not used for margins "
        "or convergence (Saint-Venant)."
    )
    assumptions.append(f"Material: {material.name}, {material.basis} values, {material.temperature_basis}.")
    if any(load["type"] == "distributed" for load in spec["loads"]):
        assumptions.append(
            "A distributed load is applied as a uniform body load through the whole part, which on a straight bar is the same "
            "as a uniform load per inch along its length."
        )

    mesh_cfg = spec["mesh"]
    levels, history, converged, current = [], [], False, None
    for level in range(1, mesh_cfg["max_levels"] + 1):
        size = mesh_cfg["initial_size_in"] / mesh_cfg["refinement_ratio"] ** (level - 1)
        result = _solve_level(level, size, spec, step, run_dir, material, supports, faces)
        if result["too_big"]:
            history.append({"level": level, "target_size_in": size, "nodes": result["mesh"].node_count, "skipped": "over max_nodes"})
            break
        summary = result["summary"]
        if summary["peak_von_mises_evaluated_psi"] <= 0 or summary["max_displacement_in"] <= 0:
            raise PipelineError(
                "The loads produce no stress or displacement in the part (they cancel out or act only on the supports), "
                "so there is nothing to check."
            )
        if current is not None:
            prev = current["summary"]
            summary["stress_change"] = abs(summary["peak_von_mises_evaluated_psi"] / prev["peak_von_mises_evaluated_psi"] - 1)
            summary["displacement_change"] = abs(summary["max_displacement_in"] / prev["max_displacement_in"] - 1)
            converged = (
                level >= MIN_LEVELS
                and summary["stress_change"] < mesh_cfg["tolerance"]
                and summary["displacement_change"] < mesh_cfg["tolerance"]
            )
        levels.append(summary)
        history.append({k: v for k, v in summary.items() if k != "solve_seconds"})
        if current is not None and current["level_dir"] != result["level_dir"]:
            for leftover in current["level_dir"].glob(f"{JOB}.*"):
                if leftover.suffix in (".frd", ".inp", ".dat", ".cvg", ".sta", ".12d"):
                    leftover.unlink()
        current = result
        if converged:
            break
    if current is None:
        raise PipelineError("Even the first mesh was over max_nodes; raise mesh.max_nodes or mesh.initial_size_in.")

    final = current["summary"]
    total_load = np.sum([load["total_lbf"] for load in spec["loads"]], axis=0)
    mesh: MeshResult = current["mesh"]
    scale = float(np.linalg.norm(np.subtract(mesh.bbox[3:], mesh.bbox[:3])))

    checks = []
    if "hand_check" in spec:
        check = spec["hand_check"]
        checks.append(beam_bending_check(check, total_load, mesh.coords, current["stress"], scale))
        if "tip_deflection" in check:
            load_face_nodes = mesh.faces[face_key({"axis": check["beam_axis"], "side": "max"})].node_ids
            index = {int(n): i for i, n in enumerate(mesh.node_ids)}
            face_disp = current["disp"][[index[int(n)] for n in load_face_nodes]]
            checks.append(tip_deflection_check(check, total_load, material.as_dict(), face_disp))

    equilibrium_error = float(np.linalg.norm(np.asarray(final["reaction_lbf"]) + total_load) / max(np.linalg.norm(total_load), 1e-12))

    sigma = final["peak_von_mises_evaluated_psi"]
    governing = {"psi": sigma, "source": "peak von Mises outside the support zone", "location_in": final["peak_location_in"]}
    bending = next((c for c in checks if c["check"] == "bending stress at station"), None)
    # The statics scaling puts the fixed root at x = 0, which only the straight-cantilever templates guarantee; a STEP part
    # keeps the peak outside the support zone.
    if bending and "tip_deflection" in spec.get("hand_check", {}) and spec["geometry"]["source"] == "template":
        check = spec["hand_check"]
        force = abs(float(total_load[AXES[check["load_axis"]]]))
        ratio = root_moment(check, force) / station_moment(check, force, check["station"])
        root = bending["fea"] * ratio
        governing["root_nominal_psi"] = root
        assumptions.append(
            f"The fixed root carries the largest bending moment, but its FEA stress is singular, so margins use the larger of "
            f"the peak outside the support zone ({sigma:,.0f} psi) and the nominal bending stress at the root ({root:,.0f} psi: "
            f"the FEA bending stress at x = {check['station']:.4g} in, {bending['fea']:,.0f} psi, times M_root / M_station = "
            f"{ratio:.4g} from statics)."
        )
        if root > sigma:
            fiber = AXES[check["fiber"]["axis"]]
            location = [float(mesh.bbox[0]), *[float((mesh.bbox[a] + mesh.bbox[a + 3]) / 2) for a in (1, 2)]]
            location[fiber] = float(check["fiber"]["value"])
            governing = {**governing, "psi": root, "source": "nominal bending stress at the fixed root (FEA at the station, scaled by statics)",
                         "location_in": location}
    sigma = governing["psi"]
    fos = spec["factor_of_safety_ultimate"]
    if spec["load_level"] == "limit":
        yield_ms = material.fty_psi / sigma - 1
        ult_ms = material.ftu_psi / (sigma * fos) - 1
        yield_formula, ult_formula = "MS = Fty / sigma_vm - 1 (limit load)", f"MS = Ftu / ({fos} sigma_vm) - 1 (ultimate = {fos} x limit)"
    else:
        yield_ms = material.fty_psi / (sigma / fos) - 1
        ult_ms = material.ftu_psi / sigma - 1
        yield_formula, ult_formula = f"MS = Fty / (sigma_vm / {fos}) - 1 (limit = ultimate / {fos})", "MS = Ftu / sigma_vm - 1 (ultimate load)"
    margins = [
        {"check": "yield", "allowable_psi": material.fty_psi, "applied_psi": sigma, "formula": yield_formula,
         "margin": yield_ms, "status": _classify(yield_ms)},
        {"check": "ultimate", "allowable_psi": material.ftu_psi, "applied_psi": sigma, "formula": ult_formula,
         "margin": ult_ms, "status": _classify(ult_ms)},
    ]

    problems = []
    if not converged:
        problems.append("the mesh did not converge within the allowed levels")
    problems += [f"the {c['check']} hand check is off by {c['difference']:+.1%}" for c in checks if c["status"] == "FAIL"]
    if equilibrium_error > 1e-3:
        problems.append(f"support reactions don't balance the applied load ({equilibrium_error:.2%} off)")
    if problems:
        verdict = "NOT VALID: " + "; ".join(problems) + ". Do not use these margins."
    else:
        worst = min(margins, key=lambda m: m["margin"])
        verdict = f"{worst['status']}: lowest margin {worst['margin']:+.2f} ({worst['check']})."

    meshio.write(
        current["level_dir"] / "results.vtu",
        meshio.Mesh(mesh.coords, [("tetra10", np.searchsorted(mesh.node_ids, mesh.elements))],
                    point_data={"displacement_in": current["disp"], "von_mises_psi": current["vm"]}),
    )

    results = _round_tree({
        "run_id": run_id,
        "name": spec["name"],
        "versions": versions,
        "job_spec": spec,
        "material": material.as_dict(),
        "assumptions": assumptions,
        "convergence": {"converged": converged, "tolerance": mesh_cfg["tolerance"], "levels": history},
        "final_level": {k: v for k, v in final.items() if k != "solve_seconds"},
        "applied_load_lbf": [float(v) for v in total_load],
        "equilibrium_error": equilibrium_error,
        "hand_checks": checks,
        "governing_stress": governing,
        "margins": margins,
        "verdict": verdict,
        "valid": not problems,
    })
    report = render_report(results, report_date or date.today().isoformat())
    field = surface_field(mesh, current["vm"], current["disp"], current["eval_index"], current["peak_index"], supports,
                          results["governing_stress"])

    (run_dir / "job_spec.json").write_text(json.dumps(spec, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (run_dir / "results.json").write_text(json.dumps(results, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (run_dir / "report.md").write_text(report, encoding="utf-8")
    (run_dir / "audit.json").write_text(json.dumps({
        "run_id": run_id,
        "started_at_unix": started_at,
        "finished_at_unix": time.time(),
        "versions": versions,
        "python": platform.python_version(),
        "host": platform.platform(),
        "level_solve_seconds": [round(level["solve_seconds"], 2) for level in levels],
        "results_sha256": hashlib.sha256((run_dir / "results.json").read_bytes()).hexdigest(),
    }, indent=2) + "\n", encoding="utf-8")
    return {"results": results, "report_markdown": report, "run_dir": str(run_dir), "field": field}
