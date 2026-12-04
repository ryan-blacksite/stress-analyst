import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { RUN_FEA_TOOL_DEFINITION, feaResultFromReply, runFea } from './feaTool.ts';

const spec = JSON.parse(readFileSync(new URL('../../fea/examples/cantilever_benchmark.json', import.meta.url), 'utf8'));

afterEach(() => {
  delete process.env.FEA_SERVICE_URL;
  delete process.env.FEA_SERVICE_TOKEN;
  delete process.env.FEA_TIMEOUT_MS;
});

test('run_fea asks for every field the pipeline requires', () => {
  const schema = JSON.parse(readFileSync(new URL('../../fea/stress_fea/job_spec.schema.json', import.meta.url), 'utf8'));
  const parameters = RUN_FEA_TOOL_DEFINITION.function.parameters as { required: string[] };
  assert.deepEqual([...parameters.required].sort(), [...schema.required].sort());
});

test('without FEA_SERVICE_URL nothing is sent and the model is told no analysis ran', async () => {
  let called = false;
  const result = await runFea(spec, (async () => { called = true; return new Response('{}'); }) as typeof fetch);
  assert.equal(called, false);
  assert.equal(result.status, 'INFO');
  assert.match(result.summary, /local solver is not running/);
});

test('posts only the job spec with the token and returns the report and governing margin', async () => {
  process.env.FEA_SERVICE_URL = 'http://stress-fea:8080/';
  process.env.FEA_SERVICE_TOKEN = 'secret';
  let seen: { url: string; init: RequestInit } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({
      results: {
        verdict: 'PASS: lowest margin +0.87 (ultimate).',
        valid: true,
        margins: [{ check: 'yield', margin: 1.39, status: 'PASS' }, { check: 'ultimate', margin: 0.87, status: 'PASS' }],
      },
      report_markdown: '# FEA report',
    }), { status: 200 });
  }) as unknown as typeof fetch;

  const result = await runFea(spec, fakeFetch);
  assert.equal(seen?.url, 'http://stress-fea:8080/run_fea');
  assert.equal((seen?.init.headers as Record<string, string>).Authorization, 'Bearer secret');
  assert.equal((seen?.init.headers as Record<string, string>)['X-FEA-Token'], 'secret');
  assert.deepEqual(JSON.parse(String(seen?.init.body)), spec);
  assert.equal(result.status, 'PASS');
  assert.equal(result.governingMargin, 0.87);
  assert.equal(result.data.report_markdown, '# FEA report');
});

test('a rejected spec comes back as the service error, with no margins', async () => {
  process.env.FEA_SERVICE_URL = 'http://stress-fea:8080';
  const fakeFetch = (async () => new Response(JSON.stringify({ error: 'The job spec is not valid' }), { status: 422 })) as unknown as typeof fetch;
  const result = await runFea(spec, fakeFetch);
  assert.equal(result.status, 'INFO');
  assert.equal(result.governingMargin, undefined);
  assert.match(result.summary, /not valid/);
});

test('waits through a sleeping host waking up (503s), then returns the real answer', async () => {
  process.env.FEA_SERVICE_URL = 'http://stress-fea:8080';
  let calls = 0;
  const slept: number[] = [];
  const fakeFetch = (async () => {
    calls += 1;
    if (calls < 3) return new Response('waking', { status: 503 });
    return new Response(JSON.stringify({ results: { verdict: 'PASS', valid: true, margins: [{ check: 'yield', margin: 0.5, status: 'PASS' }] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await runFea(spec, fakeFetch, async (ms) => { slept.push(ms); });
  assert.equal(calls, 3);
  assert.deepEqual(slept, [10_000, 10_000]);
  assert.equal(result.governingMargin, 0.5);
});

test('gives up inside the time limit and says the service could not be reached', async () => {
  process.env.FEA_SERVICE_URL = 'http://stress-fea:8080';
  process.env.FEA_TIMEOUT_MS = '5000';
  let calls = 0;
  const fakeFetch = (async () => { calls += 1; return new Response('waking', { status: 503 }); }) as unknown as typeof fetch;
  const result = await runFea(spec, fakeFetch, async () => undefined);
  assert.equal(calls, 1);
  assert.equal(result.status, 'INFO');
  assert.match(result.summary, /could not be reached: service answered 503/);
});

test('a local solver reply maps to the same result as the service reply', () => {
  const result = feaResultFromReply({
    results: { verdict: 'PASS', valid: true, margins: [{ check: 'yield', margin: 0.5, status: 'PASS' }] },
    report_markdown: '# r',
  });
  assert.equal(result.status, 'PASS');
  assert.equal(result.governingMargin, 0.5);
  const failed = feaResultFromReply({ error: 'The job spec is not valid' });
  assert.equal(failed.status, 'INFO');
  assert.match(failed.summary, /not valid/);
});
