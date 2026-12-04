"""Port conflict detection for the local solver executable."""
from __future__ import annotations

import unittest
from unittest.mock import patch

from stress_fea import LOCAL_SERVICE_NAME
from stress_fea.local_app import _port_status, main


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


class AlreadyRunningTests(unittest.TestCase):
    @patch("stress_fea.local_app._open_page")
    @patch("stress_fea.local_app._serves_page", return_value=False)
    @patch("stress_fea.local_app._port_status", return_value="solver")
    def test_older_solver_is_not_reused(self, _status, _serves, open_page) -> None:
        self.assertEqual(main(), 1)
        open_page.assert_not_called()

    @patch("stress_fea.local_app._open_page")
    @patch("stress_fea.local_app._serves_page", return_value=True)
    @patch("stress_fea.local_app._port_status", return_value="solver")
    def test_current_solver_just_opens_the_page(self, _status, _serves, open_page) -> None:
        self.assertEqual(main(), 0)
        open_page.assert_called_once_with("http://127.0.0.1:18765/")


if __name__ == "__main__":
    unittest.main()