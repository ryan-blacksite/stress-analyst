"""
Purpose: the margins-of-safety report, rendered from results.json by a fixed template. The LLM narrates this; it never edits it.
Owns: render_report(results, report_date) -> markdown.
Notes: the date is the day the run was made, passed in by the pipeline, so results.json stays free of it.
"""
from __future__ import annotations


def _psi(value: float) -> str:
    return f"{value:,.0f} psi"


def _pct(value: float) -> str:
    return f"{value:+.1%}"


_TEMPLATE_NAMES = {"cantilever_beam": "rectangular cantilever beam", "round_bar": "solid round cantilever bar", "l_bracket": "L-bracket"}


def describe_load(load: dict) -> str:
    total = ", ".join(f"{v:g}" for v in load["total_lbf"])
    if load["type"] == "distributed":
        return f"[{total}] lbf in total, spread evenly along the part's length (uniform body load)"
    return f"[{total}] lbf spread evenly over the {load['face']['axis']} {load['face']['side']} face"


def render_report(r: dict, report_date: str) -> str:
    spec, final, material = r["job_spec"], r["final_level"], r["material"]
    geometry = spec["geometry"]
    part = (
        f"{_TEMPLATE_NAMES.get(geometry['template'], geometry['template'])} template "
        f"({', '.join(f'{k} = {v:g}' for k, v in sorted(geometry['params'].items()))})"
        if geometry["source"] == "template"
        else "user STEP file"
    )
    lines = [
        f"# FEA report: {r['name']}",
        "",
        f"Date: {report_date}",
        "",
        f"**Verdict: {r['verdict']}**",
        "",
        "## Assumptions",
        *[f"- {a}" for a in r["assumptions"]],
        "- Linear elastic, small displacement, static. Margins compare peak von Mises stress to uniaxial allowables (ductile metal).",
        f"- Allowables are {material['basis']} values from {material['source']}, not A- or B-basis.",
        "",
        "## Setup",
        f"- Part: {part}, read from STEP, units in-lbf-psi-F.",
        f"- Material: {material['name']} at {material['temperature_f']:g} F. E = {material['e_psi']:,.0f} psi, nu = {material['nu']:g}, "
        f"Fty = {_psi(material['fty_psi'])}, Ftu = {_psi(material['ftu_psi'])}.",
        *[f"- Support: fixed on the {s['face']['axis']} {s['face']['side']} face{' (assumed)' if s.get('assumed') else ''}." for s in spec["supports"]],
        *[f"- Load: {describe_load(l)}." for l in spec["loads"]],
        f"- Load level: {spec['load_level']}, ultimate factor of safety {spec['factor_of_safety_ultimate']:g}.",
        f"- Elements: quadratic tetrahedra (C3D10). Solver: {r['versions']['solver']}; mesher: gmsh {r['versions']['gmsh']}; "
        f"pipeline {r['versions']['pipeline']}; run {r['run_id']}.",
        "",
        "## Mesh convergence",
        "| Level | Target size (in) | Nodes | Peak von Mises outside support zone (psi) | Change | Max displacement (in) | Change |",
        "|---|---|---|---|---|---|---|",
    ]
    for level in r["convergence"]["levels"]:
        if "skipped" in level:
            lines.append(f"| {level['level']} | {level['target_size_in']:.4g} | {level['nodes']:,} | skipped, over the node limit | | | |")
            continue
        lines.append(
            f"| {level['level']} | {level['target_size_in']:.4g} | {level['nodes']:,} | {level['peak_von_mises_evaluated_psi']:,.0f} | "
            f"{_pct(level['stress_change']) if 'stress_change' in level else ''} | {level['max_displacement_in']:.5g} | "
            f"{_pct(level['displacement_change']) if 'displacement_change' in level else ''} |"
        )
    conv = r["convergence"]
    lines += [
        "",
        f"{'Converged' if conv['converged'] else 'Not converged'} at a {conv['tolerance']:.0%} tolerance on both peak stress and displacement "
        "(at least three mesh levels). "
        f"Final mesh quality: minimum SICN {final['quality']['min_sicn']}, mean {final['quality']['mean_sicn']}, "
        f"{final['quality']['elements_below_0_1']} elements below 0.1.",
        "",
        "## Results (final mesh)",
        f"- Peak von Mises outside the support zone: {_psi(final['peak_von_mises_evaluated_psi'])} at "
        f"({', '.join(f'{c:.3g}' for c in final['peak_location_in'])}) in.",
        f"- Peak von Mises including the support zone (singular, not used): {_psi(final['peak_von_mises_including_support_zone_psi'])}.",
        *([f"- Nominal bending stress at the fixed root (FEA at the hand-check station, scaled by statics): "
           f"{_psi(r['governing_stress']['root_nominal_psi'])}."] if "root_nominal_psi" in r.get("governing_stress", {}) else []),
        *([f"- Stress used for margins: {_psi(r['governing_stress']['psi'])}, the {r['governing_stress']['source']}."]
          if "governing_stress" in r else []),
        f"- Max displacement: {final['max_displacement_in']:.5g} in.",
        f"- Support reactions: {[round(v, 2) for v in final['reaction_lbf']]} lbf against an applied {r['applied_load_lbf']} lbf "
        f"(equilibrium error {r['equilibrium_error']:.2e}).",
        "",
        "## Hand-calc cross-check",
    ]
    if r["hand_checks"]:
        lines += ["| Check | Hand | FEA | Difference | Tolerance | Status |", "|---|---|---|---|---|---|"]
        for c in r["hand_checks"]:
            unit = " in" if c["check"] == "tip deflection" else " psi"
            fmt = (lambda v: f"{v:.5g}{unit}") if unit == " in" else (lambda v: f"{v:,.0f}{unit}")
            lines.append(f"| {c['check']} | {fmt(c['hand'])} | {fmt(c['fea'])} | {_pct(c['difference'])} | ±{c['tolerance']:.0%} | {c['status']} |")
        lines += ["", *[f"- {c['check']}: {c['formula']}; inputs {c['inputs']}." for c in r["hand_checks"]]]
    else:
        lines.append("- None for this load case; see the assumptions.")
    lines += [
        "",
        "## Margins of safety",
        "| Check | Applied (von Mises) | Allowable | Margin | Status |",
        "|---|---|---|---|---|",
        *[f"| {m['check']} | {_psi(m['applied_psi'])} | {_psi(m['allowable_psi'])} | {m['margin']:+.3f} | {m['status']} |" for m in r["margins"]],
        "",
        *[f"- {m['check']}: {m['formula']}." for m in r["margins"]],
        "",
        "## Limitations",
        "- Phase 1 covers linear static only: no contact, plasticity, buckling, fatigue or thermal stress.",
        "- Fixed supports are idealized as rigid; real attachment stiffness changes the stress near them.",
        "- Fasteners, holes and joints are not modelled unless they are in the STEP geometry.",
        "",
    ]
    return "\n".join(lines)
