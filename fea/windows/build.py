"""
Purpose: build StressAnalystSolver.exe, the one-file Windows program that runs the FEA pipeline on the user's own PC.
Owns: finding CalculiX (ccx.exe) and the gmsh DLL in the build environment, copying the DLLs they need, and running
  PyInstaller in one-file mode.
Notes: run on Windows inside the conda environment from environment.yml (CI: .github/workflows/local-solver.yml).
  Output: fea/windows/dist/StressAnalystSolver.exe. DLLs that live in the Windows system folders are left to Windows.
  The built Stress Analyst page (dist/ at the repo root, from `npm run build`) goes in as a "web" folder, so the program
  serves the page itself; the build stops if it is missing.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pefile

HERE = Path(__file__).resolve().parent
FEA = HERE.parent
WEB = FEA.parent / "dist"
STAGE = HERE / "stage"
PREFIX = Path(sys.prefix)
SEARCH_DIRS = [PREFIX / "Library" / "bin", PREFIX / "Library" / "mingw-w64" / "bin", PREFIX / "bin", PREFIX, PREFIX / "DLLs"]

# Conda ships UCRT/VC runtime files next to mingw binaries; copying them beside ccx.exe makes the loader
# pick those copies (app directory wins) instead of System32, and ccx won't start.
SYSTEM_DLL_PREFIXES = ("api-ms-win-", "ext-ms-win-")
SYSTEM_DLL_NAMES = frozenset(
    {
        "ucrtbase.dll",
        "vcruntime140.dll",
        "vcruntime140_1.dll",
        "msvcp140.dll",
        "msvcp140_1.dll",
        "msvcp140_2.dll",
        "concrt140.dll",
    }
)


def bundles_with_exe(dll_name: str) -> bool:
    lower = dll_name.lower()
    return not (lower.startswith(SYSTEM_DLL_PREFIXES) or lower in SYSTEM_DLL_NAMES)


def find_one(patterns: list[str]) -> Path:
    for pattern in patterns:
        for root in [*SEARCH_DIRS, PREFIX / "Lib"]:
            hits = sorted(root.glob(pattern)) if root.exists() else []
            if hits:
                return hits[0]
    for pattern in patterns:
        hits = sorted(PREFIX.rglob(pattern))
        if hits:
            return hits[0]
    raise SystemExit(f"Not found in {PREFIX}: {patterns}")


def _import_dll_names(pe: pefile.PE) -> list[str]:
    names: list[str] = []
    for entry in getattr(pe, "DIRECTORY_ENTRY_IMPORT", []):
        names.append(entry.dll.decode("ascii", "replace"))
    for entry in getattr(pe, "DIRECTORY_ENTRY_DELAY_IMPORT", []):
        names.append(entry.dll.decode("ascii", "replace"))
    return names


def dll_closure(binary: Path) -> list[Path]:
    """Every DLL the binary loads that ships in the build environment (not with Windows), found recursively."""
    found: dict[str, Path] = {}
    queue = [binary]
    while queue:
        current = queue.pop()
        pe = pefile.PE(str(current), fast_load=True)
        pe.parse_data_directories(
            directories=[
                pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"],
                pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT"],
            ]
        )
        for name in _import_dll_names(pe):
            key = name.lower()
            if key in found or not bundles_with_exe(name):
                continue
            for folder in [current.parent, *SEARCH_DIRS]:
                candidate = folder / name
                if candidate.exists():
                    found[key] = candidate
                    queue.append(candidate)
                    break
        pe.close()
    return sorted(found.values())


def main() -> int:
    if not (WEB / "index.html").is_file():
        print(f"The built page is missing ({WEB / 'index.html'}). Run `npm run build` at the repo root first.")
        return 1
    if STAGE.exists():
        shutil.rmtree(STAGE)
    (STAGE / "ccx").mkdir(parents=True)

    ccx = find_one(["ccx.exe", "ccx_*.exe", "ccx*.exe"])
    shutil.copy2(ccx, STAGE / "ccx" / "ccx.exe")
    ccx_dlls = dll_closure(ccx)
    for dll in ccx_dlls:
        shutil.copy2(dll, STAGE / "ccx" / dll.name)
    print(f"CalculiX: {ccx} with {len(ccx_dlls)} DLLs: {', '.join(d.name for d in ccx_dlls)}")

    gmsh_dll = find_one(["gmsh-*.dll"])
    gmsh_dlls = [gmsh_dll, *[d for d in dll_closure(gmsh_dll) if d != gmsh_dll]]
    print(f"gmsh: {gmsh_dll} with {len(gmsh_dlls) - 1} extra DLLs")

    # Run the staged copy with only Windows on PATH, so a DLL missing from the closure fails here, not on Ryan's PC.
    system32 = str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32")
    smoke = subprocess.run([str(STAGE / "ccx" / "ccx.exe"), "-v"], capture_output=True, text=True, timeout=60,
                           env={**os.environ, "PATH": system32})
    print(f"Staged ccx says: {(smoke.stdout + smoke.stderr).strip()[:200]}")
    if "Version" not in smoke.stdout + smoke.stderr:
        print(f"The staged CalculiX did not run (exit code {smoke.returncode}); a DLL is probably missing.")
        return 1

    sep = ";"
    args = [
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", "--console",
        "--name", "StressAnalystSolver",
        "--distpath", str(HERE / "dist"), "--workpath", str(HERE / "build"), "--specpath", str(HERE / "build"),
        "--paths", str(FEA),
        "--hidden-import", "stress_fea.server", "--hidden-import", "gmsh",
        "--collect-data", "jsonschema_specifications",
        "--add-data", f"{FEA / 'stress_fea' / 'job_spec.schema.json'}{sep}stress_fea",
        "--add-data", f"{FEA / 'stress_fea' / 'materials.json'}{sep}stress_fea",
        "--add-binary", f"{STAGE / 'ccx'}{sep}ccx",
        "--add-data", f"{WEB}{sep}web",
    ]
    for dll in gmsh_dlls:
        args += ["--add-binary", f"{dll}{sep}."]
    args.append(str(HERE / "launcher.py"))
    subprocess.run(args, check=True)
    print(f"Built {HERE / 'dist' / 'StressAnalystSolver.exe'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
