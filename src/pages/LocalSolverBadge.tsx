/**
 * Purpose: shows in the top bar whether the FEA local solver is running on this PC, and links the download when it isn't.
 * Owns: LocalSolverBadge, which checks the solver every 15 seconds while the page is open.
 */
import { useEffect, useState } from 'react';

import { LOCAL_SOLVER_DOWNLOAD_URL, checkLocalSolver } from '../api/localSolver';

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
      title="FEA runs on your own computer. Download, open it, and leave its window open."
    >
      <span className="ws__solver-dot" aria-hidden="true" />
      Install local solver for FEA
    </a>
  );
}
