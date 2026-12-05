/**
 * Purpose: end-to-end check of an FEA chat turn against a running local solver (StressAnalystSolver.exe in CI, or
 *   `python -m stress_fea.local_app` locally): the real analyst loop with a scripted model, the real job spec handoff,
 *   and real solves. Exits non-zero on any failure.
 * Notes: run with `node --experimental-strip-types scripts/e2e-fea-turn.ts [solver url]`. Three turns:
 *   1. Ryan's turn from 2026-12-04: the model's first spec has no params; it must be fixed before the solver sees it,
 *      and the answer's margin must come from the FEA report.
 *   2. The solver rejects the first job (the exact error Ryan saw, produced by the real solver); the analyst must retry
 *      and finish with an FEA result, not stop at "already ran".
 *   3. Ryan's exact case: 1 in round 7075-T6 bar, 12 in cantilever, 100 lb/in down, ultimate. The FEA must model a round
 *      bar with a distributed load, its margin must use the root stress (73,340 psi by hand, MS_ult +0.04), the answer
 *      must say what was modeled and agree with the hand calc, the report must carry today's date, and the reply must
 *      carry plot data for the page.
 *   4. and 5. Ryan's prompt from 2026-12-04 22:02 CT, word for word with Report Mode on, where the real model stopped
 *      without an answer and the page said "I couldn't finish this one". In turn 4 the model keeps asking for finer
 *      meshes "for convergence"; in turn 5 it writes nothing at all. Both must still end in the FEA answer.
 */
import { driveTurn, RYAN_REPORT_MODE_PROMPT, RYAN_ROOT_STRESS, RYAN_ROUND_BAR } from './fea-turn-harness.ts';

const URL = (process.argv[2] ?? 'http://127.0.0.1:18765').replace(/\/+$/, '');

delete process.env.FEA_SERVICE_URL;

async function solve(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${URL}/run_fea`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: URL },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(600_000),
  });
  return (await res.json()) as Record<string, unknown>;
}

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const governing = (reply: Record<string, unknown>) => {
  const results = reply.results as { valid?: boolean; margins?: Array<{ margin: number }> } | undefined;
  if (!results?.valid || !results.margins?.length) return undefined;
  return Math.min(...results.margins.map((m) => m.margin));
};

const first = await driveTurn(solve);
if (first.localRuns.length !== 1) fail(`turn 1 ran the solver ${first.localRuns.length} times, expected once`);
const firstMargin = governing(first.localRuns[0].reply);
if (firstMargin === undefined) fail(`turn 1 solver reply was not a valid result: ${JSON.stringify(first.localRuns[0].reply).slice(0, 400)}`);
const quoted = `${firstMargin >= 0 ? '+' : ''}${firstMargin.toFixed(2)}`;
if (!first.answer.includes(`from FEA: ${quoted}`) || first.answer.includes('did not complete')) fail(`turn 1 answer: ${first.answer}`);
console.log(`turn 1 (spec with no params): fixed before solving; solver ran once; answer: ${first.answer}`);

let sentBroken = false;
const second = await driveTurn(async (args) => {
  if (!sentBroken) {
    sentBroken = true;
    const geometry = { ...(args.geometry as Record<string, unknown>) };
    delete geometry.params;
    return solve({ ...args, geometry });
  }
  return solve(args);
});
const rejected = second.localRuns[0]?.reply;
if (!String(rejected?.error ?? '').includes("'params' is a required property")) fail(`turn 2 first run did not fail as expected: ${JSON.stringify(rejected).slice(0, 400)}`);
if (second.localRuns.length !== 2 || governing(second.localRuns[1].reply) === undefined) fail(`turn 2 did not retry to a valid result: ${second.localRuns.length} runs`);
if (!second.answer.includes('Governing margin of safety from FEA') || second.answer.includes('did not complete')) fail(`turn 2 answer: ${second.answer}`);
console.log(`turn 2 (solver rejected the first job: ${String(rejected!.error).split('\n').slice(1).join(' ')}): retried; answer: ${second.answer}`);
const ryan = await driveTurn(solve, { turnCase: RYAN_ROUND_BAR });
if (ryan.localRuns.length !== 1) fail(`turn 3 ran the solver ${ryan.localRuns.length} times, expected once`);
const ryanReply = ryan.localRuns[0].reply as {
  results?: { valid?: boolean; job_spec?: { geometry?: { template?: string }; loads?: Array<{ type?: string }> };
    governing_stress?: { psi?: number }; margins?: Array<{ check: string; margin: number }> };
  report_markdown?: string;
  field?: { nodes?: unknown[]; triangles?: unknown[]; governing?: unknown };
};
const results = ryanReply.results;
if (!results?.valid) fail(`turn 3 result not valid: ${JSON.stringify(ryanReply).slice(0, 400)}`);
if (results.job_spec?.geometry?.template !== 'round_bar' || results.job_spec?.loads?.[0]?.type !== 'distributed') {
  fail(`turn 3 modeled the wrong part or load: ${JSON.stringify(results.job_spec).slice(0, 300)}`);
}
const rootPsi = results.governing_stress?.psi ?? 0;
if (Math.abs(rootPsi / RYAN_ROOT_STRESS - 1) > 0.02) fail(`turn 3 root stress ${rootPsi} psi, hand calc ${RYAN_ROOT_STRESS.toFixed(0)} psi`);
const ultimate = results.margins?.find((m) => m.check === 'ultimate')?.margin ?? NaN;
if (Math.abs(ultimate - (76000 / RYAN_ROOT_STRESS - 1)) > 0.02) fail(`turn 3 ultimate margin ${ultimate}`);
const today = new Date();
const localDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
if (!ryanReply.report_markdown?.includes(`Date: ${localDate}`)) fail(`turn 3 report is not dated ${localDate}`);
if (!ryanReply.field?.nodes?.length || !ryanReply.field.triangles?.length || !ryanReply.field.governing) fail('turn 3 reply has no plot data');
if (!ryan.answer.startsWith('**What the FEA modeled:** solid round bar, 1 in diameter x 12 in long')
  || !ryan.answer.includes('spread evenly along the length') || !ryan.answer.includes('Hand calc vs FEA') || ryan.answer.includes('Warning')) {
  fail(`turn 3 answer: ${ryan.answer}`);
}
console.log(`turn 3 (Ryan's round bar, 100 lb/in): root stress ${Math.round(rootPsi)} psi (hand ${Math.round(RYAN_ROOT_STRESS)}), `
  + `ultimate margin ${ultimate >= 0 ? '+' : ''}${ultimate.toFixed(3)}, ${ryanReply.field.nodes.length} plot nodes; answer:\n${ryan.answer}`);
for (const [turn, afterResults] of [[4, 'convergence_loop'], [5, 'empty']] as const) {
  const reportTurn = await driveTurn(solve, { turnCase: RYAN_ROUND_BAR, message: RYAN_REPORT_MODE_PROMPT, afterResults });
  if (reportTurn.final.type !== 'final_answer') fail(`turn ${turn} (${afterResults}) ended as ${reportTurn.final.type}: ${JSON.stringify(reportTurn.final).slice(0, 300)}`);
  if (reportTurn.localRuns.length !== 1) fail(`turn ${turn} ran the solver ${reportTurn.localRuns.length} times, expected once`);
  const reply = reportTurn.localRuns[0].reply as typeof ryanReply;
  const turnRoot = reply.results?.governing_stress?.psi ?? 0;
  const turnUlt = reply.results?.margins?.find((m) => m.check === 'ultimate')?.margin ?? NaN;
  if (Math.abs(turnRoot / RYAN_ROOT_STRESS - 1) > 0.02 || Math.abs(turnUlt - (76000 / RYAN_ROOT_STRESS - 1)) > 0.02) {
    fail(`turn ${turn} root ${turnRoot} psi, ultimate margin ${turnUlt}`);
  }
  if (!reply.field?.nodes?.length) fail(`turn ${turn} reply has no plot data`);
  const a = reportTurn.answer;
  if (!a.startsWith('**What the FEA modeled:** solid round bar') || !a.includes('Hand calc vs FEA') || !a.includes(`from FEA: ${turnUlt >= 0 ? '+' : ''}${turnUlt.toFixed(2)}`)
    || a.includes("couldn't finish") || a.includes('did not complete')) {
    fail(`turn ${turn} answer: ${a.slice(0, 800)}`);
  }
  console.log(`turn ${turn} (Report Mode, model ${afterResults === 'empty' ? 'wrote nothing' : 'kept asking for finer meshes'}): `
    + `root ${Math.round(turnRoot)} psi, ultimate margin ${turnUlt >= 0 ? '+' : ''}${turnUlt.toFixed(3)}; model steps: ${reportTurn.calls.join(' > ')}`);
}
console.log('PASS: FEA chat turns end to end');
