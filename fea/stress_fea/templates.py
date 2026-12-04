"""
Purpose: the fixed list of parametric part templates (cantilever_beam, round_bar, l_bracket).
Owns: build_template_step() writes the part as a STEP file from fixed, scripted geometry (gmsh's OpenCASCADE kernel, no
  LLM-written code); template_defaults() gives each template's default supports, mesh size, support exclusion distance and
  beam-bending hand check.
Notes: geometry is built in inches with OpenCASCADE's unit set to inches, so the STEP file is written in correctly converted
  millimetres. The unit must be set on every call: OpenCASCADE keeps it as process-wide state that gmsh.finalize() doesn't reset.
  Coordinates (inches): x runs along the beam or arm, y is the width, z is up. Supports sit on the x-min face, loads on x-max.
  The round bar is a solid cylinder along x whose bounding box starts at the origin (axis at y = z = d/2), like the box beam.
  A beam template takes either one force on its x-max face (a tip load) or one distributed load along its length.
"""
from __future__ import annotations

from pathlib import Path

import gmsh

from ._quiet import quiet_stdout

TEMPLATE_PARAMS = {
    "cantilever_beam": {"length_in", "width_in", "height_in"},
    "round_bar": {"length_in", "diameter_in"},
    "l_bracket": {"arm_length_in", "leg_height_in", "width_in", "thickness_in", "fillet_radius_in"},
}


class TemplateError(ValueError):
    """Template parameters are missing or don't describe a buildable part."""


def check_params(template: str, params: dict) -> dict:
    expected = TEMPLATE_PARAMS[template]
    missing = sorted(expected - set(params))
    extra = sorted(set(params) - expected)
    if missing or extra:
        raise TemplateError(
            f"Template {template} needs exactly {', '.join(sorted(expected))}"
            + (f"; missing {', '.join(missing)}" if missing else "")
            + (f"; unknown {', '.join(extra)}" if extra else "")
            + "."
        )
    p = {key: float(value) for key, value in params.items()}
    if template == "cantilever_beam":
        if p["length_in"] < 4 * max(p["width_in"], p["height_in"]):
            raise TemplateError("cantilever_beam needs length_in at least 4x the larger section dimension for beam theory to apply.")
    if template == "round_bar":
        if p["length_in"] < 4 * p["diameter_in"]:
            raise TemplateError("round_bar needs length_in at least 4x diameter_in for beam theory to apply.")
    if template == "l_bracket":
        t, r = p["thickness_in"], p["fillet_radius_in"]
        if p["leg_height_in"] <= 2 * t or p["arm_length_in"] <= 3 * t:
            raise TemplateError("l_bracket needs leg_height_in > 2x and arm_length_in > 3x thickness_in.")
        if r >= p["arm_length_in"] - t or r >= p["leg_height_in"] - t:
            raise TemplateError("l_bracket fillet_radius_in must fit inside both legs.")
        free_arm = p["arm_length_in"] - t - r
        if free_arm < 4 * t:
            raise TemplateError("l_bracket needs at least 4x thickness_in of straight arm past the fillet for the hand check.")
    return p


def build_template_step(template: str, params: dict, out_path: Path) -> None:
    p = check_params(template, params)
    gmsh.initialize(interruptible=False)
    try:
        gmsh.option.setNumber("General.Terminal", 0)
        gmsh.option.setString("Geometry.OCCTargetUnit", "INCH")
        gmsh.model.add(template)
        occ = gmsh.model.occ
        if template == "cantilever_beam":
            occ.addBox(0, 0, 0, p["length_in"], p["width_in"], p["height_in"])
        elif template == "round_bar":
            r = p["diameter_in"] / 2
            occ.addCylinder(0, r, r, p["length_in"], 0, 0, r)
        else:
            t, r = p["thickness_in"], p["fillet_radius_in"]
            arm = occ.addBox(0, 0, 0, p["arm_length_in"], p["width_in"], t)
            leg = occ.addBox(0, 0, 0, t, p["width_in"], p["leg_height_in"])
            fused, _ = occ.fuse([(3, arm)], [(3, leg)])
            occ.synchronize()
            corner = _inner_corner_curve(t)
            occ.fillet([tag for dim, tag in fused if dim == 3], [corner], [r])
        occ.synchronize()
        if len(gmsh.model.getEntities(3)) != 1:
            raise TemplateError(f"Template {template} did not build a single solid.")
        with quiet_stdout():
            gmsh.write(str(out_path))
    finally:
        gmsh.finalize()


def _inner_corner_curve(t: float) -> int:
    tol = 1e-6 * max(t, 1.0)
    for _, tag in gmsh.model.getEntities(1):
        x0, _, z0, x1, _, z1 = gmsh.model.getBoundingBox(1, tag)
        if abs(x0 - t) < tol and abs(x1 - t) < tol and abs(z0 - t) < tol and abs(z1 - t) < tol:
            return tag
    raise TemplateError("Could not find the inner corner edge of the l_bracket to fillet.")


def template_defaults(template: str, params: dict) -> dict:
    """Default supports, mesh start size, support exclusion and hand-check geometry for a template."""
    p = check_params(template, params)
    if template == "round_bar":
        length, d = p["length_in"], p["diameter_in"]
        return {
            "supports": [{"type": "fixed", "face": {"axis": "x", "side": "min"}, "assumed": True}],
            "load_face": {"axis": "x", "side": "max"},
            "initial_size_in": d / 3,
            "exclude_near_supports_in": d,
            "beam": {
                "beam_axis": "x",
                "station": length / 2,
                "load_station": length,
                "band_half_width": 0.15 * length,
                "shape": "round",
                "diameter_in": d,
                "fiber_origin": {"y": 0.0, "z": 0.0},
                "length_in": length,
                "deflection": True,
            },
        }
    if template == "cantilever_beam":
        length, width, height = p["length_in"], p["width_in"], p["height_in"]
        return {
            "supports": [{"type": "fixed", "face": {"axis": "x", "side": "min"}, "assumed": True}],
            "load_face": {"axis": "x", "side": "max"},
            "initial_size_in": min(width, height) / 2,
            "exclude_near_supports_in": max(width, height),
            "beam": {
                "beam_axis": "x",
                "station": length / 2,
                "load_station": length,
                "band_half_width": 0.15 * length,
                "section": {"y": width, "z": height},
                "fiber_origin": {"y": 0.0, "z": 0.0},
                "length_in": length,
                "deflection": True,
            },
        }
    t, r, length = p["thickness_in"], p["fillet_radius_in"], p["arm_length_in"]
    station = (t + r + length) / 2
    return {
        "supports": [{"type": "fixed", "face": {"axis": "x", "side": "min"}, "assumed": True}],
        "load_face": {"axis": "x", "side": "max"},
        "initial_size_in": t / 2,
        "exclude_near_supports_in": t,
        "beam": {
            "beam_axis": "x",
            "station": station,
            "load_station": length,
            "band_half_width": 0.25 * (length - t - r),
            "section": {"y": p["width_in"], "z": t},
            "fiber_origin": {"y": 0.0, "z": 0.0},
            "length_in": length - t,
            "deflection": False,
        },
    }


def _support_faces(supports: list[dict]) -> set[tuple[str, str]]:
    return {(s["face"]["axis"], s["face"]["side"]) for s in supports}


def hand_check_for(
    template: str, params: dict, loads: list[dict], supports: list[dict] | None = None
) -> tuple[dict | None, str | None]:
    """Builds the job spec's hand_check for a template, or explains why the loads or supports don't fit beam theory.
    supports=None means the template's own supports; any other set must match them, because the formulas assume it."""
    defaults = template_defaults(template, params)
    beam = defaults["beam"]
    if supports is not None and _support_faces(supports) != _support_faces(defaults["supports"]):
        fixed = ", ".join(f"{axis} {side}" for axis, side in sorted(_support_faces(defaults["supports"])))
        return None, f"the cantilever formulas assume the part is fixed on its {fixed} face only, and these supports differ"
    if len(loads) != 1:
        return None, "the hand check covers a single load (one tip force or one distributed load)"
    load = loads[0]
    distributed = load["type"] == "distributed"
    if not distributed and load["face"] != defaults["load_face"]:
        return None, "the hand check covers one force on the template's load face (x max) only"
    if distributed and not beam["deflection"]:
        return None, "the hand check covers a distributed load on a straight cantilever only"
    fx, fy, fz = load["total_lbf"]
    transverse = [(axis, value) for axis, value in (("y", fy), ("z", fz)) if value != 0]
    if fx != 0 or len(transverse) != 1:
        return None, "the hand check covers a single transverse load (y or z only)"
    load_axis, _ = transverse[0]
    if beam.get("shape") == "round":
        d = beam["diameter_in"]
        depth, area, inertia = d, 3.141592653589793 * d**2 / 4, 3.141592653589793 * d**4 / 64
        shear_coefficient = None  # set from Poisson's ratio when the check runs: 6 (1 + nu) / (7 + 6 nu)
    else:
        depth = beam["section"][load_axis]
        other = beam["section"]["z" if load_axis == "y" else "y"]
        area, inertia, shear_coefficient = other * depth, other * depth**3 / 12, 5 / 6
    check = {
        "kind": "beam_bending",
        "beam_axis": "x",
        "load_axis": load_axis,
        "load_kind": "distributed" if distributed else "tip",
        "station": beam["station"],
        "load_station": beam["load_station"],
        "fiber": {"axis": load_axis, "value": beam["fiber_origin"][load_axis] + depth},
        "fiber_band": [beam["station"] - beam["band_half_width"], beam["station"] + beam["band_half_width"]],
        "I_in4": inertia,
        "c_in": depth / 2,
        "section": "round" if beam.get("shape") == "round" else "rectangle",
    }
    if beam["deflection"]:
        check["tip_deflection"] = {"length_in": beam["length_in"], "area_in2": area}
        if shear_coefficient is not None:
            check["tip_deflection"]["shear_coefficient"] = shear_coefficient
    return check, None
