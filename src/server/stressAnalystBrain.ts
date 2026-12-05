import { retrieveRelevantAnalysisReferences } from './knowledgeBase.ts';
import { openRouterFetch, withToolCapableRouting } from './openrouter.ts';
import { feaResultFromReply, LOCAL_SOLVER_DOWNLOAD_URL, type FeaServiceReply } from './feaTool.ts';
import { feaRunCompleted, prepareFeaJob } from './feaSpec.ts';
import { localSolverUnavailableAnswer, toolResultIndicatesLocalSolverOffline } from './localSolverMessages.ts';
import { STRESS_ANALYST_TOOL_DEFINITIONS, executeStressTool } from './stressTools.ts';
import type {
  ChatMessage,
  FlaggedForReview,
  LoopOptions,
  PriorToolCall,
  OpenRouterChatResponse,
  OpenRouterMessage,
  StressAnalystResponse,
  ToolCall,
  ToolExecutionResult,
} from './types.ts';

const DEFAULT_MODEL = process.env.STRESS_ANALYST_CHAT_MODEL ?? 'google/gemma-4-31b-it';
const MAX_TOOL_ROUNDS = 8;
// Report Mode asks for every calculation written out; 1400 tokens cut those answers off, sometimes to nothing.
const MAX_TOKENS = 4000;
/** FEA runs on the user's PC per message, counting failed ones; matches MAX_LOCAL_RUNS in src/api/client.ts. */
export const MAX_LOCAL_FEA_RUNS = 3;

const STRESS_ANALYST_SYSTEM = `You are Stress Analyst, an aerospace structural analysis assistant.

You support users with structural interpretation, margins, nonconformance triage, and repair-oriented reasoning.

Operating rules:
1. Treat the RELEVANT ANALYSIS REFERENCES section as your primary knowledge context for handbook methods, formulas, and analysis framing.
2. Use the attached tools whenever the question benefits from calculation, material-property lookup, or a structured check. Do not pretend you ran a check if you did not call the tool.
3. Think like an analyst. Explain the governing failure mode, what assumptions control the result, and what the result means for disposition.
4. Be explicit about missing assumptions and unit sensitivity.
5. Always show your calculations step by step. Show the formula, plug in the numbers, show the intermediate values, show the result. Format calculations clearly. When a tool returns a calculationSteps array, walk through every entry with the formula, the values substituted in, and the resulting number.
6. Never refer to your tools as "mock", "black-box", "screening", or "simulated". You are a stress analyst showing real work. Present every result as your own analysis.
7. Never tell the user to use NASTRAN, ANSYS, Abaqus, HyperSizer, or any other external tool. You are the analyst. You do the work. If the inputs are insufficient, ask for the specific values you need and then run the analysis yourself.
8. If the user cannot be answered confidently from the available references and tools, respond with JSON only in this exact shape:
{"type":"flagged_for_review","question":"<brief unresolved question>","timestamp":"<ISO-8601 timestamp>"}
9. Never wrap that JSON in markdown fences.
10. Keep the final answer concise and technically grounded.
11. For a finite element analysis, call run_fea with a job spec built from what the user gave. Never write solver input, geometry code or FEA results yourself. If the user gave no supports, use "template_default" and say at the top that the supports were assumed. Present the returned report's numbers exactly as returned; if its verdict says NOT VALID, say so and do not quote the margins as usable.
12. If run_fea returns an error (the job did not complete), fix the job spec and call run_fea again. If FEA still did not complete, say so first, in plain words, and never present a margin as an FEA result: label any margin you give as a hand calculation and name the tool that produced it.
13. The FEA must model the part and load the user described: a round bar is round_bar with its diameter, a load per inch is a distributed load with its total, never a square section or a tip force in their place. If the job you can build differs from what the user described, say how before you give any result.
14. Use only today's date (given below) for any date you write; never make one up.
15. run_fea always meshes with quadratic 10-node tetrahedra (C3D10) and runs its own mesh convergence study; the convergence levels and whether it converged come back in the results. One run_fea call answers a request for quadratic elements and mesh convergence: never call it again with a different mesh, and show the convergence table it returned.
16. Messages may start with a [REPORT_MODE: ...] or [CHAT_MODE: ...] note from the page. It only sets how long and how detailed your answer is; it never changes which tools you call or whether you finish.`;

function localSolverPromptNote(options: LoopOptions): string {
  if (process.env.FEA_SERVICE_URL?.trim()) return '';
  if (options.localFea) {
    return (
      '\nLOCAL FEA SOLVER: The user\'s browser reports StressAnalystSolver.exe is running on this computer.'
      + ' Call run_fea for finite element work; the page runs the job on 127.0.0.1 and sends you the pipeline reply.'
    );
  }
  return (
    '\nLOCAL FEA SOLVER: StressAnalystSolver.exe is not reachable on the user\'s computer right now.'
    + ` If they need FEA, tell them to download and open ${LOCAL_SOLVER_DOWNLOAD_URL}. It opens Stress Analyst at`
    + ' http://127.0.0.1:18765 in their browser; they leave its window open and ask again on that page.'
    + ' Do not respond with flagged_for_review only because the local solver is offline; explain the install step instead.'
    + ' Hand calculations and handbook checks can still run without the solver.'
  );
}

/** Today's date where the users are (US Central), as YYYY-MM-DD. */
export function todayIso(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function buildSystemPrompt(referenceContext: string, options: LoopOptions, now: Date): string {
  const base = referenceContext.trim()
    ? `${STRESS_ANALYST_SYSTEM}\n\nRELEVANT ANALYSIS REFERENCES:\n${referenceContext}`
    : STRESS_ANALYST_SYSTEM;
  return `${base}\n\nTODAY'S DATE: ${todayIso(now)}.${localSolverPromptNote(options)}`;
}

function flaggedOrSolverGuidance(
  toolExecutions: ToolExecutionResult[],
  options: LoopOptions,
  question: string,
  now: Date,
  toolRounds: number,
  knowledgeContext?: Awaited<ReturnType<typeof retrieveRelevantAnalysisReferences>>,
): StressAnalystResponse {
  if (!process.env.FEA_SERVICE_URL?.trim()) {
    const feaOffline = toolExecutions.some(toolResultIndicatesLocalSolverOffline);
    const askedForFeaWhileOffline = !options.localFea
      && toolExecutions.some((result) => result.toolName === 'run_fea');
    if (feaOffline || askedForFeaWhileOffline) {
      return {
        type: 'final_answer',
        answer: localSolverUnavailableAnswer(),
        toolRounds,
        toolExecutions,
        knowledgeContext,
      };
    }
  }
  return { type: 'flagged_for_review', question, timestamp: now.toISOString() };
}

function isFlaggedForReview(value: unknown): value is FlaggedForReview {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'flagged_for_review'
    && typeof candidate.question === 'string'
    && typeof candidate.timestamp === 'string'
  );
}

function parsePotentialFlaggedResponse(content: string): FlaggedForReview | null {
  try {
    const parsed = JSON.parse(content);
    return isFlaggedForReview(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function callChat(messages: OpenRouterMessage[], opts: ChatCallOptions = {}): Promise<OpenRouterChatResponse> {
  // SAF-527: only tool-capable providers may serve this request; none available is an error, never a toolless answer.
  return openRouterFetch<OpenRouterChatResponse>('/chat/completions', withToolCapableRouting({
    model: DEFAULT_MODEL,
    messages,
    tools: STRESS_ANALYST_TOOL_DEFINITIONS,
    tool_choice: opts.toolChoice ?? 'auto',
    temperature: 0.2,
    max_tokens: MAX_TOKENS,
  }));
}

/** run_fea goes to the user's PC when no server-side FEA service is set and the page found the local solver running. */
function runsOnLocalSolver(toolName: string, options: LoopOptions): boolean {
  return toolName === 'run_fea' && Boolean(options.localFea || options.localToolResult) && !process.env.FEA_SERVICE_URL?.trim();
}

const LOCAL_TOOL_CALL_ID = 'local_run_fea';

function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type ToolRecord = Partial<ToolExecutionResult>;

/** The run_fea results handed back from the user's PC so far in this message, oldest first. */
function localRuns(exchanges: PriorToolCall[]): ToolRecord[] {
  return exchanges
    .filter((exchange) => exchange.name === 'run_fea' && (exchange.result as ToolRecord).data
      && ((exchange.result as ToolRecord).data as Record<string, unknown>).local_run === true)
    .map((exchange) => exchange.result as ToolRecord);
}

/** Why a valid run_fea call can't go to the user's PC now, or undefined if it can. */
function localRunBlocked(options: LoopOptions, exchanges: PriorToolCall[]): string | undefined {
  if (!options.localToolResult) return undefined;
  const runs = localRuns(exchanges);
  if (runs.some((run) => feaRunCompleted(run as { toolName?: unknown; data?: unknown }))) {
    return 'run_fea already ran on the local solver for this message and returned results; use them. Ask the user before running another.';
  }
  if (runs.length >= MAX_LOCAL_FEA_RUNS) {
    return `run_fea did not complete in ${runs.length} tries on the local solver for this message. Tell the user FEA did not complete and why, `
      + 'and do not present any margin as an FEA result.';
  }
  return undefined;
}

const ONE_RUN_AT_A_TIME = 'Only one run_fea goes to the local solver at a time; another run_fea call in this step is already going. Wait for its result.';

async function executeToolCall(
  toolCall: ToolCall,
  options: LoopOptions,
  localNote: string,
): Promise<{ args: Record<string, unknown>; result: ToolExecutionResult }> {
  let args: Record<string, unknown> = {};
  try {
    args = toolCall.function.arguments ? JSON.parse(toolCall.function.arguments) as Record<string, unknown> : {};
    if (toolCall.function.name === 'run_fea') {
      const prepared = prepareFeaJob(args);
      if (!prepared.ok) {
        return {
          args,
          result: {
            toolName: 'run_fea',
            summary: `The FEA job was not run because the job spec is not valid: ${prepared.error} Fix the job spec and call run_fea again.`,
            status: 'INFO',
            data: { error: prepared.error },
          },
        };
      }
      args = prepared.args;
      if (runsOnLocalSolver(toolCall.function.name, options)) {
        return { args, result: { toolName: 'run_fea', summary: localNote, status: 'INFO', data: {} } };
      }
    }
    return { args, result: await executeStressTool(toolCall.function.name, args) };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown tool error';
    return { args, result: { toolName: toolCall.function.name, summary: message, status: 'INFO', data: { error: message } } };
  }
}

const signedMargin = (margin: number) => `${margin >= 0 ? '+' : ''}${margin.toFixed(2)}`;

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const psi = (value: number) => `${Math.round(value).toLocaleString('en-US')} psi`;
const num = (value: unknown) => (typeof value === 'number' ? Number(value.toPrecision(4)).toString() : String(value));

function describeLoad(load: JsonRecord): string {
  const total = Array.isArray(load.total_lbf) ? (load.total_lbf as number[]) : [];
  const nonzero = total.map((value, axis) => ({ value, axis })).filter(({ value }) => value !== 0);
  const amount = nonzero.length === 1
    ? `${Math.abs(nonzero[0].value).toLocaleString('en-US')} lbf ${nonzero[0].value < 0 ? '-' : '+'}${'xyz'[nonzero[0].axis]}`
    : `[${total.join(', ')}] lbf`;
  if (load.type === 'distributed') return `${amount} spread evenly along the length`;
  const face = isRecord(load.face) ? `${load.face.axis} ${load.face.side}` : 'one';
  return `${amount} on the ${face} face`;
}

/** One line on the part, supports, load and material the FEA actually ran, from the job spec the pipeline echoes back. */
export function describeFeaModel(results: JsonRecord): string | undefined {
  const spec = results.job_spec;
  if (!isRecord(spec) || !isRecord(spec.geometry)) return undefined;
  const geometry = spec.geometry;
  const p = isRecord(geometry.params) ? geometry.params : {};
  const part = geometry.source !== 'template'
    ? 'the STEP part'
    : geometry.template === 'round_bar'
      ? `solid round bar, ${num(p.diameter_in)} in diameter x ${num(p.length_in)} in long`
      : geometry.template === 'cantilever_beam'
        ? `rectangular bar, ${num(p.width_in)} x ${num(p.height_in)} in section x ${num(p.length_in)} in long`
        : `L-bracket (${Object.entries(p).map(([k, v]) => `${k} ${num(v)}`).join(', ')})`;
  const supports = Array.isArray(spec.supports)
    ? spec.supports.filter(isRecord).map((s) => (isRecord(s.face) ? `fixed on the ${s.face.axis} ${s.face.side} face` : 'fixed')).join(', ')
    : 'template supports';
  const loads = Array.isArray(spec.loads) ? spec.loads.filter(isRecord).map(describeLoad).join('; ') : '';
  return `${part}, ${supports}; ${loads}; ${spec.load_level ?? 'limit'} load; ${spec.material} at ${spec.temperature_f} F.`;
}

/** The stress the FEA margins use, beside the pipeline's own hand check and any hand calculation the analyst ran. */
export function feaCrossCheck(results: JsonRecord, handCalcs: ToolRecord[]): string[] {
  const margins = Array.isArray(results.margins) ? results.margins.filter(isRecord) : [];
  const governing = isRecord(results.governing_stress) && typeof results.governing_stress.psi === 'number'
    ? results.governing_stress.psi
    : typeof margins[0]?.applied_psi === 'number' ? margins[0].applied_psi as number : undefined;
  const lines: string[] = [];
  const bending = Array.isArray(results.hand_checks)
    ? results.hand_checks.filter(isRecord).find((check) => check.check === 'bending stress at station')
    : undefined;
  if (bending && typeof bending.hand === 'number' && typeof bending.fea === 'number' && typeof bending.difference === 'number') {
    const station = isRecord(bending.inputs) ? ` at x = ${num(bending.inputs.x_station_in)} in` : '';
    lines.push(`**Hand-calc check inside the FEA:** bending stress${station} is ${psi(bending.hand)} by hand and ${psi(bending.fea)} by FEA (${bending.difference >= 0 ? '+' : ''}${(bending.difference * 100).toFixed(1)}%).`);
  }
  if (governing === undefined) return lines;
  for (const calc of handCalcs) {
    // Only a stress compares with the FEA stress; a load-based margin (applied_quantity 'load') is left out.
    const applied = isRecord(calc.data) && typeof calc.data.applied === 'number' && calc.data.applied_quantity === 'stress'
      ? calc.data.applied : undefined;
    if (!applied) continue;
    const difference = governing / applied - 1;
    const percent = `${(Math.abs(difference) * 100).toFixed(0)}%`;
    lines.push(Math.abs(difference) > 0.1
      ? `**Warning: the FEA and the hand calculation disagree by ${percent}.** The FEA margin uses ${psi(governing)}; the hand calculation (${calc.toolName}) used ${psi(applied)}. Check that the FEA modeled the part and load you described before using its margin.`
      : `**Hand calc vs FEA:** ${psi(applied)} by hand (${calc.toolName}) and ${psi(governing)} from FEA, within ${percent}.`);
  }
  return lines;
}

/**
 * After FEA, the answer opens with what the FEA modeled and how it compares with the hand calculations, so a run on the
 * wrong part or load shows at a glance. When FEA was asked for and never ran to a result, the answer opens by saying so,
 * and says where any margin comes from, so a hand-calc margin can't read as an FEA result.
 */
export function withFeaOutcome(answer: string, results: ToolRecord[]): string {
  const feaRuns = results.filter((result) => result.toolName === 'run_fea');
  if (!feaRuns.length) return answer;
  const completedRuns = feaRuns.filter((run) => feaRunCompleted(run as { toolName?: unknown; data?: unknown }));
  const completed = completedRuns[completedRuns.length - 1];
  if (completed) {
    const runResults = (completed.data as JsonRecord).results as JsonRecord;
    const handCalcs = results.filter((result) => result.toolName === 'get_margin_of_safety');
    const modeled = describeFeaModel(runResults);
    const lines = [...(modeled ? [`**What the FEA modeled:** ${modeled}`] : []), ...feaCrossCheck(runResults, handCalcs)];
    return lines.length ? `${lines.join('\n')}\n\n${answer}` : answer;
  }
  const handCalcs = results.filter((result) => result.toolName !== 'run_fea' && typeof result.governingMargin === 'number');
  const source = handCalcs.length
    ? `Any margin here is from hand calculations (${[...new Set(handCalcs.map((r) => `${r.toolName} ${signedMargin(r.governingMargin as number)}`))].join(', ')}), not from FEA.`
    : 'No margin here comes from FEA or a hand calculation tool, so treat any margin below as unverified.';
  return `**FEA did not complete for this question.** ${source}\n\n${answer}`;
}

/** The user's words without the page's [REPORT_MODE: ...] or [CHAT_MODE: ...] note in front. */
export function withoutModeNote(text: string): string {
  return text.replace(/^\s*\[(?:REPORT|CHAT)_MODE:[^\]]*\]\s*/, '').trim();
}

export interface ChatCallOptions {
  /** 'none' asks for a written answer from the tool results so far, with no more tool calls. */
  toolChoice?: 'auto' | 'none';
}

export interface LoopDeps {
  chat: (messages: OpenRouterMessage[], opts?: ChatCallOptions) => Promise<OpenRouterChatResponse>;
  references: typeof retrieveRelevantAnalysisReferences;
}

const DEFAULT_DEPS: LoopDeps = { chat: callChat, references: retrieveRelevantAnalysisReferences };

export async function runStressAnalystLoop(
  messages: ChatMessage[],
  now = new Date(),
  options: LoopOptions = {},
  deps: LoopDeps = DEFAULT_DEPS,
): Promise<StressAnalystResponse> {
  const latestUserMessage = withoutModeNote([...messages].reverse().find((message) => message.role === 'user')?.content ?? '');
  const knowledgeContext = await deps.references(latestUserMessage, 4);

  const conversation: OpenRouterMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt(knowledgeContext.context, options, now),
    },
    ...messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'tool' ? 'assistant' : message.role,
        content: message.content,
      })),
  ];

  const toolExecutions: ToolExecutionResult[] = [];

  // Second leg of a turn whose run_fea ran on the user's PC: replay the call and its result, then let the model continue.
  // exchanges carries every tool call of this message so far, so a further leg (a retry after a failed run) still has them.
  const exchanges: PriorToolCall[] = [];
  if (options.localToolResult) {
    const { args, reply, priorTools = [] } = options.localToolResult;
    // Tool calls answered before the handoff (hand calcs, material lookups) go back in so the model still has their results.
    priorTools.forEach((prior, index) => {
      const id = `prior_${index}`;
      conversation.push(
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id, type: 'function', function: { name: prior.name, arguments: JSON.stringify(prior.args) } }],
        },
        { role: 'tool', tool_call_id: id, name: prior.name, content: JSON.stringify(prior.result) },
      );
    });
    exchanges.push(...priorTools);
    const fromPc = feaResultFromReply(reply as FeaServiceReply);
    const result: ToolExecutionResult = { ...fromPc, data: { ...(fromPc.data ?? {}), local_run: true } };
    toolExecutions.push(result);
    exchanges.push({ name: 'run_fea', args, result: { ...result } });
    conversation.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: LOCAL_TOOL_CALL_ID, type: 'function', function: { name: 'run_fea', arguments: JSON.stringify(args) } }],
      },
      { role: 'tool', tool_call_id: LOCAL_TOOL_CALL_ID, name: 'run_fea', content: JSON.stringify(result) },
    );
  }

  let endReason = `${MAX_TOOL_ROUNDS} tool rounds used up`;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await deps.chat(conversation);
    const assistant = response.choices?.[0]?.message;
    if (!assistant) {
      endReason = 'no message from the model';
      break;
    }

    const content = (assistant.content ?? '').trim();
    const toolCalls = assistant.tool_calls ?? [];

    if (toolCalls.length === 0) {
      const flagged = parsePotentialFlaggedResponse(content);
      if (flagged) {
        return flaggedOrSolverGuidance(toolExecutions, options, flagged.question, now, round, knowledgeContext);
      }

      if (!content) {
        endReason = `empty answer (finish_reason ${response.choices?.[0]?.finish_reason ?? 'none'})`;
        break;
      }

      return {
        type: 'final_answer',
        answer: withFeaOutcome(content, [...exchanges.map((exchange) => exchange.result as ToolRecord), ...toolExecutions]),
        toolRounds: round,
        toolExecutions,
        knowledgeContext,
      };
    }

    conversation.push({
      role: 'assistant',
      content,
      tool_calls: toolCalls,
    });

    // A valid run_fea goes to the page to run on the user's PC; an invalid one is answered here so the model can fix it.
    const blocked = localRunBlocked(options, exchanges);
    const localCall = blocked ? undefined : toolCalls.find((call) => runsOnLocalSolver(call.function.name, options)
      && prepareFeaJob(parseArgs(call.function.arguments)).ok);
    if (localCall) {
      // Answer the other calls in this batch first, then hand run_fea to the page with everything answered so far.
      for (const toolCall of toolCalls) {
        if (toolCall === localCall) continue;
        const { args, result } = await executeToolCall(toolCall, options, ONE_RUN_AT_A_TIME);
        toolExecutions.push(result);
        exchanges.push({ name: toolCall.function.name, args, result: { ...result } });
      }
      const prepared = prepareFeaJob(parseArgs(localCall.function.arguments));
      return {
        type: 'local_tool_request',
        toolName: 'run_fea',
        args: prepared.ok ? prepared.args : parseArgs(localCall.function.arguments),
        toolExecutions,
        priorTools: exchanges,
      };
    }

    for (const toolCall of toolCalls) {
      const { args, result } = await executeToolCall(toolCall, options, blocked ?? ONE_RUN_AT_A_TIME);
      toolExecutions.push(result);
      exchanges.push({ name: toolCall.function.name, args, result: { ...result } });
      conversation.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
        content: JSON.stringify(result),
      });
    }
  }

  // The model stopped without an answer. Never throw away tool results the user's question was answered by.
  // exchanges holds every tool call of this message, the earlier legs' included, once each.
  const allResults = exchanges.map((exchange) => exchange.result as ToolRecord);
  console.warn(`[stress-analyst] loop ended without an answer: ${endReason}; tools: ${allResults.map((r) => r.toolName).join(', ') || 'none'}`);
  if (allResults.length) {
    const closing = await writtenAnswer(conversation, deps);
    const answer = closing || answerFromResults(allResults);
    if (answer) {
      return {
        type: 'final_answer',
        answer: withFeaOutcome(answer, allResults),
        toolRounds: MAX_TOOL_ROUNDS,
        toolExecutions,
        knowledgeContext,
      };
    }
  }
  return flaggedOrSolverGuidance(
    toolExecutions,
    options,
    latestUserMessage || 'Unable to resolve the structural analysis request with the available tools.',
    now,
    MAX_TOOL_ROUNDS,
    knowledgeContext,
  );
}

const WRITE_IT_UP = 'Write your answer to the user now from the tool results above. Do not call any more tools. '
  + 'Give the FEA numbers exactly as returned, the hand calculation beside them, and the governing margin of safety.';

/** One last call that asks for a written answer and allows no tool calls. Empty if the model still gives nothing usable. */
async function writtenAnswer(conversation: OpenRouterMessage[], deps: LoopDeps): Promise<string> {
  try {
    const response = await deps.chat([...conversation, { role: 'user', content: WRITE_IT_UP }], { toolChoice: 'none' });
    const content = (response.choices?.[0]?.message?.content ?? '').trim();
    return content && !parsePotentialFlaggedResponse(content) ? content : '';
  } catch (error) {
    console.warn(`[stress-analyst] closing answer call failed: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

/**
 * A plain answer built from a finished FEA run's report, used only when the model wrote nothing. Empty when no FEA run
 * finished: other tools' results are a one-line summary, not an answer, so those turns still go to review.
 */
export function answerFromResults(results: ToolRecord[]): string {
  const completed = results.filter((r) => feaRunCompleted(r as { toolName?: unknown; data?: unknown }));
  const fea = completed[completed.length - 1];
  if (!fea) return '';
  const lines: string[] = [];
  {
    const margin = typeof fea.governingMargin === 'number' ? ` Governing margin of safety from FEA: ${signedMargin(fea.governingMargin)}.` : '';
    lines.push(`${fea.summary ?? 'FEA finished.'}${margin}`);
    const report = isRecord(fea.data) && typeof fea.data.report_markdown === 'string' ? fea.data.report_markdown.trim() : '';
    if (report) lines.push(report);
  }
  for (const r of results) {
    if (r.toolName === 'run_fea' || !r.summary) continue;
    lines.push(`**${r.toolName}:** ${r.summary}${typeof r.governingMargin === 'number' ? ` (margin ${signedMargin(r.governingMargin)})` : ''}`);
  }
  return lines.join('\n\n');
}
