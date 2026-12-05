import assert from 'node:assert/strict';
import test from 'node:test';

import { BAR, driveTurn, RYAN_REPORT_MODE_PROMPT, RYAN_ROOT_STRESS, RYAN_ROUND_BAR } from '../../scripts/fea-turn-harness.ts';
import { feaRunCompleted, prepareFeaJob } from './feaSpec.ts';
import { answerFromResults, describeFeaModel, todayIso, withFeaOutcome, withoutModeNote } from './stressAnalystBrain.ts';

delete process.env.FEA_SERVICE_URL;

const GOOD = { results: { valid: true, verdict: 'VALID', run_id: 'r1', margins: [{ check: 'ultimate', margin: 0.41, status: 'PASS' }] } };
const FAILED = { error: 'gmsh could not mesh the part' };

test('prepareFeaJob fixes the template name and loose dimension names', () => {
  const prepared = prepareFeaJob({
    name: 'bar',
    geometry: { source: 'template', template: 'Cantilever Beam', dimensions: { length: '12', width_in: 1, h: 1 } },
  });
  assert.ok(prepared.ok);
  assert.deepEqual(prepared.args.geometry, {
    source: 'template', template: 'cantilever_beam', params: { length_in: 12, width_in: 1, height_in: 1 },
  });
});

test('prepareFeaJob takes dimensions written beside the geometry', () => {
  const prepared = prepareFeaJob({ geometry: { source: 'template', template: 'cantilever_beam' }, length_in: 12, width_in: 1, height_in: 1 });
  assert.ok(prepared.ok);
  assert.deepEqual((prepared.args.geometry as { params: unknown }).params, { length_in: 12, width_in: 1, height_in: 1 });
  assert.equal('length_in' in prepared.args, false);
});

test('prepareFeaJob explains a spec it cannot fix', () => {
  const noParams = prepareFeaJob({ geometry: { source: 'template', template: 'cantilever_beam' } });
  assert.equal(noParams.ok, false);
  assert.match(!noParams.ok ? noParams.error : '', /missing length_in, width_in, height_in/);
  const unknownTemplate = prepareFeaJob({ geometry: { source: 'template', template: 'gear', params: {} } });
  assert.match(!unknownTemplate.ok ? unknownTemplate.error : '', /must be one of cantilever_beam, round_bar, l_bracket/);
  const stubby = prepareFeaJob({ geometry: { source: 'template', template: 'cantilever_beam', params: { length_in: 2, width_in: 1, height_in: 1 } } });
  assert.match(!stubby.ok ? stubby.error : '', /at least 4x/);
  const negative = prepareFeaJob({ geometry: { source: 'template', template: 'cantilever_beam', params: { length_in: 12, width_in: -1, height_in: 1 } } });
  assert.match(!negative.ok ? negative.error : '', /width_in must be a positive number/);
});

test('prepareFeaJob leaves STEP geometry alone', () => {
  const args = { geometry: { source: 'step', step_file: 'part.step' } };
  assert.deepEqual(prepareFeaJob(args), { ok: true, args });
});

test("Ryan's turn: a spec with no params is fixed in the same step, so the one solver run uses a valid job", async () => {
  const turn = await driveTurn(async () => GOOD);
  assert.equal(turn.localRuns.length, 1);
  assert.deepEqual((turn.localRuns[0].args.geometry as { params: unknown }).params, {
    length_in: BAR.length_in, width_in: BAR.width_in, height_in: BAR.height_in,
  });
  assert.deepEqual(turn.calls, ['hand calc + run_fea without params', 'retry run_fea with loose names', 'answer from FEA']);
  assert.equal(turn.answer, 'FEA verdict: VALID. Governing margin of safety from FEA: +0.41.');
});

test('a failed run on the PC is retried instead of counting as already ran', async () => {
  const replies = [FAILED, GOOD];
  const turn = await driveTurn(async () => replies.shift()!);
  assert.equal(turn.localRuns.length, 2);
  assert.equal(turn.answer, 'FEA verdict: VALID. Governing margin of safety from FEA: +0.41.');
});

test('a run that returned results still counts as the one run for this message', async () => {
  let runs = 0;
  const turn = await driveTurn(async () => { runs += 1; return GOOD; }, { askAgainAfterResults: true });
  assert.equal(runs, 1);
  assert.ok(turn.calls.includes('run_fea again after results'));
});

test('when FEA never completes, the answer says so and names where the margin came from', async () => {
  const turn = await driveTurn(async () => FAILED);
  assert.equal(turn.localRuns.length, 3);
  assert.match(turn.answer, /^\*\*FEA did not complete for this question\.\*\* Any margin here is from hand calculations \(get_margin_of_safety [+-]\d/);
  assert.match(turn.answer, /Governing Margin of Safety: \+11\.6$/);
});

test('withFeaOutcome leaves answers alone when FEA was not asked for or did complete', () => {
  assert.equal(withFeaOutcome('MS +0.5', [{ toolName: 'get_margin_of_safety', governingMargin: 0.5 }]), 'MS +0.5');
  assert.equal(withFeaOutcome('MS +0.41', [{ toolName: 'run_fea', data: GOOD }]), 'MS +0.41');
  assert.match(withFeaOutcome('MS +11.6', [{ toolName: 'run_fea', data: { error: 'x' } }]), /treat any margin below as unverified/);
  assert.equal(feaRunCompleted({ toolName: 'run_fea', data: FAILED }), false);
});

test("prepareFeaJob reads Ryan's round bar and per-inch load the way a model words them", () => {
  const prepared = prepareFeaJob(RYAN_ROUND_BAR.retrySpec);
  assert.ok(prepared.ok, !prepared.ok ? prepared.error : '');
  assert.deepEqual(prepared.args.geometry, { source: 'template', template: 'round_bar', params: { length_in: 12, diameter_in: 1 } });
  assert.deepEqual(prepared.args.loads, [{ type: 'distributed', total_lbf: [0, 0, -1200] }]);
  const radius = prepareFeaJob({ geometry: { source: 'template', template: 'rod', params: { length: 12, radius: 0.5 } } });
  assert.ok(radius.ok);
  assert.deepEqual((radius.args.geometry as { params: unknown }).params, { length_in: 12, diameter_in: 1 });
  const stubby = prepareFeaJob({ geometry: { source: 'template', template: 'round_bar', params: { length_in: 3, diameter_in: 1 } } });
  assert.match(!stubby.ok ? stubby.error : '', /at least 4x diameter_in/);
  const bracket = prepareFeaJob({
    geometry: { source: 'template', template: 'l_bracket', params: { arm_length_in: 6, leg_height_in: 4, width_in: 1, thickness_in: 0.25, fillet_radius_in: 0.25 } },
    loads: [{ type: 'distributed', total_lbf: [0, 0, -100] }],
  });
  assert.match(!bracket.ok ? bracket.error : '', /only fits cantilever_beam or round_bar/);
});

const RYAN_RESULTS = {
  valid: true,
  verdict: 'MARGINAL: lowest margin +0.04 (ultimate).',
  run_id: 'r2',
  job_spec: {
    geometry: { source: 'template', template: 'round_bar', params: { length_in: 12, diameter_in: 1 } },
    supports: [{ type: 'fixed', face: { axis: 'x', side: 'min' }, assumed: true }],
    loads: [{ type: 'distributed', total_lbf: [0, 0, -1200] }],
    load_level: 'ultimate',
    material: '7075-T6',
    temperature_f: 70,
  },
  governing_stress: { psi: 73357, source: 'nominal bending stress at the fixed root' },
  hand_checks: [{ check: 'bending stress at station', hand: 18334.6, fea: 18339.3, difference: 0.00025, inputs: { x_station_in: 6 } }],
  margins: [{ check: 'ultimate', margin: 0.036, status: 'MARGINAL', applied_psi: 73357 }],
};

test('after FEA, the answer says what was modeled and checks it against the hand calc', () => {
  assert.equal(describeFeaModel(RYAN_RESULTS),
    'solid round bar, 1 in diameter x 12 in long, fixed on the x min face; 1,200 lbf -z spread evenly along the length; ultimate load; 7075-T6 at 70 F.');
  const agree = withFeaOutcome('MS +0.04', [
    { toolName: 'get_margin_of_safety', governingMargin: 0.04, data: { applied: RYAN_ROOT_STRESS, applied_quantity: 'stress' } },
    { toolName: 'run_fea', data: { results: RYAN_RESULTS } },
  ]);
  assert.match(agree, /^\*\*What the FEA modeled:\*\* solid round bar/);
  assert.match(agree, /Hand-calc check inside the FEA:\*\* bending stress at x = 6 in is 18,335 psi by hand and 18,339 psi by FEA/);
  assert.match(agree, /Hand calc vs FEA:\*\* 73,339 psi by hand \(get_margin_of_safety\) and 73,357 psi from FEA, within 0%/);
  assert.doesNotMatch(agree, /Warning/);

  // An FEA of a different part and load than the hand calc (a square bar with the whole load at the tip) is flagged.
  const square = { ...RYAN_RESULTS, governing_stress: { psi: 79033, source: 'peak' },
    job_spec: { ...RYAN_RESULTS.job_spec, geometry: { source: 'template', template: 'cantilever_beam', params: { length_in: 12, width_in: 1, height_in: 1 } },
      loads: [{ type: 'force', face: { axis: 'x', side: 'max' }, total_lbf: [0, 0, -1200] }] } };
  const wrong = withFeaOutcome('MS -0.04', [
    { toolName: 'get_margin_of_safety', governingMargin: 0.04, data: { applied: 36000, applied_quantity: 'stress' } },
    { toolName: 'run_fea', data: { results: square } },
  ]);
  assert.match(wrong, /rectangular bar, 1 x 1 in section x 12 in long, fixed on the x min face; 1,200 lbf -z on the x max face/);
  assert.match(wrong, /\*\*Warning: the FEA and the hand calculation disagree by 120%\.\*\*/);

  // A load-based margin (1,200 lbf against an allowable load) is not a stress, so it is not compared.
  const load = withFeaOutcome('MS +0.04', [
    { toolName: 'get_margin_of_safety', governingMargin: 0.2, data: { applied: 1200, applied_quantity: 'load' } },
    { toolName: 'run_fea', data: { results: RYAN_RESULTS } },
  ]);
  assert.doesNotMatch(load, /Warning|Hand calc vs FEA|1,200 psi/);
});

test("today's date is US Central, not the server's UTC day", () => {
  assert.equal(todayIso(new Date('2026-12-05T03:00:00Z')), '2026-12-04');
  assert.equal(todayIso(new Date('2026-12-04T18:00:00Z')), '2026-12-04');
});

test('the Report Mode note is not part of the question', () => {
  assert.ok(withoutModeNote(RYAN_REPORT_MODE_PROMPT).startsWith('Run an FEA on a 12 inch long'));
  assert.equal(withoutModeNote('[CHAT_MODE: be short]\n\nhi'), 'hi');
  assert.equal(withoutModeNote('no note here'), 'no note here');
});

for (const afterResults of ['convergence_loop', 'empty'] as const) {
  test(`Report Mode: FEA results still become the answer when the model ${afterResults === 'empty' ? 'writes nothing' : 'keeps asking for finer meshes'}`, async () => {
    const reply = { ...GOOD, report_markdown: 'Date: 2026-12-04' };
    const turn = await driveTurn(async () => reply, { turnCase: RYAN_ROUND_BAR, message: RYAN_REPORT_MODE_PROMPT, afterResults });
    assert.equal(turn.final.type, 'final_answer');
    assert.equal(turn.localRuns.length, 1);
    assert.match(turn.answer, /from FEA: \+0\.41/);
    assert.doesNotMatch(turn.answer, /couldn't finish|did not complete/);
  });
}

test('with no finished FEA run, a bare tool summary is not passed off as the answer', () => {
  assert.equal(answerFromResults([{ toolName: 'get_material_properties', summary: 'Retrieved reference properties for Al 7075-T6.' }]), '');
  assert.match(answerFromResults([{ toolName: 'run_fea', summary: 'VALID', governingMargin: 0.41, data: { results: GOOD.results } }]), /from FEA: \+0\.41/);
});
