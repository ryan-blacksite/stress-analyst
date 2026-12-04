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

The Stress Analyst server reaches the container through `FEA_SERVICE_URL` (and `FEA_SERVICE_TOKEN`). Without it, `run_fea`
tells the model no analysis ran.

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

## Hosting for free (Hugging Face Space)
The service runs on a free Hugging Face Space (Docker, CPU basic: 2 vCPU, 16 GB RAM, $0, no card). `.github/workflows/deploy-fea-space.yml` uploads this folder to the Space `<account>/stress-fea` whenever `fea/` changes on main, and prints the Space address in the run summary.
1. Repo secrets: `HF_TOKEN` (a write token from the Hugging Face account) and `FEA_SERVICE_TOKEN` (any long random string). The workflow refuses to deploy without `FEA_SERVICE_TOKEN`.
2. Vercel: `FEA_SERVICE_URL` = the Space address, and the same `FEA_SERVICE_TOKEN`.
A free Space sleeps after 48 hours without use; the first run after that waits about a minute while it wakes, and the app retries through it. The Space's code is public; job inputs and results are not stored there, and every call needs the token (sent as `X-FEA-Token`).
