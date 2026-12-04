"""
SAF-529 phase 1 checks: materials, spec validation, mesh node order, the cantilever benchmark against hand calcs,
repeatability, and the plain STEP input path. Run with: python3 -m unittest discover -s tests (from the fea folder).
"""
from __future__ import annotations

import base64
import copy
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from stress_fea.materials import MaterialDataError, lookup_material
from stress_fea.mesh import mesh_step
from stress_fea.pipeline import PipelineError, _geometry_digest, run_fea
from stress_fea.spec import SpecError, load_spec
from stress_fea.templates import build_template_step, hand_check_for

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
BENCHMARK = json.loads((EXAMPLES / "cantilever_benchmark.json").read_text())


class MaterialTests(unittest.TestCase):
    def test_room_temperature_lookup_by_alias(self):
        m = lookup_material("Al 7075-T6", 75)
        self.assertEqual((m.fty_psi, m.ftu_psi, m.e_psi, m.nu), (65000.0, 76000.0, 10.4e6, 0.33))

    def test_unknown_material_and_temperature_without_data_stop_the_run(self):
        with self.assertRaises(MaterialDataError):
            lookup_material("unobtainium", 70)
        with self.assertRaisesRegex(MaterialDataError, "does not extrapolate"):
            lookup_material("7075-T6", 300)


class SpecTests(unittest.TestCase):
    def test_benchmark_spec_is_valid_and_gets_defaults(self):
        spec = load_spec(BENCHMARK)
        self.assertEqual(spec["mesh"]["tolerance"], 0.02)
        self.assertFalse(spec["supports"][0]["assumed"])

    def test_bad_specs_are_rejected(self):
        bad = copy.deepcopy(BENCHMARK)
        del bad["loads"]
        with self.assertRaises(SpecError):
            load_spec(bad)
        sneaky = copy.deepcopy(BENCHMARK)
        sneaky["geometry"] = {"source": "step", "step_file": "../../etc/passwd.step"}
        with self.assertRaises(SpecError):
            load_spec(sneaky)
        defaults_on_step = copy.deepcopy(BENCHMARK)
        defaults_on_step["geometry"] = {"source": "step", "step_file": "part.step"}
        defaults_on_step["supports"] = "template_default"
        with self.assertRaises(SpecError):
            load_spec(defaults_on_step)


class GuardTests(unittest.TestCase):
    def test_zero_force_is_rejected_before_anything_runs(self):
        spec = copy.deepcopy(BENCHMARK)
        spec["loads"][0]["total_lbf"] = [0, 0, 0]
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(PipelineError, "zero force"):
                run_fea(spec, Path(tmp) / "runs")
            self.assertFalse((Path(tmp) / "runs").exists())

    def test_cantilever_hand_check_only_with_matching_supports(self):
        params = BENCHMARK["geometry"]["params"]
        loads = BENCHMARK["loads"]
        root = [{"type": "fixed", "face": {"axis": "x", "side": "min"}}]
        check, _ = hand_check_for("cantilever_beam", params, loads, root)
        self.assertIsNotNone(check)
        bottom = [{"type": "fixed", "face": {"axis": "z", "side": "min"}}]
        check, reason = hand_check_for("cantilever_beam", params, loads, bottom)
        self.assertIsNone(check)
        self.assertIn("supports differ", reason)
        both = root + [{"type": "fixed", "face": {"axis": "x", "side": "max"}}]
        self.assertIsNone(hand_check_for("cantilever_beam", params, loads, both)[0])

    def test_run_identity_follows_step_file_contents(self):
        geometry = {"source": "step", "step_file": "part.step"}
        with tempfile.TemporaryDirectory() as tmp:
            inputs = Path(tmp)
            (inputs / "part.step").write_bytes(b"ISO-10303-21; rev A")
            first = _geometry_digest(geometry, inputs)
            (inputs / "part.step").write_bytes(b"ISO-10303-21; rev B")
            self.assertNotEqual(first, _geometry_digest(geometry, inputs))
        self.assertEqual(_geometry_digest({"source": "template", "template": "cantilever_beam"}, None), "")


class MeshTests(unittest.TestCase):
    def test_tet10_midside_nodes_are_in_calculix_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            step = Path(tmp) / "beam.step"
            build_template_step("cantilever_beam", {"length_in": 4, "width_in": 1, "height_in": 1}, step)
            mesh = mesh_step(step, 0.5, [{"axis": "x", "side": "min"}])
        xyz = dict(zip(mesh.node_ids.tolist(), mesh.coords))
        edges = [(0, 1), (1, 2), (2, 0), (0, 3), (1, 3), (2, 3)]  # C3D10 nodes 5-10
        for element in mesh.elements[:200]:
            p = [xyz[int(n)] for n in element]
            for mid, (a, b) in zip(range(4, 10), edges):
                np.testing.assert_allclose(p[mid], (p[a] + p[b]) / 2, atol=1e-9)
        self.assertAlmostEqual(mesh.bbox[3], 4.0, places=5)  # STEP written in mm, read back in inches


class CantileverBenchmarkTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.first = run_fea(BENCHMARK, Path(cls.tmp.name) / "a")
        cls.second = run_fea(BENCHMARK, Path(cls.tmp.name) / "b")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_converges_and_matches_hand_calcs(self):
        r = self.first["results"]
        self.assertTrue(r["valid"], r["verdict"])
        self.assertTrue(r["convergence"]["converged"])
        self.assertEqual({c["check"]: c["status"] for c in r["hand_checks"]},
                         {"bending stress at station": "PASS", "tip deflection": "PASS"})
        self.assertLess(r["equilibrium_error"], 1e-4)
        # Peak used for margins sits 1 in from the root: M c / I = 500 * 9 * 0.5 / (1/12) = 27,000 psi.
        self.assertAlmostEqual(r["final_level"]["peak_von_mises_evaluated_psi"] / 27000.0, 1.0, delta=0.03)

    def test_same_spec_gives_identical_results(self):
        a = (Path(self.first["run_dir"]) / "results.json").read_bytes()
        b = (Path(self.second["run_dir"]) / "results.json").read_bytes()
        self.assertEqual(a, b)
        self.assertEqual(self.first["report_markdown"], self.second["report_markdown"])

    def test_report_states_margins_and_cross_check(self):
        report = self.first["report_markdown"]
        for heading in ("## Assumptions", "## Mesh convergence", "## Hand-calc cross-check", "## Margins of safety"):
            self.assertIn(heading, report)


class StepInputTests(unittest.TestCase):
    def test_plain_step_input_matches_template_run(self):
        params = BENCHMARK["geometry"]["params"]
        with tempfile.TemporaryDirectory() as tmp:
            step = Path(tmp) / "beam.step"
            build_template_step("cantilever_beam", params, step)
            spec = copy.deepcopy(BENCHMARK)
            spec["geometry"] = {"source": "step", "step_base64": base64.b64encode(step.read_bytes()).decode()}
            spec["mesh"] = {"initial_size_in": 0.5}
            spec["evaluation"] = {"exclude_near_supports_in": 1.0}
            spec["hand_check"], _ = hand_check_for("cantilever_beam", params, spec["loads"])
            r = run_fea(spec, Path(tmp) / "runs")["results"]
        self.assertTrue(r["valid"], r["verdict"])
        bending = r["hand_checks"][0]
        self.assertEqual(bending["status"], "PASS")


if __name__ == "__main__":
    unittest.main()
