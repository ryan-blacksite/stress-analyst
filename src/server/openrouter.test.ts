// SAF-527: tool-calling requests only route to tool-capable providers, and routing failures are loud errors.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openRouterFetch, withToolCapableRouting } from './openrouter.ts';

const TOOLS = [{ type: 'function', function: { name: 'margin_of_safety', description: 'MS', parameters: { type: 'object', properties: {} } } }];
const realFetch = globalThis.fetch;
let sent: unknown[] = [];

function answer(status: number, body: unknown) {
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    sent.push(JSON.parse(init?.body ?? 'null'));
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

beforeEach(() => {
  sent = [];
  process.env.OPENROUTER_API_KEY = 'test-key';
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('withToolCapableRouting', () => {
  it('requires providers that support every parameter when tools are sent', () => {
    const body = withToolCapableRouting({ model: 'google/gemma-4-31b-it', messages: [], tools: TOOLS, tool_choice: 'auto' });
    assert.deepEqual(body.provider, { require_parameters: true });
    assert.equal(body.tools, TOOLS);
  });

  it('keeps any provider settings already on the request', () => {
    const body = withToolCapableRouting({ tools: TOOLS, provider: { sort: 'price' } });
    assert.deepEqual(body.provider, { sort: 'price', require_parameters: true });
  });

  it('leaves requests without tools alone', () => {
    const body = { model: 'm', messages: [] };
    assert.equal(withToolCapableRouting(body), body);
    assert.equal(withToolCapableRouting({ tools: [] }).provider, undefined);
  });
});

describe('openRouterFetch', () => {
  it('sends the tool-capable routing to OpenRouter and returns the tool call', async () => {
    const reply = { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'margin_of_safety', arguments: '{}' } }] } }] };
    answer(200, reply);
    const result = await openRouterFetch('/chat/completions', withToolCapableRouting({ model: 'm', messages: [], tools: TOOLS }));
    assert.deepEqual(result, reply);
    assert.deepEqual((sent[0] as { provider: unknown }).provider, { require_parameters: true });
  });

  it('throws when no tool-capable provider is available', async () => {
    answer(404, { error: { code: 404, message: 'No endpoints found that support the provided parameters' } });
    await assert.rejects(
      openRouterFetch('/chat/completions', withToolCapableRouting({ model: 'm', messages: [], tools: TOOLS })),
      /OpenRouter request failed \(404\).*No endpoints found/,
    );
  });

  it('throws on an error reported inside a 200 body instead of returning an empty answer', async () => {
    answer(200, { error: { code: 502, message: 'Provider returned error' } });
    await assert.rejects(openRouterFetch('/chat/completions', { tools: TOOLS }), /OpenRouter request failed \(502\): Provider returned error/);
  });
});
