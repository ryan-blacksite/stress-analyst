"""Entry point PyInstaller builds into StressAnalystSolver.exe (the package can't be the entry script itself)."""
import sys

from stress_fea.local_app import main

if __name__ == "__main__":
    sys.exit(main())
