import { retrieveRelevantAnalysisReferences } from './knowledgeBase';
import { openRouterFetch, withToolCapableRouting } from './openrouter';
import { feaResultFromReply, LOCAL_SOLVER_DOWNLOAD_URL, type FeaServiceReply } from './feaTool';
import { localSolverUnavailableAnswer, toolResultIndicatesLocalSolverOffline } from './localSolverMessages';
import { STRESS_ANALYST_TOOL_DEFINITIONS, executeStressTool } from './stressTools';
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
} from './types';

const DEFAULT_MODEL = process.env.STRESS_ANALYST_CHAT_MODEL ?? 'google/gemma-4-31b-it';
const MAX_TOOL_ROUNDS = 8;
const MAX_TOKENS = 1400;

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
11. For a finite element analysis, call run_fea with a job spec built from what the user gave. Never write solver input, geometry code or FEA results yourself. If the user gave no supports, use "template_default" and say at the top that the supports were assumed. Present the returned report's numbers exactly as returned; if its verdict says NOT VALID, say so and do not quote the margins as usable.`;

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

function buildSystemPrompt(referenceContext: string, options: LoopOptions): string {
  const base = referenceContext.trim()
    ? `${STRESS_ANALYST_SYSTEM}\n\nRELEVANT ANALYSIS REFERENCES:\n${referenceContext}`
    : STRESS_ANALYST_SYSTEM;
  return `${base}${localSolverPromptNote(options)}`;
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

async function callChat(messages: OpenRouterMessage[]): Promise<OpenRouterChatResponse> {
  // SAF-527: only tool-capable providers may serve this request; none available is an error, never a toolless answer.
  return openRouterFetch<OpenRouterChatResponse>('/chat/completions', withToolCapableRouting({
    model: DEFAULT_MODEL,
    messages,
    tools: STRESS_ANALYST_TOOL_DEFINITIONS,
    tool_choice: 'auto',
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

async function executeToolCall(
  toolCall: ToolCall,
  options: LoopOptions,
): Promise<{ args: Record<string, unknown>; result: ToolExecutionResult }> {
  let args: Record<string, unknown> = {};
  try {
    args = toolCall.function.arguments ? JSON.parse(toolCall.function.arguments) as Record<string, unknown> : {};
    if (runsOnLocalSolver(toolCall.function.name, options)) {
      return {
        args,
        result: {
          toolName: 'run_fea',
          summary: 'run_fea already ran on the local solver for this message; use that result. Ask the user before running another.',
          status: 'INFO',
          data: {},
        },
      };
    }
    return { args, result: await executeStressTool(toolCall.function.name, args) };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown tool error';
    return { args, result: { toolName: toolCall.function.name, summary: message, status: 'INFO', data: { error: message } } };
  }
}

export async function runStressAnalystLoop(
  messages: ChatMessage[],
  now = new Date(),
  options: LoopOptions = {},
): Promise<StressAnalystResponse> {
  const latestUserMessage = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
  const knowledgeContext = await retrieveRelevantAnalysisReferences(latestUserMessage, 4);

  const conversation: OpenRouterMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt(knowledgeContext.context, options),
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
    const result = feaResultFromReply(reply as FeaServiceReply);
    toolExecutions.push(result);
    conversation.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: LOCAL_TOOL_CALL_ID, type: 'function', function: { name: 'run_fea', arguments: JSON.stringify(args) } }],
      },
      { role: 'tool', tool_call_id: LOCAL_TOOL_CALL_ID, name: 'run_fea', content: JSON.stringify(result) },
    );
  }

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await callChat(conversation);
    const assistant = response.choices?.[0]?.message;
    if (!assistant) {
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
        break;
      }

      return {
        type: 'final_answer',
        answer: content,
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

    const localCall = options.localToolResult ? undefined : toolCalls.find((call) => runsOnLocalSolver(call.function.name, options));
    if (localCall) {
      // Answer the other calls in this batch first, then hand run_fea to the page with everything answered so far.
      for (const toolCall of toolCalls) {
        if (toolCall === localCall) continue;
        const { args, result } = await executeToolCall(toolCall, options);
        toolExecutions.push(result);
        exchanges.push({ name: toolCall.function.name, args, result: { ...result } });
      }
      return {
        type: 'local_tool_request',
        toolName: 'run_fea',
        args: parseArgs(localCall.function.arguments),
        toolExecutions,
        priorTools: exchanges,
      };
    }

    for (const toolCall of toolCalls) {
      const { args, result } = await executeToolCall(toolCall, options);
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

  return flaggedOrSolverGuidance(
    toolExecutions,
    options,
    latestUserMessage || 'Unable to resolve the structural analysis request with the available tools.',
    now,
    MAX_TOOL_ROUNDS,
    knowledgeContext,
  );
}
