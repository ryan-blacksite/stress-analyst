import { LOCAL_SOLVER_DOWNLOAD_URL } from './feaTool.ts';

export function localSolverUnavailableAnswer(includeDownloadLink = true): string {
  const link = includeDownloadLink
    ? ` Download and open [StressAnalystSolver.exe](${LOCAL_SOLVER_DOWNLOAD_URL}). It opens Stress Analyst in your browser`
      + ' at [http://127.0.0.1:18765](http://127.0.0.1:18765/), where FEA works. Leave its window open, then ask again there.'
    : '';
  return (
    'Finite element analysis runs on your own computer, and I could not reach the local solver on this machine.'
    + ` If it is not running yet, use **Install local solver for FEA** in the top bar.${link}`
    + ' If it is already open, use the Stress Analyst page it opened at http://127.0.0.1:18765 instead of this one,'
    + ' and check that its window is still open.'
  );
}

export function toolResultIndicatesLocalSolverOffline(result: {
  toolName: string;
  data?: Record<string, unknown>;
  summary?: string;
}): boolean {
  if (result.toolName !== 'run_fea') return false;
  const err = result.data?.error;
  if (err === 'local solver not running') return true;
  const summary = result.summary ?? '';
  return summary.includes('local solver is not running') || summary.includes('StressAnalystSolver.exe');
}