# Stress Analyst FEA pipeline (SAF-529, phase 1)

Linear-static finite element analysis with no LLM in the analysis path. The model writes a job spec and calls `run_fea`; this
pipeline does the rest and returns a margins-of-safety report. Same spec in, same `results.json` out, every time.

```
job spec -> schema check -> STEP (template or file) -> gmsh C3D10 mesh -> material from the Stress Analyst database
         -> CalculiX deck -> solve -> refine until peak stress and displacement change < 2% (at least 3 levels)
         -> hand-calc cross-check -> margins of safety -> report
```

## Run it

```bash
cd fea
python3 -m stress_fea run examples/cantilever_benchmark.json      # prints the report, run folder goes to runs/<run_id>
python3 -m unittest discover -s tests                              # benchmark, repeatability, STEP input, spec checks
docker build -t stress-fea . && docker run --rm -p 8080:8080 -e FEA_SERVICE_TOKEN=... stress-fea
```

The normal setup is the local solver below: FEA runs on the user's own PC. `FEA_SERVICE_URL` (and `FEA_SERVICE_TOKEN`) on
the Stress Analyst server is only for a self-hosted container; with it set, `run_fea` goes there instead.

## Job spec

Schema: `stress_fea/job_spec.schema.json`. Units are fixed at inches, lbf, psi and degrees F.

- `geometry`: a template from the fixed list (`cantilever_beam`, `l_bracket`) or a STEP file (`step_file` from the inputs
  folder, or `step_base64`). Templates are built by scripted gmsh/OpenCASCADE code and written to STEP first, so every run
  goes through the STEP path.
- `supports`: fixed faces picked by bounding-box side, or `"template_default"` for templates. Assumed supports are listed at
  the top of the report.
- `loads`: total force on a face, spread as a uniform traction with consistent nodal loads.
- `material` and `temperature_f`: looked up in `stress_fea/materials.json`, which matches `src/server/materialDatabase.ts`
  (a test fails if they drift). Room-temperature rows apply from 32 to 100 F. Anything else needs our own temperature rows;
  the pipeline will not extrapolate.

## What the report holds

Assumptions, setup, the mesh convergence table, peak von Mises (the zone right next to a fixed support is singular, so it is
reported but not used), reactions and equilibrium, the hand-calc cross-check (bending stress at a station from statics, and
Timoshenko tip deflection for the cantilever), yield and ultimate margins, and limitations. A run that didn't converge, failed
its hand check or doesn't balance its reactions is marked NOT VALID.

## Benchmarks

| Case | Hand calc | FEA | Difference |
|---|---|---|---|
| Cantilever 10 x 1 x 1 in, 500 lbf: bending stress at mid-span | 15,000 psi | 15,000 psi | 0.0% |
| Cantilever: tip deflection (Timoshenko) | 0.19384 in | 0.19204 in | -0.9% |
| Cantilever: peak used for margins, 1 in from the root (M c / I = 27,000 psi) | 27,000 psi | 27,013 psi | +0.05% |
| L-bracket, 100 lbf: bending stress at mid-arm | 11,600 psi | 11,602 psi | 0.0% |

Synthetic geometry only. No program geometry or loads go in here.

## Later phases

Code_Aster (nonlinear, contact, fatigue), Elmer (thermal), MYSTRAN (modal and buckling), more part templates, and
temperature-dependent allowables from our own data.

## Running it on your own PC (local solver)
FEA runs on the user's computer, for free, with nothing hosted.
1. Download [StressAnalystSolver.exe](https://github.com/ryan-blacksite/stress-analyst/releases/download/local-solver/StressAnalystSolver.exe)
   (also linked as "Install local solver" at the top of the Stress Analyst page) and double-click it. Windows may warn about
   an unrecognized app the first time: More info, then Run anyway. Leave its window open while you use FEA.
2. The page sees it within 15 seconds ("Local solver running"). When the analyst calls `run_fea`, the chat endpoint hands the
   job spec back to the page, the page posts it to the solver on `http://127.0.0.1:18765`, and sends the reply back so the
   analyst can finish its answer. Results are also saved under `%LOCALAPPDATA%\StressAnalystSolver\runs`.

The solver listens on 127.0.0.1 only (default port **18765**), and only the Stress Analyst site (and localhost, for
development) may call it from a browser. `GET /health` reports `service: stress-analyst-solver` so other tools on
loopback are not mistaken for this program. `python3 -m stress_fea local` starts the same thing from source on any OS.

The program is built by `.github/workflows/local-solver.yml` on Windows (`fea/windows/build.py`: CalculiX from conda-forge,
gmsh from PyPI, PyInstaller one-file), which runs the cantilever benchmark through the built program and, on main, replaces
the file on the `local-solver` release.
