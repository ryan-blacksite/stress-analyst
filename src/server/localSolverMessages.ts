import { LOCAL_SOLVER_DOWNLOAD_URL } from './feaTool.ts';

export function localSolverUnavailableAnswer(includeDownloadLink = true): string {
  const link = includeDownloadLink
    ? ` Download and open [StressAnalystSolver.exe](${LOCAL_SOLVER_DOWNLOAD_URL}), leave its window open, then ask again.`
    : '';
  return (
    'Finite element analysis runs on your own computer, and I could not reach the local solver on this machine.'
    + ` If it is not running yet, use **Install local solver for FEA** in the top bar.${link}`
    + ' If it is already open, your browser may be blocking this page from talking to localhost—use Chrome or Edge,'
    + ' allow local network access when prompted, and confirm the solver window is still open.'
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