const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

function getOpenRouterApiKey(): string {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not set.');
  }
  return apiKey;
}

/**
 * SAF-527: a request that sends `tools` must only be served by a provider that supports tool calling.
 * OpenRouter's `provider.require_parameters` limits routing to providers that support every parameter in the
 * request, so a provider that would silently drop `tools` is never picked. When no such provider is up,
 * OpenRouter answers with an error instead of a toolless reply, and openRouterFetch throws it.
 * Fallbacks stay allowed, but only among tool-capable providers.
 */
export function withToolCapableRouting<T extends Record<string, unknown>>(body: T): T & { provider?: Record<string, unknown> } {
  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    return body;
  }
  const provider = (body.provider ?? {}) as Record<string, unknown>;
  return { ...body, provider: { ...provider, require_parameters: true } };
}

export async function openRouterFetch<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${OPENROUTER_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getOpenRouterApiKey()}`,
      'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER ?? 'https://stress-analyst.local',
      'X-Title': process.env.OPENROUTER_APP_TITLE ?? 'Stress Analyst',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenRouter request failed (${response.status}): ${text || response.statusText}`);
  }

  const json = (await response.json()) as T & { error?: { code?: number | string; message?: string } };
  // OpenRouter can report a routing or provider failure inside a 200 body. Fail loudly, never pass it on as an empty answer.
  if (json && typeof json === 'object' && json.error) {
    const { code, message } = json.error;
    throw new Error(`OpenRouter request failed (${code ?? 'error'}): ${message ?? 'no message'}`);
  }

  return json;
}
