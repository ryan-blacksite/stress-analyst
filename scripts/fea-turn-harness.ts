/**
 * Purpose: replay a whole Stress Analyst chat turn that asks for FEA, the way the page runs it, with a scripted model in
 *   place of OpenRouter, so tests and the Windows end-to-end check exercise the real analyst loop and the real solver.
 * Owns: scriptedAnalyst(), a stand-in model that makes the same mistakes a real one did on 2026-12-04 (a template job
 *   spec with no params, then dimensions under loose names); driveTurn(solve), which plays the page's part (send the
 *   turn, run each run_fea the analyst hands back on the solver, send the reply back) and returns the final answer.
 * Notes: two parts. The default is a 7075-T6 cantilever, 12 in long, 1 x 1 in, 500 lbf down at the tip. RYAN_ROUND_BAR is
 *   Ryan's exact case from 2026-12-04: a 1 in diameter 7075-T6 round bar, 12 in cantilever, 100 lbf/in down along its
 *   length, ultimate load; its scripted model words the spec loosely ("round bar", "dia", a per-inch "uniform" load).
 */
import { runStressAnalystLoop, type ChatCallOptions, type LoopDeps } from '../src/server/stressAnalystBrain.ts';
import type { OpenRouterChatResponse, OpenRouterMessage, PriorToolCall, StressAnalystResponse, ToolExecutionResult } from '../src/server/types.ts';

export const BAR = { length_in: 12, width_in: 1, height_in: 1, tip_load_lbf: 500 };

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

function spec(geometry: Record<string, unknown>, loads: unknown[] = [{ type: 'force', face: { axis: 'x', side: 'max' }, total_lbf: [0, 0, -BAR.tip_load_lbf] }], loadLevel = 'limit') {
  return {
    spec_version: '1',
    name: '7075-T6 cantilever bar',
    geometry,
    material: '7075-T6',
    temperature_f: 70,
    supports: 'template_default',
    loads,
    load_level: loadLevel,
  };
}

/** The first, broken spec: what the model sent on Ryan's PC. */
export const SPEC_WITHOUT_PARAMS = spec({ source: 'template', template: 'cantilever_beam' });
/** The retry: right template, dimensions under loose names in the wrong place. */
export const SPEC_LOOSE_NAMES = spec({ source: 'template', template: 'cantilever', length: BAR.length_in, width: BAR.width_in, height: BAR.height_in });

export interface TurnCase {
  message: string;
  /** get_margin_of_safety arguments for the analyst's own hand calc. */
  handCalc: Record<string, number>;
  firstSpec: Record<string, unknown>;
  retrySpec: Record<string, unknown>;
}

export const TIP_BAR: TurnCase = {
  message: 'Run FEA on a 7075-T6 cantilever bar, 12 in long, 1 x 1 in, 500 lbf at the tip.',
  handCalc: { applied_stress: (6 * BAR.tip_load_lbf * BAR.length_in) / (BAR.width_in * BAR.height_in ** 2), allowable_stress: 76000, factor_of_safety: 1.5 },
  firstSpec: SPEC_WITHOUT_PARAMS,
  retrySpec: SPEC_LOOSE_NAMES,
};

/** M = w L^2 / 2 = 7,200 in-lbf, I = pi d^4 / 64, sigma = M (d / 2) / I = 73,340 psi. */
export const RYAN_ROOT_STRESS = (100 * 12 ** 2) / 2 * 0.5 / (Math.PI / 64);
const RYAN_LOAD = [{ type: 'uniform', lbf_per_in: [0, 0, -100] }];
export const RYAN_ROUND_BAR: TurnCase = {
  message: 'FEA: 1 in diameter round 7075-T6 bar, 12 in cantilever, 100 lb/in distributed load, ultimate.',
  handCalc: { applied_stress: RYAN_ROOT_STRESS, allowable_stress: 76000, factor_of_safety: 1 },
  firstSpec: spec({ source: 'template', template: 'round_bar' }, RYAN_LOAD, 'ultimate'),
  retrySpec: spec({ source: 'template', template: 'Round Bar', dia: 1, length: 12 }, RYAN_LOAD, 'ultimate'),
};

interface ScriptOptions {
  /** Ask for FEA again after a run that returned results (to test the once-per-message rule). */
  askAgainAfterResults?: boolean;
  /** The part and load; TIP_BAR when left out. */
  turnCase?: TurnCase;
  /** The user's exact words in place of the case's message (e.g. with the page's Report Mode note in front). */
  message?: string;
  /**
   * How the model misbehaves once FEA results are in, as the real model can in Report Mode:
   * 'empty' writes nothing at all (cut off at the token limit), even when told to write the answer;
   * 'convergence_loop' keeps asking for run_fea on a finer mesh "for convergence" until its tool rounds run out,
   * and writes the answer only when told to stop calling tools.
   */
  afterResults?: 'empty' | 'convergence_loop';
}

/** The page's Report Mode note, as src/pages/Workspace.tsx puts it in front of the user's message. */
export const REPORT_MODE_NOTE = '[REPORT_MODE: Generate a structured analysis report on the canvas. Show all calculations, formulas, margins, and engineering judgment in the Analysis Canvas. Keep the chat response to a brief summary with the governing margin only.]';

/** Ryan's prompt from 2026-12-04 22:02 CT, word for word, sent with Report Mode on. */
export const RYAN_REPORT_MODE_PROMPT = `${REPORT_MODE_NOTE}\n\nRun an FEA on a 12 inch long, 1.0 inch diameter solid round bar, Al 7075-T6, fixed at one end (cantilever). `
  + 'Apply a 100 lb/in distributed load along the full length, already at ultimate level. Use quadratic elements and show mesh '
  + 'convergence. Show the hand calc next to the FEA result, give the ultimate margin of safety, and show the 3D von Mises '
  + 'stress contour with the hotspot marked and the deformed shape.';

/** A stand-in model. It reads the tool results in the conversation and decides its next step from them. */
export function scriptedAnalyst(script: ScriptOptions = {}): { chat: LoopDeps['chat']; calls: string[] } {
  const calls: string[] = [];
  const turnCase = script.turnCase ?? TIP_BAR;
  const chat = async (conversation: OpenRouterMessage[], opts: ChatCallOptions = {}): Promise<OpenRouterChatResponse> => {
    const toolResults = conversation
      .filter((message) => message.role === 'tool' && message.name === 'run_fea')
      .map((message) => JSON.parse(String(message.content)) as ToolExecutionResult);
    const last = toolResults[toolResults.length - 1];
    const withResults = toolResults.filter((result) => result.data && 'results' in result.data);
    const reply = (message: Record<string, unknown>) => ({ choices: [{ message: { role: 'assistant', content: '', ...message } }] }) as OpenRouterChatResponse;

    if (!last) {
      calls.push('hand calc + run_fea without params');
      return reply({
        tool_calls: [
          call('c1', 'get_margin_of_safety', turnCase.handCalc),
          call('c2', 'run_fea', turnCase.firstSpec),
        ],
      });
    }
    if (withResults.length && script.askAgainAfterResults && toolResults[toolResults.length - 1] === withResults[withResults.length - 1]) {
      calls.push('run_fea again after results');
      return reply({ tool_calls: [call(`c${toolResults.length + 2}`, 'run_fea', turnCase.retrySpec)] });
    }
    if (withResults.length && script.afterResults === 'empty') {
      calls.push(opts.toolChoice === 'none' ? 'empty answer when told to write' : 'empty answer');
      return { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }] } as OpenRouterChatResponse;
    }
    if (withResults.length && script.afterResults === 'convergence_loop' && opts.toolChoice !== 'none') {
      calls.push('run_fea on a finer mesh');
      return reply({ tool_calls: [call(`c${conversation.length}`, 'run_fea', turnCase.retrySpec)] });
    }
    if (withResults.length) {
      const results = withResults[withResults.length - 1].data!.results as { margins?: Array<{ margin: number }>; verdict?: string };
      const lowest = Math.min(...(results.margins ?? []).map((m) => m.margin));
      calls.push('answer from FEA');
      return reply({ content: `FEA verdict: ${results.verdict}. Governing margin of safety from FEA: ${lowest >= 0 ? '+' : ''}${lowest.toFixed(2)}.` });
    }
    if (/already ran|did not complete in|Only one run_fea/.test(last.summary)) {
      calls.push('answer without FEA');
      return reply({ content: 'Governing Margin of Safety: +11.6' });
    }
    calls.push('retry run_fea with loose names');
    return reply({ tool_calls: [call(`c${toolResults.length + 2}`, 'run_fea', turnCase.retrySpec)] });
  };
  return { chat, calls };
}

const noReferences: LoopDeps['references'] = async (query) => ({ query, chunks: [], context: '' });

export interface TurnResult {
  answer: string;
  localRuns: Array<{ args: Record<string, unknown>; reply: Record<string, unknown> }>;
  final: StressAnalystResponse;
}

/** Plays one chat turn the way src/api/client.ts does, running each requested FEA job with solve(). */
export async function driveTurn(
  solve: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
  script: ScriptOptions = {},
  maxLocalRuns = 3,
): Promise<TurnResult & { calls: string[] }> {
  const { chat, calls } = scriptedAnalyst(script);
  const deps: LoopDeps = { chat, references: noReferences };
  const messages = [{ role: 'user' as const, content: script.message ?? (script.turnCase ?? TIP_BAR).message }];
  const localRuns: TurnResult['localRuns'] = [];
  let response = await runStressAnalystLoop(messages, new Date(), { localFea: true }, deps);
  for (let run = 0; response.type === 'local_tool_request' && run < maxLocalRuns; run += 1) {
    const { args, priorTools } = response as { args: Record<string, unknown>; priorTools: PriorToolCall[] };
    const reply = await solve(args);
    localRuns.push({ args, reply });
    response = await runStressAnalystLoop(messages, new Date(), {
      localFea: true,
      localToolResult: { toolName: 'run_fea', args, reply, priorTools },
    }, deps);
  }
  const answer = response.type === 'final_answer' ? response.answer : `(${response.type})`;
  return { answer, localRuns, final: response, calls };
}
