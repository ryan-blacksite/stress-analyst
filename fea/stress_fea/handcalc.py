"""
Purpose: the hand-calc cross-check that every FEA run is held against (beam bending at a station, cantilever tip deflection).
Owns: beam_bending_check(...) and tip_deflection_check(...), each returning the hand value, the FEA value and the difference;
  station_moment() and root_moment(), the statics both the checks and the root stress use.
Notes: the station moment comes from statics, so it holds whatever the support stiffness: M = |P| (x_load - x_station) for a
  tip force, M = W (L - x)^2 / (2 L) for a total load W spread evenly along a cantilever of length L fixed at x = 0.
  The FEA stress at the station is a fit, which removes the scatter of single nodes: along the extreme fiber over a band
  around the station for a rectangle, or over the whole cross-section in that band (bending stress linear in the distance
  from the neutral axis) for a round bar, whose curved surface has no line of nodes to fit. The fit is linear along the
  beam for a tip force and quadratic for a distributed load, matching how the moment varies.
  Tip deflection is Timoshenko: P L^3 / (3 E I) + P L / (k G A) for a tip force, W L^3 / (8 E I) + W L / (2 k G A) spread.
"""
from __future__ import annotations

import numpy as np

AXES = {"x": 0, "y": 1, "z": 2}
STRESS_TOLERANCE = 0.05
DEFLECTION_TOLERANCE = 0.03


def _result(name: str, hand: float, fea: float, tolerance: float, formula: str, inputs: dict) -> dict:
    difference = (fea - hand) / hand
    return {
        "check": name,
        "formula": formula,
        "inputs": inputs,
        "hand": hand,
        "fea": fea,
        "difference": difference,
        "tolerance": tolerance,
        "status": "PASS" if abs(difference) <= tolerance else "FAIL",
    }


def _distributed(check: dict) -> bool:
    return check.get("load_kind") == "distributed"


def station_moment(check: dict, force: float, x: float) -> float:
    """Bending moment at x from statics. A distributed load runs from the fixed end (x = 0) to load_station (the beam's end)."""
    length = check["load_station"]
    if _distributed(check):
        return force * (length - x) ** 2 / (2 * length)
    return force * (length - x)


def root_moment(check: dict, force: float) -> float:
    return station_moment(check, force, 0.0)


def _section_fit(check: dict, coords: np.ndarray, stress: np.ndarray, band: list[float], degree: int) -> tuple[float, int]:
    """Bending stress at the extreme fiber at the station, fitted over every node of the band's cross-sections:
    sigma_axial = m(x) (s - s_na) + n(x), with m and n polynomials in x of the given degree."""
    beam, fiber_axis = AXES[check["beam_axis"]], AXES[check["fiber"]["axis"]]
    picked = (coords[:, beam] >= band[0]) & (coords[:, beam] <= band[1])
    if picked.sum() < 30:
        raise ValueError(f"Only {int(picked.sum())} mesh nodes sit near the hand-check station; need at least 30.")
    x = coords[picked, beam] - check["station"]
    s = coords[picked, fiber_axis] - (check["fiber"]["value"] - check["c_in"])
    columns = [s * x**k for k in range(degree + 1)] + [x**k for k in range(degree + 1)]
    solution, *_ = np.linalg.lstsq(np.column_stack(columns), stress[picked, beam], rcond=None)
    return abs(float(solution[0] * check["c_in"])), int(picked.sum())


def beam_bending_check(check: dict, total_load: np.ndarray, coords: np.ndarray, stress: np.ndarray, scale: float) -> dict:
    beam, load_axis, fiber_axis = AXES[check["beam_axis"]], AXES[check["load_axis"]], AXES[check["fiber"]["axis"]]
    force = abs(float(total_load[load_axis]))
    arm = check["load_station"] - check["station"]
    moment = station_moment(check, force, check["station"])
    hand = moment * check["c_in"] / check["I_in4"]
    degree = 2 if _distributed(check) else 1

    band = check.get("fiber_band") or [check["station"] - 0.1 * abs(arm), check["station"] + 0.1 * abs(arm)]
    if check.get("section") == "round":
        fea, fitted = _section_fit(check, coords, stress, band, degree)
        fitted_label = "section_nodes_fitted"
    else:
        on_fiber = np.abs(coords[:, fiber_axis] - check["fiber"]["value"]) < 1e-6 * scale
        in_band = (coords[:, beam] >= band[0]) & (coords[:, beam] <= band[1])
        picked = on_fiber & in_band
        if picked.sum() < 6:
            raise ValueError(f"Only {int(picked.sum())} mesh nodes sit on the hand-check fiber near the station; need at least 6.")
        coefficients = np.polyfit(coords[picked, beam], stress[picked, beam], degree)
        fea = abs(float(np.polyval(coefficients, check["station"])))
        fitted, fitted_label = int(picked.sum()), "fiber_nodes_fitted"
    formula = (
        "sigma = M c / I, M = W (L - x_station)^2 / (2 L) (load W spread evenly along L)"
        if _distributed(check)
        else "sigma = M c / I, M = |P| (x_load - x_station)"
    )
    inputs = {"P_lbf" if not _distributed(check) else "W_lbf": force,
              "x_load_in" if not _distributed(check) else "L_in": check["load_station"],
              "x_station_in": check["station"], "M_in_lbf": moment, "c_in": check["c_in"], "I_in4": check["I_in4"],
              fitted_label: fitted}
    return _result("bending stress at station", hand, fea, STRESS_TOLERANCE, formula, inputs)


def tip_deflection_check(check: dict, total_load: np.ndarray, material: dict, face_displacement: np.ndarray) -> dict:
    tip = check["tip_deflection"]
    load_axis = AXES[check["load_axis"]]
    force = abs(float(total_load[load_axis]))
    e, nu = material["e_psi"], material["nu"]
    g = e / (2 * (1 + nu))
    default_k = 6 * (1 + nu) / (7 + 6 * nu) if check.get("section") == "round" else 5 / 6
    length, area, k = tip["length_in"], tip["area_in2"], tip.get("shear_coefficient", default_k)
    if _distributed(check):
        hand = force * length**3 / (8 * e * check["I_in4"]) + force * length / (2 * k * g * area)
        formula = "delta = W L^3 / (8 E I) + W L / (2 k G A), G = E / (2 (1 + nu))"
    else:
        hand = force * length**3 / (3 * e * check["I_in4"]) + force * length / (k * g * area)
        formula = "delta = P L^3 / (3 E I) + P L / (k G A), G = E / (2 (1 + nu))"
    fea = abs(float(np.mean(face_displacement[:, load_axis])))
    return _result(
        "tip deflection",
        hand,
        fea,
        DEFLECTION_TOLERANCE,
        formula,
        {"W_lbf" if _distributed(check) else "P_lbf": force, "L_in": length, "E_psi": e, "G_psi": g, "I_in4": check["I_in4"],
         "A_in2": area, "k": k},
    )
