/**
 * Purpose: talk to the Stress Analyst local solver, the program on the user's own PC that runs FEA for free.
 * Owns: checkLocalSolver() (is it running?) and runOnLocalSolver(spec) (run one job and return the pipeline's reply).
 * Notes: The solver listens on 127.0.0.1:18765 only and accepts this site's origin, so the browser calls it directly;
 *   nothing about the run goes through our server except the reply the page hands back to the analyst.
 */
export const LOCAL_SOLVER_URL = 'http://127.0.0.1:18765';
export const LOCAL_SOLVER_SERVICE = 'stress-analyst-solver';
export const LOCAL_SOLVER_DOWNLOAD_URL =
  'https://github.com/ryan-blacksite/stress-analyst/releases/download/local-solver/StressAnalystSolver.exe';

const HEALTH_TIMEOUT_MS = 1_500;
const RUN_TIMEOUT_MS = 15 * 60_000;

export interface LocalSolverStatus {
  running: boolean;
  version?: string;
  /** Set when /health could not be reached (solver off, browser blocked loopback, etc.). */
  unreachable?: boolean;
}

export function formatLocalSolverHelpMarkdown(): string {
  return (
    '**Local FEA solver not reachable.** FEA runs on your PC with '
    + `[StressAnalystSolver.exe](${LOCAL_SOLVER_DOWNLOAD_URL}). `
    + 'Download it, open it, leave the window open, then try again. '
    + 'If it is already running, allow **local network access** when the browser asks '
    + '(Chrome/Edge block https pages from talking to 127.0.0.1 without that permission).'
  );
}

export async function checkLocalSolver(): Promise<LocalSolverStatus> {
  try {
    const res = await fetch(`${LOCAL_SOLVER_URL}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
<<<<<<< HEAD
    if (!res.ok) return { running: false, unreachable: true };
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; pipeline?: string };
    return { running: body.ok === true, version: body.pipeline, unreachable: body.ok !== true };
=======
    if (!res.ok) return { running: false };
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      service?: string;
      version?: string;
      pipeline?: string;
    };
    const running = body.ok === true && body.service === LOCAL_SOLVER_SERVICE;
    return { running, version: body.version ?? body.pipeline };
>>>>>>> 66152c4 (Move local solver to port 18765 with health identity checks)
  } catch {
    return { running: false, unreachable: true };
  }
}

/** Runs one job spec; a failure comes back as {error} so the analyst can tell the user what happened. */
export async function runOnLocalSolver(spec: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    const res = await fetch(`${LOCAL_SOLVER_URL}/run_fea`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(spec),
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    });
    const reply = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && typeof reply.error !== 'string') reply.error = `local solver answered ${res.status}`;
    return reply;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      error: `The local solver stopped answering (${reason}). Is its window still open?`,
      localSolverUnreachable: true,
    };
  }
}
