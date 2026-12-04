import type {
  ChatMessage,
  FeaField,
  MessageAttachment,
  ReportStepStatus,
  StressToolExecution,
} from '../types';
import {
  listStoredAnalyses,
  readStoredAnalysis,
  responseLooksLikeHtml,
  saveStoredAnalysis,
} from './analysisStorage';
import { checkLocalSolver, formatLocalSolverHelpMarkdown, runOnLocalSolver } from './localSolver';

const API_URL: string = import.meta.env.VITE_API_URL ?? '';
const API_BEARER_TOKEN: string = import.meta.env.VITE_API_BEARER_TOKEN ?? '';
const WORKSPACE_ID: string = import.meta.env.VITE_WORKSPACE_ID ?? 'default';
const STRESS_ANALYST_BASE = '/api/stress-analyst';

let activeConversationId: string | null = null;

function createConversationId(): string {
  return `conv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function url(path: string): string {
  if (!API_URL) return path;
  return `${API_URL.replace(/\/$/, '')}${path}`;
}

const ACCESS_CODE_KEY = 'stress-analyst-access-code';

/** The chat endpoint on Vercel asks for an access code; the page asks for it once and keeps it on this device. */
function readAccessCode(): string {
  try {
    return window.localStorage.getItem(ACCESS_CODE_KEY) ?? '';
  } catch {
    return '';
  }
}

function askForAccessCode(): string {
  const code = (window.prompt('Enter the Stress Analyst access code') ?? '').trim();
  try {
    if (code) window.localStorage.setItem(ACCESS_CODE_KEY, code);
    else window.localStorage.removeItem(ACCESS_CODE_KEY);
  } catch {
    // Storage blocked: the code still works for this request.
  }
  return code;
}

function authHeaders(init?: HeadersInit, accessCode = readAccessCode()): Headers {
  const headers = new Headers(init);
  const token = accessCode || API_BEARER_TOKEN;
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

interface StressStreamEvent {
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  chunk?: string;
  done?: boolean;
  error?: string;
  toolExecutions?: StressToolExecution[];
  localToolRequest?: LocalToolRequest;
  [key: string]: unknown;
}

interface LocalToolRequest {
  toolName: 'run_fea';
  args: Record<string, unknown>;
  priorTools?: Array<Record<string, unknown>>;
}

interface StressChatResult {
  conversationId?: string;
  messageId?: string;
  content: string;
  toolExecutions?: StressToolExecution[];
  localToolRequest?: LocalToolRequest;
}

/** Each message may run at most this many FEA jobs on the local solver. */
const MAX_LOCAL_RUNS = 3;

interface ProgressiveToolResultEvent {
  __toolResult: true;
  execution: StressToolExecution;
}

function tryParseJsonObject(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function containsCircularPlaceholder(value: unknown): boolean {
  if (value === '[Circular]') return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsCircularPlaceholder);
  return Object.values(value as Record<string, unknown>).some(containsCircularPlaceholder);
}

function sanitizeRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = tryParseJsonObject(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  if (containsCircularPlaceholder(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function normalizeExecution(execution: StressToolExecution): StressToolExecution {
  if (!execution || typeof execution !== 'object') return execution;

  let next: StressToolExecution = execution;

  const parsedArgs = sanitizeRecord(execution.arguments);
  if (parsedArgs) {
    next = { ...next, arguments: parsedArgs };
  } else if (containsCircularPlaceholder(execution.arguments)) {
    const { arguments: _arguments, ...rest } = next;
    next = rest;
  }

  const resultParsed = next.resultParsed;
  if (resultParsed && typeof resultParsed === 'object') {
    const parsedInputs = sanitizeRecord(resultParsed.inputs);
    if (parsedInputs) {
      next = {
        ...next,
        resultParsed: {
          ...resultParsed,
          inputs: parsedInputs,
        },
      };
    } else if (containsCircularPlaceholder(resultParsed.inputs)) {
      const { inputs: _inputs, ...restResult } = resultParsed;
      next = {
        ...next,
        resultParsed: restResult,
      };
    }
  }

  return next;
}

interface ProgressivePlanReadyEvent {
  __planReady: true;
  plan: any;
}

interface ProgressiveStepStatusEvent {
  __stepStatus: true;
  current: string;
  completed: number;
  total: number;
}

function handleProgressiveChunk(
  chunk: string,
  onToolResult?: (execution: StressToolExecution) => void,
  onPlanReady?: (plan: any) => void,
  onStepStatus?: (status: ReportStepStatus) => void,
): boolean {
  if (!chunk.includes('__toolResult') && !chunk.includes('__planReady') && !chunk.includes('__stepStatus')) {
    return false;
  }

  try {
    const event = JSON.parse(chunk) as Partial<
      ProgressiveToolResultEvent & ProgressivePlanReadyEvent & ProgressiveStepStatusEvent
    >;
    if (event.__toolResult && event.execution) {
      onToolResult?.(normalizeExecution(event.execution));
      return true;
    }
    if (event.__planReady) {
      onPlanReady?.(event.plan);
      return true;
    }
    if (
      event.__stepStatus
      && typeof event.current === 'string'
      && typeof event.completed === 'number'
      && typeof event.total === 'number'
    ) {
      onStepStatus?.({
        current: event.current,
        completed: event.completed,
        total: event.total,
      });
      return true;
    }
  } catch {
    // Ignore malformed control chunks.
  }

  // Control chunks should never flow into markdown/text processing.
  return true;
}

async function postStressChat(body: {
  message: string;
  history?: Array<{ role: string; content: string }>;
  conversationId?: string;
  workspaceId?: string;
  attachment?: MessageAttachment;
  localFea?: boolean;
  localToolResult?: LocalToolRequest & { reply: Record<string, unknown> };
  onToolResult?: (execution: StressToolExecution) => void;
  onPlanReady?: (plan: any) => void;
  onStepStatus?: (status: ReportStepStatus) => void;
}): Promise<StressChatResult> {
  const request = (accessCode?: string) =>
    fetch(url(`${STRESS_ANALYST_BASE}/chat`), {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }, accessCode),
      body: JSON.stringify(body),
    });
  let res = await request();
  if (res.status === 401) {
    const code = askForAccessCode();
    if (code) res = await request(code);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`API ${res.status}: ${text || res.statusText}`);
  }
  if (!res.body) {
    throw new Error('Missing SSE response body from stress analyst endpoint');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let conversationId = body.conversationId;
  let messageId: string | undefined;
  let toolExecutions: StressToolExecution[] | undefined;
  let localToolRequest: LocalToolRequest | undefined;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';

    for (const eventBlock of parts) {
      const dataLines = eventBlock
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6));

      if (dataLines.length === 0) continue;
      const data = dataLines.join('\n').trim();
      if (!data || data === '[DONE]') continue;

      let parsed: StressStreamEvent;
      try {
        parsed = JSON.parse(data) as StressStreamEvent;
      } catch {
        continue;
      }

      if (parsed.error) throw new Error(parsed.error);
      if (parsed.conversationId) conversationId = parsed.conversationId;
      if (parsed.messageId) messageId = parsed.messageId;
      if (typeof parsed.chunk === 'string') {
        const chunk = parsed.chunk;
        const handledProgressiveChunk = handleProgressiveChunk(
          chunk,
          body.onToolResult,
          body.onPlanReady,
          body.onStepStatus,
        );
        if (handledProgressiveChunk) {
          continue;
        }

        content += chunk;
      }
      if (Array.isArray(parsed.toolExecutions)) {
        toolExecutions = parsed.toolExecutions.map(normalizeExecution);
      }
      const local = parsed.localToolRequest;
      if (local && local.toolName === 'run_fea' && local.args && typeof local.args === 'object') {
        localToolRequest = {
          toolName: 'run_fea',
          args: local.args,
          priorTools: Array.isArray(local.priorTools) ? local.priorTools : [],
        };
      }
    }
  }

  return { conversationId, messageId, content: content.trim(), toolExecutions, localToolRequest };
}

export interface StressWorkspaceFile {
  path: string;
  size: number;
  name: string;
  savedAt?: string;
  analysisType?: string;
  slug?: string;
}

const ANALYSIS_FOLDER = 'analyses';

function parseAnalysisFilename(path: string): { name: string; savedAt?: string; analysisType?: string; slug?: string } {
  const base = path.replace(/^analyses\//, '');
  const name = base;
  const withoutExt = base.replace(/\.json$/i, '');
  const match = withoutExt.match(/^analysis_(\d{8}T\d{6})_([a-z0-9]+)_(.+)$/i);
  if (!match) return { name };
  const [, compact, analysisType, slug] = match;
  const iso = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${compact.slice(13, 15)}`;
  return { name, savedAt: iso, analysisType, slug };
}

function buildAnalysisFilename(date: Date, analysisType: string, slug: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const compact =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const cleanType = analysisType.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'analysis';
  const cleanSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'report';
  return `analysis_${compact}_${cleanType}_${cleanSlug}.json`;
}

export function makeAnalysisFilename(analysisType: string, slug: string, date: Date = new Date()): string {
  return buildAnalysisFilename(date, analysisType, slug);
}

function resolveWorkspaceId(workspaceId?: string): string {
  return workspaceId ?? WORKSPACE_ID;
}

function mapAnalysisFiles(files: Array<{ path: string; size: number }>): StressWorkspaceFile[] {
  return files
    .filter((f) => f.path.startsWith(`${ANALYSIS_FOLDER}/`))
    .map((f) => ({ path: f.path, size: f.size, ...parseAnalysisFilename(f.path) }))
    .sort((a, b) => {
      const aKey = a.savedAt ?? a.name;
      const bKey = b.savedAt ?? b.name;
      return bKey.localeCompare(aKey);
    });
}

async function tryListFromServer(workspaceId: string): Promise<StressWorkspaceFile[] | null> {
  try {
    const res = await fetch(
      url(`${STRESS_ANALYST_BASE}/workspaces/${encodeURIComponent(workspaceId)}/files`),
      { headers: authHeaders() },
    );
    const text = await res.text().catch(() => '');
    if (!res.ok || responseLooksLikeHtml(res, text)) return null;
    try {
      const payload = JSON.parse(text) as { files?: Array<{ path: string; size: number }> };
      return mapAnalysisFiles(payload.files ?? []);
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

export async function listAnalysisFiles(workspaceId?: string): Promise<StressWorkspaceFile[]> {
  const id = resolveWorkspaceId(workspaceId);
  const remote = await tryListFromServer(id);
  if (remote) return remote;
  return listStoredAnalyses((path) => parseAnalysisFilename(path));
}

export async function readAnalysisFile(path: string, workspaceId?: string): Promise<string> {
  const id = resolveWorkspaceId(workspaceId);
  const params = new URLSearchParams({ path });
  try {
    const res = await fetch(
      url(`${STRESS_ANALYST_BASE}/workspaces/${encodeURIComponent(id)}/file?${params.toString()}`),
      { headers: authHeaders() },
    );
    const text = await res.text().catch(() => '');
    if (res.ok && !responseLooksLikeHtml(res, text)) return text;
    try {
      return readStoredAnalysis(path);
    } catch {
      throw new Error(`Failed to read file: ${res.status} ${text.slice(0, 120) || res.statusText}`);
    }
  } catch (error) {
    try {
      return readStoredAnalysis(path);
    } catch {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}

export async function saveAnalysisFile(
  filename: string,
  content: string,
  workspaceId?: string,
): Promise<StressWorkspaceFile> {
  const id = resolveWorkspaceId(workspaceId);
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'application/json' }), filename);
  form.append('folder', ANALYSIS_FOLDER);
  try {
    const res = await fetch(
      url(`${STRESS_ANALYST_BASE}/workspaces/${encodeURIComponent(id)}/files/upload`),
      { method: 'POST', headers: authHeaders(), body: form },
    );
    const text = await res.text().catch(() => '');
    if (res.ok && !responseLooksLikeHtml(res, text)) {
      try {
        const payload = JSON.parse(text) as { file: { path: string; size: number } };
        return {
          path: payload.file.path,
          size: payload.file.size,
          ...parseAnalysisFilename(payload.file.path),
        };
      } catch {
        // Fall through to device storage.
      }
    }
  } catch {
    // Fall through to device storage.
  }
  const path = `${ANALYSIS_FOLDER}/${filename}`;
  const saved = saveStoredAnalysis(path, content);
  return { ...saved, ...parseAnalysisFilename(path) };
}

function executionNeedsLocalSolver(execution: StressToolExecution): boolean {
  const parsed = execution.resultParsed;
  if (!parsed || parsed.toolName !== 'run_fea') return false;
  const data = parsed.data && typeof parsed.data === 'object'
    ? (parsed.data as Record<string, unknown>)
    : undefined;
  const err = data?.error;
  if (err === 'local solver not running') return true;
  const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
  return summary.includes('StressAnalystSolver.exe') || summary.includes('local solver');
}

function applyLocalSolverGuidance(
  result: StressChatResult,
  solverRunning: boolean,
): StressChatResult {
  if (solverRunning) {
    const solverFailed = result.toolExecutions?.some((execution) => {
      const raw = execution.resultRaw ?? '';
      return raw.includes('localSolverUnreachable') || raw.includes('local solver stopped answering');
    });
    if (solverFailed) {
      return { ...result, content: formatLocalSolverHelpMarkdown() };
    }
    return result;
  }
  if (result.toolExecutions?.some(executionNeedsLocalSolver)) {
    return { ...result, content: formatLocalSolverHelpMarkdown() };
  }
  return result;
}

/**
 * FEA fields (surface mesh + nodal results) by run id. The solver's reply carries one for the 3D view, but it is large
 * and of no use to the analyst, so it is taken off the reply here and never sent to our server or the model.
 * Fields live only in this page; a saved analysis reopened later has none.
 */
const MAX_STORED_FEA_FIELDS = 12;
const feaFields = new Map<string, FeaField>();
const feaFieldListeners = new Set<() => void>();

function isFeaField(value: unknown): value is FeaField {
  if (!value || typeof value !== 'object') return false;
  const field = value as Partial<FeaField>;
  return field.version === 1
    && Array.isArray(field.nodes)
    && Array.isArray(field.triangles)
    && Array.isArray(field.von_mises_psi)
    && Array.isArray(field.displacement_in)
    && field.nodes.length > 0
    && field.von_mises_psi.length === field.nodes.length
    && field.displacement_in.length === field.nodes.length;
}

/** Returns the reply without its `field`, keeping a valid field on the page under results.run_id. */
function keepFeaFieldOnPage(reply: Record<string, unknown>): Record<string, unknown> {
  if (!('field' in reply)) return reply;
  const { field, ...forServer } = reply;
  const results = reply.results && typeof reply.results === 'object'
    ? (reply.results as Record<string, unknown>)
    : undefined;
  const runId = typeof results?.run_id === 'string' ? results.run_id : '';
  if (runId && isFeaField(field)) {
    feaFields.delete(runId);
    feaFields.set(runId, field);
    while (feaFields.size > MAX_STORED_FEA_FIELDS) {
      const oldest = feaFields.keys().next().value;
      if (oldest === undefined) break;
      feaFields.delete(oldest);
    }
    feaFieldListeners.forEach((listener) => listener());
  }
  return forServer;
}

export function getFeaField(runId: string | undefined): FeaField | undefined {
  return runId ? feaFields.get(runId) : undefined;
}

export function subscribeFeaFields(listener: () => void): () => void {
  feaFieldListeners.add(listener);
  return () => {
    feaFieldListeners.delete(listener);
  };
}

export async function sendChatMessage(
  history: ChatMessage[],
  message: string,
  attachment?: MessageAttachment,
  onToolResult?: (execution: StressToolExecution) => void,
  onPlanReady?: (plan: any) => void,
  onStepStatus?: (status: ReportStepStatus) => void,
): Promise<ChatMessage> {
  const baseBody = {
    message,
    history: history
      .filter((entry) => entry.role === 'user' || entry.role === 'assistant')
      .map((entry) => ({ role: entry.role, content: entry.content })),
    conversationId: activeConversationId ?? undefined,
    workspaceId: WORKSPACE_ID,
    attachment,
    onToolResult,
    onPlanReady,
    onStepStatus,
  };
  const solverStatus = await checkLocalSolver();
  const localFea = solverStatus.running;
  let result = await postStressChat({ ...baseBody, localFea });
  // The analyst asked for an FEA run on this PC: run it on the local solver and send the turn again with the reply.
  const earlierExecutions: StressToolExecution[] = [];
  for (let run = 0; result.localToolRequest && run < MAX_LOCAL_RUNS; run += 1) {
    earlierExecutions.push(...(result.toolExecutions ?? []));
    const { toolName, args, priorTools } = result.localToolRequest;
    const reply = keepFeaFieldOnPage(await runOnLocalSolver(args));
    result = await postStressChat({ ...baseBody, localFea, localToolResult: { toolName, args, reply, priorTools } });
  }
  if (earlierExecutions.length) {
    result = { ...result, toolExecutions: [...earlierExecutions, ...(result.toolExecutions ?? [])] };
  }

  result = applyLocalSolverGuidance(result, localFea);

  if (result.conversationId) {
    activeConversationId = result.conversationId;
  }

  const content = result.content.trim()
    || (result.localToolRequest && !localFea ? formatLocalSolverHelpMarkdown() : '')
    || 'No response returned from stress analyst.';

  return {
    id: result.messageId ?? `assistant-${Date.now().toString(36)}`,
    role: 'assistant',
    content,
    timestamp: new Date().toISOString(),
    toolExecutions: result.toolExecutions,
  };
}

export function resetChatConversation(): string {
  activeConversationId = createConversationId();
  return activeConversationId;
}

export { API_URL };
