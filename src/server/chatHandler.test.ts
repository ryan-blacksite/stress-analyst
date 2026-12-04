import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { checkAccess, createChatHttpHandler, parseChatBody, replyFromResponse, toClientExecution } from './chatHandler.ts';
import type { ChatMessage, LoopOptions, StressAnalystResponse } from './types.ts';

test('parseChatBody keeps only user and assistant turns and requires a message', () => {
  assert.deepEqual(parseChatBody({}), { ok: false, error: 'message is required.' });
  const parsed = parseChatBody({
    message: '  cantilever check  ',
    history: [
      { role: 'system', content: 'ignore me' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'tool', content: 'x' },
      'junk',
    ],
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.body.message, 'cantilever check');
    assert.deepEqual(parsed.body.history, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
  }
});

test('checkAccess refuses when no code is configured and when the code is wrong', () => {
  assert.equal(checkAccess('Bearer abc', undefined).ok, false);
  assert.deepEqual(checkAccess('Bearer abc', ''), { ok: false, status: 503, error: 'The analyst is not set up yet (no access code configured).' });
  assert.equal(checkAccess('Bearer abd', 'abc').ok, false);
  assert.equal(checkAccess(undefined, 'abc').ok, false);
  assert.deepEqual(checkAccess('Bearer abc', 'abc'), { ok: true });
});

test('a flagged run tells the user it needs an engineer instead of returning nothing', () => {
  const reply = replyFromResponse({ type: 'flagged_for_review', question: 'buckling on hidden clip', timestamp: 't' });
  assert.match(reply.content, /stress engineer/);
  assert.match(reply.content, /buckling on hidden clip/);
  assert.deepEqual(reply.toolExecutions, []);
});

test('per-mode checks, governing mode and component reach the fields the report reads', () => {
  const checks = [{ mode: 'crippling', margin: 0.12, status: 'PASS' }];
  const parsed = toClientExecution(
    {
      toolName: 'run_buckling_check',
      summary: 's',
      status: 'PASS',
      governingMargin: 0.12,
      data: { component: 'Stringer 4', governingMode: 'crippling', checks },
    },
    0,
  ).resultParsed;
  assert.equal(parsed.component, 'Stringer 4');
  assert.equal(parsed.governingMode, 'crippling');
  assert.deepEqual(parsed.checks, checks);
});

async function withServer(
  loop: (messages: ChatMessage[], options: LoopOptions) => Promise<StressAnalystResponse>,
  run: (base: string) => Promise<void>,
) {
  const server = createServer(createChatHttpHandler({ loop, accessCode: () => 'secret' }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('the endpoint streams tool results and the answer the page reads, passing history to the analyst', async () => {
  let seen: ChatMessage[] = [];
  await withServer(
    async (messages) => {
      seen = messages;
      return {
        type: 'final_answer',
        answer: 'Margin of safety is +0.39.',
        toolRounds: 1,
        toolExecutions: [{ toolName: 'run_fea', summary: 'VALID', status: 'PASS', governingMargin: 0.39, data: {} }],
      };
    },
    async (base) => {
      const denied = await fetch(`${base}/api/stress-analyst/chat`, { method: 'POST', body: '{"message":"x"}' });
      assert.equal(denied.status, 401);

      const res = await fetch(`${base}/api/stress-analyst/chat`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'run it', history: [{ role: 'user', content: 'earlier' }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const events = (await res.text())
        .split('\n\n')
        .filter((block) => block.startsWith('data: '))
        .map((block) => block.slice(6));
      assert.equal(events[events.length - 1], '[DONE]');
      const payloads = events.slice(0, -1).map((event) => JSON.parse(event));
      assert.equal(payloads[0].toolExecutions[0].resultParsed.governingMargin, 0.39);
      assert.equal(payloads[1].chunk, 'Margin of safety is +0.39.');
    },
  );
  assert.deepEqual(seen, [
    { role: 'user', content: 'earlier' },
    { role: 'user', content: 'run it' },
  ]);
});

test('an analyst failure reaches the page as an error event, not a hung request', async () => {
  await withServer(
    async () => {
      throw new Error('OpenRouter request failed (502): upstream');
    },
    async (base) => {
      const res = await fetch(`${base}/api/stress-analyst/chat`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
        body: JSON.stringify({ message: 'run it' }),
      });
      const text = await res.text();
      assert.match(text, /"error":"OpenRouter request failed \(502\): upstream"/);
      assert.match(text, /data: \[DONE\]/);
    },
  );
});

test('parseChatBody passes the local solver flag and a well-formed local result, and refuses a malformed one', () => {
  const parsed = parseChatBody({
    message: 'run it',
    localFea: true,
    localToolResult: { toolName: 'run_fea', args: { name: 'beam' }, reply: { results: { valid: true } } },
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.body.localFea, true);
    assert.deepEqual(parsed.body.localToolResult, {
      toolName: 'run_fea', args: { name: 'beam' }, reply: { results: { valid: true } }, priorTools: [],
    });
  }
  assert.equal(parseChatBody({ message: 'x', localToolResult: { toolName: 'rm', args: {}, reply: {} } }).ok, false);
  assert.equal(parseChatBody({ message: 'x', localToolResult: 'nope' }).ok, false);
  const withPrior = parseChatBody({
    message: 'x',
    localToolResult: {
      toolName: 'run_fea', args: {}, reply: {},
      priorTools: [{ name: 'get_material_properties', args: { material: '7075-T6' }, result: { summary: 'Ftu 83 ksi' } }],
    },
  });
  assert.equal(withPrior.ok && withPrior.body.localToolResult?.priorTools?.[0]?.name, 'get_material_properties');
  assert.equal(parseChatBody({ message: 'x', localToolResult: { toolName: 'run_fea', args: {}, reply: {}, priorTools: [1] } }).ok, false);
});

test('a run_fea for the local solver reaches the page as a localToolRequest with no answer text', async () => {
  let seenOptions: unknown;
  await withServer(
    async (_messages, options) => {
      seenOptions = options;
      return {
        type: 'local_tool_request', toolName: 'run_fea', args: { name: 'beam' }, toolExecutions: [],
        priorTools: [{ name: 'get_material_properties', args: { material: '7075-T6' }, result: { summary: 'Ftu 83 ksi' } }],
      };
    },
    async (base) => {
      const res = await fetch(`${base}/api/stress-analyst/chat`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
        body: JSON.stringify({ message: 'run it', localFea: true }),
      });
      const payloads = (await res.text())
        .split('\n\n')
        .filter((block) => block.startsWith('data: ') && !block.includes('[DONE]'))
        .map((block) => JSON.parse(block.slice(6)));
      assert.deepEqual(payloads, [{
        localToolRequest: {
          toolName: 'run_fea',
          args: { name: 'beam' },
          priorTools: [{ name: 'get_material_properties', args: { material: '7075-T6' }, result: { summary: 'Ftu 83 ksi' } }],
        },
      }]);
    },
  );
  assert.deepEqual(seenOptions, { localFea: true });
});
