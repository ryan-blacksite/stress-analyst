"""
Purpose: validate a job spec against job_spec.schema.json and fill in defaults, so the rest of the pipeline sees one shape.
Owns: load_spec(raw) -> normalized spec dict; SpecError.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

import jsonschema
from jsonschema.exceptions import best_match

SCHEMA = json.loads(Path(__file__).with_name("job_spec.schema.json").read_text(encoding="utf-8"))
_VALIDATOR = jsonschema.Draft202012Validator(SCHEMA)

MESH_DEFAULTS = {"refinement_ratio": 1.5, "max_levels": 5, "tolerance": 0.02, "max_nodes": 400000}


class SpecError(ValueError):
    """The job spec doesn't match the schema."""


def load_spec(raw: dict) -> dict:
    errors = sorted(_VALIDATOR.iter_errors(raw), key=lambda e: list(e.absolute_path))
    if errors:
        lines = [_describe(e) for e in errors[:10]]
        raise SpecError("The job spec is not valid:\n" + "\n".join(lines))
    spec = copy.deepcopy(raw)
    spec.setdefault("units", "in-lbf-psi-F")
    spec.setdefault("load_level", "limit")
    spec.setdefault("factor_of_safety_ultimate", 1.5)
    spec["mesh"] = {**MESH_DEFAULTS, **spec.get("mesh", {})}
    spec.setdefault("evaluation", {})
    if isinstance(spec["supports"], list):
        spec["supports"] = [{"assumed": False, **support} for support in spec["supports"]]
    if spec["supports"] == "template_default" and spec["geometry"]["source"] != "template":
        raise SpecError("supports: 'template_default' only works with template geometry; a STEP part needs its supports listed.")
    return spec


def _describe(error: jsonschema.ValidationError) -> str:
    """One line per error; for a "matches none of the choices" error, the closest choice's own problem, which says what to fix."""
    if error.context:
        error = best_match(error.context)
    return f"{'/'.join(str(p) for p in error.absolute_path) or '(top level)'}: {error.message}"


def canonical_json(value: dict) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))
