/**
 * Purpose: shows in the top bar whether the FEA local solver is running on this PC, and links the download when it isn't.
 * Owns: LocalSolverBadge, which checks the solver every 15 seconds while the page is open.
 */
import { useEffect, useState } from 'react';

import {
  LOCAL_SOLVER_DOWNLOAD_URL,
  LOCAL_SOLVER_ORIGIN,
  checkLocalSolver,
  servedByLocalSolver,
} from '../api/localSolver';

const CHECK_EVERY_MS = 15_000;

export function LocalSolverBadge() {
  const [running, setRunning] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    const check = async () => {
      const status = await checkLocalSolver();
      if (alive) setRunning(status.running);
    };
    void check();
    const timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  if (running === null) return null;
  if (running && !servedByLocalSolver()) {
    // The site can see the solver, but the copy the solver serves never needs the browser's local-network permission.
    return (
      <a className="ws__solver ws__solver--on" href={`${LOCAL_SOLVER_ORIGIN}/`} title="Open the copy on this PC">
        <span className="ws__solver-dot" aria-hidden="true" />
        Local solver running
      </a>
    );
  }
  if (running) {
    return (
      <span className="ws__solver ws__solver--on" title="FEA runs on this computer">
        <span className="ws__solver-dot" aria-hidden="true" />
        Local solver running
      </span>
    );
  }
  return (
    <a
      className="ws__solver ws__solver--off"
      href={LOCAL_SOLVER_DOWNLOAD_URL}
      title="FEA runs on your own computer. Download and open it; it opens Stress Analyst in your browser."
    >
      <span className="ws__solver-dot" aria-hidden="true" />
      Install local solver for FEA
    </a>
  );
}
