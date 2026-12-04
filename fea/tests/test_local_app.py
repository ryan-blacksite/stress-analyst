"""Port conflict detection for the local solver executable."""
from __future__ import annotations

import unittest
from unittest.mock import patch

from stress_fea import LOCAL_SERVICE_NAME
from stress_fea.local_app import _port_status


class PortStatusTests(unittest.TestCase):
    @patch("stress_fea.local_app._health_on_port", return_value=None)
    @patch("stress_fea.local_app._port_in_use", return_value=False)
    def test_free_port(self, _port_in_use, _health) -> None:
        self.assertEqual(_port_status(18765, LOCAL_SERVICE_NAME), "free")

    @patch(
        "stress_fea.local_app._health_on_port",
        return_value={"ok": True, "service": LOCAL_SERVICE_NAME, "version": "0.1.0"},
    )
    @patch("stress_fea.local_app._port_in_use", return_value=True)
    def test_solver_already_listening(self, _port_in_use, _health) -> None:
        self.assertEqual(_port_status(18765, LOCAL_SERVICE_NAME), "solver")

    @patch(
        "stress_fea.local_app._health_on_port",
        return_value={"ok": True, "roots": ["C:\\"], "read_only": True},
    )
    @patch("stress_fea.local_app._port_in_use", return_value=True)
    def test_other_program_on_port(self, _port_in_use, _health) -> None:
        self.assertEqual(_port_status(18765, LOCAL_SERVICE_NAME), "other")


if __name__ == "__main__":
    unittest.main()