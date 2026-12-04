/**
 * Purpose: the web page's chat endpoint (POST /api/stress-analyst/chat), so the Stress Analyst site works on its own
 *   without a separate backend.
 * Owns: request checks (access code, body shape), mapping the analyst's tool results to what the page renders, and the
 *   server-sent-events reply the page's client reads (data: {chunk | toolExecutions | localToolRequest | error}, then [DONE]).
 *   A localToolRequest asks the page to run an FEA job on the user's local solver and send the turn again with its reply
 *   as localToolResult.
 * Notes: The analyst loop is injected so this file stays free of network code and runs under `node --test`.
 *   The access code is required: with no STRESS_ANALYST_ACCESS_CODE set, the endpoint refuses every request, because an
 *   open endpoint would let anyone spend the OpenRouter key and the FEA service.
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ChatMessage, LocalToolResult, LoopOptions, PriorToolCall, StressAnalystResponse, ToolExecutionResult } from './types.ts';

export const MAX_MESSAGE_CHARS = 20_000;
export const MAX_HISTORY_MESSAGES = 40;
const MAX_PRIOR_TOOLS = 24;
const MAX_BODY_BYTES = 1_000_000;
const KEEPALIVE_MS = 15_000;

export interface ChatRequestBody {
  message: string;
  history: ChatMessage[];
  conversationId?: string;
  localFea?: boolean;
  localToolResult?: LocalToolResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export type ParseResult = { ok: true; body: ChatRequestBody } | { ok: false; error: string };

export function parseChatBody(raw: unknown): ParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Body must be a JSON object.' };
  const input = raw as Record<string, unknown>;
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return { ok: false, error: 'message is required.' };
  if (message.length > MAX_MESSAGE_CHARS) return { ok: false, error: `message is longer than ${MAX_MESSAGE_CHARS} characters.` };

  const history: ChatMessage[] = [];
  if (input.history !== undefined) {
    if (!Array.isArray(input.history)) return { ok: false, error: 'history must be an array.' };
    for (const item of input.history.slice(-MAX_HISTORY_MESSAGES)) {
      const entry = item as Record<string, unknown> | null;
      const role = entry?.role;
      const content = entry?.content;
      if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim()) continue;
      history.push({ role, content: content.slice(0, MAX_MESSAGE_CHARS) });
    }
  }

  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.slice(0, 100) : undefined;
  const body: ChatRequestBody = { message, history, conversationId };
  if (input.localFea === true) body.localFea = true;
  if (input.localToolResult !== undefined) {
    const local = input.localToolResult;
    if (!isRecord(local) || local.toolName !== 'run_fea' || !isRecord(local.args) || !isRecord(local.reply)) {
      return { ok: false, error: 'localToolResult must be {toolName:"run_fea", args:{...}, reply:{...}}.' };
    }
    const priorTools: PriorToolCall[] = [];
    if (local.priorTools !== undefined) {
      if (!Array.isArray(local.priorTools) || local.priorTools.length > MAX_PRIOR_TOOLS) {
        return { ok: false, error: `localToolResult.priorTools must be a list of at most ${MAX_PRIOR_TOOLS} tool calls.` };
      }
      for (const prior of local.priorTools) {
        if (!isRecord(prior) || typeof prior.name !== 'string' || !isRecord(prior.args) || !isRecord(prior.result)) {
          return { ok: false, error: 'Each localToolResult.priorTools entry must be {name, args:{...}, result:{...}}.' };
        }
        priorTools.push({ name: prior.name.slice(0, 100), args: prior.args, result: prior.result });
      }
    }
    body.localToolResult = { toolName: 'run_fea', args: local.args, reply: local.reply, priorTools };
  }
  return { ok: true, body };
}

export type AccessResult = { ok: true } | { ok: false; status: 401 | 503; error: string };

export function checkAccess(authorization: string | undefined, accessCode: string | undefined): AccessResult {
  const expected = accessCode?.trim();
  if (!expected) return { ok: false, status: 503, error: 'The analyst is not set up yet (no access code configured).' };
  const given = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, status: 401, error: 'Access code is missing or wrong.' };
  return { ok: true };
}

/** The shape the page's tool cards read (src/types.ts StressToolExecution). */
export function toClientExecution(result: ToolExecutionResult, index: number) {
  // Buckling and shear tools keep their per-mode checks under data; the report reads them from the top level.
  const data = (result.data ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    toolCallId: `tool-${index}`,
    toolName: result.toolName,
    resultRaw: JSON.stringify(result),
    resultParsed: {
      toolName: result.toolName,
      status: result.status,
      summary: result.summary,
      governingMargin: result.governingMargin,
      component: text(data.component),
      governingMode: text(data.governingMode),
      checks: Array.isArray(data.checks) ? data.checks : undefined,
      calculationSteps: result.calculationSteps,
      data: result.data,
    },
  };
}

export interface ChatReply {
  content: string;
  toolExecutions: ReturnType<typeof toClientExecution>[];
  localToolRequest?: { toolName: 'run_fea'; args: Record<string, unknown>; priorTools: PriorToolCall[] };
}

export function replyFromResponse(response: StressAnalystResponse): ChatReply {
  if (response.type === 'flagged_for_review') {
    const detail = response.question.trim();
    const content = detail
      ? `I couldn't finish this one with the tools I have (${detail}). A stress engineer should take a closer look.`
      : 'I couldn\'t finish this one with the tools I have, so it needs a stress engineer to look at it.';
    return { content, toolExecutions: [] };
  }
  if (response.type === 'local_tool_request') {
    return {
      content: '',
      toolExecutions: response.toolExecutions.map(toClientExecution),
      localToolRequest: { toolName: response.toolName, args: response.args, priorTools: response.priorTools },
    };
  }
  return { content: response.answer, toolExecutions: response.toolExecutions.map(toClientExecution) };
}

export type AnalystLoop = (messages: ChatMessage[], options: LoopOptions) => Promise<StressAnalystResponse>;

export async function runChat(body: ChatRequestBody, loop: AnalystLoop): Promise<ChatReply> {
  const options: LoopOptions = {};
  if (body.localFea) options.localFea = true;
  if (body.localToolResult) options.localToolResult = body.localToolResult;
  const response = await loop([...body.history, { role: 'user', content: body.message }], options);
  return replyFromResponse(response);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part as string);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('Request body is too large.');
    parts.push(buffer);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
}

export interface ChatHandlerDeps {
  loop: AnalystLoop;
  accessCode: () => string | undefined;
}

export function createChatHttpHandler(deps: ChatHandlerDeps) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'Use POST.' });
      return;
    }

    const access = checkAccess(req.headers.authorization, deps.accessCode());
    if (!access.ok) {
      sendJson(res, access.status, { error: access.error });
      return;
    }

    let parsed: ParseResult;
    try {
      parsed = parseChatBody(await readJson(req));
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Bad request.' });
      return;
    }
    if (!parsed.ok) {
      sendJson(res, 400, { error: parsed.error });
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    // FEA runs can take minutes; a comment line keeps proxies from closing a quiet connection.
    const keepalive = setInterval(() => res.write(': working\n\n'), KEEPALIVE_MS);

    try {
      if (parsed.body.conversationId) send({ conversationId: parsed.body.conversationId });
      const reply = await runChat(parsed.body, deps.loop);
      if (reply.toolExecutions.length > 0) send({ toolExecutions: reply.toolExecutions });
      if (reply.localToolRequest) send({ localToolRequest: reply.localToolRequest });
      else send({ chunk: reply.content });
    } catch (error) {
      console.error('[stress-analyst/chat] Analyst run failed:', error);
      send({ error: error instanceof Error ? error.message : 'The analyst run failed.' });
    } finally {
      clearInterval(keepalive);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  };
}
