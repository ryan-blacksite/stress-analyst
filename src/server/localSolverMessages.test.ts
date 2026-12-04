import assert from 'node:assert/strict';
import { test } from 'node:test';

import { toolResultIndicatesLocalSolverOffline } from './localSolverMessages.ts';

test('detects run_fea results that mean the local solver is offline', () => {
  assert.equal(
    toolResultIndicatesLocalSolverOffline({
      toolName: 'run_fea',
      data: { error: 'local solver not running' },
    }),
    true,
  );
  assert.equal(
    toolResultIndicatesLocalSolverOffline({
      toolName: 'run_buckling_check',
      data: { error: 'local solver not running' },
    }),
    false,
  );
});