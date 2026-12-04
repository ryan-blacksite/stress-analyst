"""
Purpose: the hand-calc cross-check that every FEA run is held against (beam bending at a station, cantilever tip deflection).
Owns: beam_bending_check(...) and tip_deflection_check(...), each returning the hand value, the FEA value and the difference.
Notes: the station moment comes from statics, M = |P| * (x_load - x_station), so it holds whatever the support stiffness.
  The FEA stress at the station is a straight-line fit of the bending stress along the extreme fiber over a band around the
  station, which removes the scatter of single nodes. Tip deflection is Timoshenko: P L^3 / (3 E I) + P L / (k G A).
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


def beam_bending_check(check: dict, total_load: np.ndarray, coords: np.ndarray, stress: np.ndarray, scale: float) -> dict:
    beam, load_axis, fiber_axis = AXES[check["beam_axis"]], AXES[check["load_axis"]], AXES[check["fiber"]["axis"]]
    force = abs(float(total_load[load_axis]))
    arm = check["load_station"] - check["station"]
    hand = force * arm * check["c_in"] / check["I_in4"]

    band = check.get("fiber_band") or [check["station"] - 0.1 * abs(arm), check["station"] + 0.1 * abs(arm)]
    on_fiber = np.abs(coords[:, fiber_axis] - check["fiber"]["value"]) < 1e-6 * scale
    in_band = (coords[:, beam] >= band[0]) & (coords[:, beam] <= band[1])
    picked = on_fiber & in_band
    if picked.sum() < 6:
        raise ValueError(f"Only {int(picked.sum())} mesh nodes sit on the hand-check fiber near the station; need at least 6.")
    axial = stress[picked, beam]
    slope, intercept = np.polyfit(coords[picked, beam], axial, 1)
    fea = abs(float(slope * check["station"] + intercept))
    return _result(
        "bending stress at station",
        hand,
        fea,
        STRESS_TOLERANCE,
        "sigma = M c / I, M = |P| (x_load - x_station)",
        {"P_lbf": force, "x_load_in": check["load_station"], "x_station_in": check["station"], "c_in": check["c_in"],
         "I_in4": check["I_in4"], "fiber_nodes_fitted": int(picked.sum())},
    )


def tip_deflection_check(check: dict, total_load: np.ndarray, material: dict, face_displacement: np.ndarray) -> dict:
    tip = check["tip_deflection"]
    load_axis = AXES[check["load_axis"]]
    force = abs(float(total_load[load_axis]))
    e, nu = material["e_psi"], material["nu"]
    g = e / (2 * (1 + nu))
    length, area, k = tip["length_in"], tip["area_in2"], tip.get("shear_coefficient", 5 / 6)
    hand = force * length**3 / (3 * e * check["I_in4"]) + force * length / (k * g * area)
    fea = abs(float(np.mean(face_displacement[:, load_axis])))
    return _result(
        "tip deflection",
        hand,
        fea,
        DEFLECTION_TOLERANCE,
        "delta = P L^3 / (3 E I) + P L / (k G A), G = E / (2 (1 + nu))",
        {"P_lbf": force, "L_in": length, "E_psi": e, "G_psi": g, "I_in4": check["I_in4"], "A_in2": area, "k": k},
    )
